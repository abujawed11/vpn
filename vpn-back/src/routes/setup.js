import { Router } from "express";
import prisma from "../lib/prisma.js";
import { loadPrivateKey, execSsh, execSshStream } from "../lib/ssh.js";
import { authenticateToken, isAdmin } from "../middleware/auth.js";
import { processSSHKey } from "../lib/ppkConverter.js";
import { regionIdError, baseIpError } from "../lib/regionValidation.js";
import { resyncRegionFresh } from "../lib/resync.js";
import fs from "fs";
import path from "path";

const router = Router();

// Saves a region after its server was set up. Setting up a region id that already exists (a replacement server
// for a deleted one) changes what users' config files must contain (new server key / address): keyVersion is bumped
// so every existing config shows as outdated ("download again" on the dashboard; AJBrowser fetches a new one), and
// the existing devices are put on the new server (resync), so a re-download is all users need.
async function saveSetUpRegion(data, io) {
  const existing = await prisma.region.findUnique({ where: { id: data.id } });
  const changed = !!existing && (existing.serverPublicKey !== data.serverPublicKey || existing.endpoint !== data.endpoint);
  const { id, ...fields } = data;
  const region = await prisma.region.upsert({
    where: { id },
    update: { ...fields, ...(changed && { keyVersion: { increment: 1 } }) },
    create: data,
  });

  if (existing) {
    if (changed) {
      const users = await prisma.vpnConfig.findMany({
        where: { regionId: id, isActive: true },
        distinct: ["userId"],
        select: { userId: true },
      });
      for (const { userId } of users) {
        io?.to(`user:${userId}`).emit("config:outdated", { regionId: id, keyVersion: region.keyVersion, reason: "server-replaced" });
      }
      console.log(`Region '${id}' now points at a new server (config version ${region.keyVersion}); ${users.length} user(s) told to download again`);
    }
    // In the background, and not joined to the resync the new server's boot report started meanwhile: that one
    // read the old address. A fresh server may need a moment before it accepts SSH, hence the retries.
    resyncRegionFresh(id, { reason: "setup", attempts: 5 }).catch((err) =>
      console.error(`Resync after setting up '${id}' failed: ${err.message}`)
    );
  }
  return region;
}

// POST /run-automation - SSH and setup a new server (with real-time logs)
router.post("/run-automation", authenticateToken, isAdmin, async (req, res) => {
  const { host, username, password, sshKey } = req.body;
  const baseIp = typeof req.body.baseIp === "string" ? req.body.baseIp.trim() : req.body.baseIp;
  const regionId = typeof req.body.regionId === "string" ? req.body.regionId.trim() : req.body.regionId;
  const userId = req.user.userId;

  if (!host || !username || !baseIp || !regionId) {
    return res.status(400).json({ error: "Missing required fields (host, username, baseIp, regionId)" });
  }
  // These go into a shell command on the new server, so they must be plain values
  const invalid = regionIdError(regionId) || baseIpError(baseIp);
  if (invalid) return res.status(400).json({ error: invalid });

  try {
    let privateKey = null;

    // Priority: uploaded key > backend key > password
    if (sshKey) {
      // Process the uploaded key (convert from PPK if needed)
      privateKey = await processSSHKey(sshKey);
      console.log("Using uploaded SSH key (PPK converted if needed)");
    } else {
      try {
        privateKey = loadPrivateKey(); // Try backend's default key
        console.log("Using backend's default SSH key");
      } catch (e) {
        if (!password) {
          throw new Error("No SSH key or password provided. Upload a .pem/.ppk file or provide a password.");
        }
        console.log("Using password authentication");
      }
    }

    const backendUrl = process.env.BACKEND_URL || `${req.protocol}://${req.get('host')}`;
    const webhookSecret = process.env.WEBHOOK_SECRET;

    const scriptPath = path.resolve(process.cwd(), "src", "scripts", "remote-install.sh");

    if (!fs.existsSync(scriptPath)) {
        throw new Error(`Setup script not found at ${scriptPath}`);
    }
    const scriptContent = fs.readFileSync(scriptPath, "utf8").replace(/\r\n/g, "\n");
    // remote-install.sh runs upgrade.sh (control script + services) from its own folder
    const upgradeContent = fs
      .readFileSync(path.resolve(process.cwd(), "src", "scripts", "upgrade.sh"), "utf8")
      .replace(/\r\n/g, "\n");

    console.log(`🚀 Starting automation for ${regionId} at ${host}...`);

    // Get Socket.io instance
    const io = req.app.get("io");

    // Return immediately - process will run in background
    res.json({ success: true, message: "Setup started. Watch logs in real-time." });

    // Emit initial log
    if (io) {
      io.to(`user:${userId}`).emit("setup:log", {
        type: "info",
        message: `🚀 Starting automation for ${regionId} at ${host}...`,
        regionId
      });
    }

    // Prepare the command to upload and run
    const b64 = (s) => Buffer.from(s).toString('base64');

    const commands = [
        `d=$(mktemp -d)`,
        `echo '${b64(scriptContent)}' | base64 -d > "$d/remote-install.sh"`,
        `echo '${b64(upgradeContent)}' | base64 -d > "$d/upgrade.sh"`,
        `sudo bash "$d/remote-install.sh" "${baseIp}" "${regionId}" "${backendUrl}" "${webhookSecret}"`,
    ].join(" && ") + `; rc=$?; [ -n "$d" ] && rm -rf "$d"; exit $rc`;

    // Execute SSH with streaming (in background)
    execSshStream(
      { host, username, privateKey, password },
      commands,
      // onData callback - emit logs in real-time
      (data) => {
        if (io) {
          io.to(`user:${userId}`).emit("setup:log", { ...data, regionId });
        }
      },
      // onError callback
      (error) => {
        if (io) {
          io.to(`user:${userId}`).emit("setup:error", {
            message: error.message,
            regionId
          });
        }
      }
    ).then(async (output) => {
      console.log(`✅ Automation finished for ${regionId}`);

      // Extract server public key from output if available
      const pubkeyMatch = output.match(/Server Pubkey:\s+([A-Za-z0-9+/=]+)/);
      const publicIpMatch = output.match(/Public IP:\s+([\d.]+)/);

      const serverPublicKey = pubkeyMatch ? pubkeyMatch[1] : null;
      const publicIp = publicIpMatch ? publicIpMatch[1] : null;

      // Register region with backend (from admin panel, not from droplet)
      if (serverPublicKey && publicIp) {
        try {
          await saveSetUpRegion({
            id: regionId,
            name: regionId,
            host: publicIp,
            endpoint: `${publicIp}:51820`,
            serverPublicKey,
            baseIp,
            dns: "1.1.1.1",
            isActive: true,
          }, io);

          console.log(`✅ Region '${regionId}' registered in database`);

          if (io) {
            io.to(`user:${userId}`).emit("setup:complete", {
              message: `✅ Setup completed and region registered! ${regionId} is ready.`,
              regionId,
              serverPublicKey,
              publicIp,
              registered: true
            });
          }
        } catch (regErr) {
          console.error("Failed to register region:", regErr);
          if (io) {
            io.to(`user:${userId}`).emit("setup:complete", {
              message: `✅ Setup completed but failed to register region. Please add manually.`,
              regionId,
              serverPublicKey,
              publicIp,
              registered: false,
              error: regErr.message
            });
          }
        }
      } else {
        if (io) {
          io.to(`user:${userId}`).emit("setup:complete", {
            message: `✅ Setup completed! Region ${regionId} is ready.`,
            regionId,
            serverPublicKey,
            publicIp,
            registered: false
          });
        }
      }
    }).catch((err) => {
      console.error("Automation error:", err);
      if (io) {
        io.to(`user:${userId}`).emit("setup:error", {
          message: err.message,
          regionId
        });
      }
    });

  } catch (err) {
    console.error("Automation error:", err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/setup/register-region
router.post("/register-region", async (req, res) => {
  try {
    const { id, name, host, endpoint, serverPublicKey, baseIp, dns, secret } = req.body;

    // Validate Secret
    // We reuse WEBHOOK_SECRET for simplicity, as it's already used for server-to-server trust
    if (!process.env.WEBHOOK_SECRET || secret !== process.env.WEBHOOK_SECRET) {
      console.warn(`Unauthorized registration attempt for region ${id}`);
      return res.status(403).json({ error: "Invalid registration secret" });
    }

    // Basic validation
    if (!id || !host || !endpoint || !serverPublicKey || !baseIp) {
      return res.status(400).json({ error: "Missing required fields" });
    }
    const invalid = regionIdError(id) || baseIpError(baseIp);
    if (invalid) return res.status(400).json({ error: invalid });

    const region = await saveSetUpRegion({
      id,
      name: name || id,
      host,
      endpoint,
      serverPublicKey,
      baseIp,
      dns: dns || "1.1.1.1",
      isActive: true,
    }, req.app.get("io"));
    
    console.log(`✅ Region '${id}' auto-registered via setup script.`);
    res.status(201).json({ success: true, region });
  } catch (err) {
    console.error("Auto-registration error:", err);
    res.status(500).json({ error: err.message });
  }
});

export default router;
