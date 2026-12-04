import { Router } from "express";
import prisma from "../../lib/prisma.js";
import { resyncRegion } from "../../lib/resync.js";
import { getStatus } from "../../lib/wgServer.js";
import { loadPrivateKey, execSshStream } from "../../lib/ssh.js";
import { processSSHKey } from "../../lib/ppkConverter.js";
import fs from "fs";
import path from "path";

const upgrading = new Set(); // region ids with an upgrade in progress

const router = Router();

// GET / - List all regions (including disabled ones)
router.get("/", async (req, res) => {
  try {
    const regions = await prisma.region.findMany({
      orderBy: { createdAt: "desc" },
    });
    res.json(regions);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST / - Create a new region
router.post("/", async (req, res) => {
  try {
    const { id, name, host, endpoint, serverPublicKey, baseIp, dns, isActive } = req.body;
    
    // Basic validation
    if (!id || !name || !host || !endpoint || !serverPublicKey || !baseIp) {
      return res.status(400).json({ error: "Missing required fields" });
    }

    const region = await prisma.region.create({
      data: { 
        id, 
        name, 
        host, 
        endpoint, 
        serverPublicKey, 
        baseIp, 
        dns: dns || "1.1.1.1", 
        isActive: isActive !== undefined ? isActive : true 
      },
    });
    res.status(201).json(region);
  } catch (err) {
    if (err.code === 'P2002') {
      return res.status(409).json({ error: "Region ID already exists" });
    }
    res.status(500).json({ error: err.message });
  }
});

// PUT /:id - Update a region
router.put("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { name, host, endpoint, serverPublicKey, baseIp, dns, isActive } = req.body;
    
    const region = await prisma.region.update({
      where: { id },
      data: {
        name,
        host,
        endpoint,
        serverPublicKey,
        baseIp,
        dns,
        isActive
      },
    });
    res.json(region);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /:id - Delete a region
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    await prisma.region.delete({
      where: { id },
    });
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /:id/resync - put the region's peers back in line with the database
// Body: { removeOrphans?: boolean } - also remove peers on the server that no active config knows
// (default: RESYNC_REMOVE_ORPHANS env, otherwise they are only reported)
router.post("/:id/resync", async (req, res) => {
  try {
    const opts = { reason: "manual" };
    if (typeof req.body?.removeOrphans === "boolean") opts.removeOrphans = req.body.removeOrphans;
    const report = await resyncRegion(req.params.id, opts);
    res.json(report);
  } catch (err) {
    res.status(err.status || 502).json({ error: err.message });
  }
});

// GET /:id/status - server status from `vpnctl-wg.sh status` (needs the upgraded control script)
router.get("/:id/status", async (req, res) => {
  try {
    const region = await prisma.region.findUnique({ where: { id: req.params.id } });
    if (!region) return res.status(404).json({ error: "Region not found" });
    res.json(await getStatus(region));
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

// POST /:id/upgrade - run src/scripts/upgrade.sh on the region (new control script, services, MTU 1420).
// Safe on a live server: peers, server key and the WireGuard service are left alone.
// The vpnctl user may only run vpnctl-wg.sh, so this logs in as the admin user (e.g. "ubuntu") with an uploaded
// key (.pem / .ppk) or password, like the first setup. Body: { username, password?, sshKey? }
// Answers right away; the log streams to the admin over Socket.IO: upgrade:log, upgrade:complete, upgrade:error.
router.post("/:id/upgrade", async (req, res) => {
  const regionId = req.params.id;
  const { username, password, sshKey } = req.body;
  const userId = req.user.userId;

  try {
    if (!username) return res.status(400).json({ error: "SSH username is required (e.g. ubuntu)" });
    if (!/^[a-z_][a-z0-9_-]*$/i.test(username)) return res.status(400).json({ error: "Invalid SSH username" });

    const region = await prisma.region.findUnique({ where: { id: regionId } });
    if (!region) return res.status(404).json({ error: "Region not found" });
    if (!/^[A-Za-z0-9_.-]+$/.test(region.id)) return res.status(400).json({ error: "Region id has unexpected characters" });

    const webhookSecret = process.env.WEBHOOK_SECRET;
    if (!webhookSecret) return res.status(500).json({ error: "WEBHOOK_SECRET is not set on the backend" });

    if (upgrading.has(regionId)) return res.status(409).json({ error: "An upgrade of this region is already running" });

    let privateKey = null;
    if (sshKey) {
      privateKey = await processSSHKey(sshKey);
    } else if (!password) {
      try {
        privateKey = loadPrivateKey(); // only works if this key is also authorized for the admin user
      } catch {
        return res.status(400).json({ error: "Upload the SSH key (.pem/.ppk) or enter the password" });
      }
    }

    const scriptPath = path.resolve(process.cwd(), "src", "scripts", "upgrade.sh");
    const script = fs.readFileSync(scriptPath, "utf8").replace(/\r\n/g, "\n");

    // The backend URL is passed only when BACKEND_URL is set; otherwise the server keeps the URL it already has.
    const backendUrl = process.env.BACKEND_URL?.replace(/\/+$/, "");
    if (backendUrl && !/^https?:\/\/[A-Za-z0-9._:/@%+-]+$/.test(backendUrl)) {
      return res.status(500).json({ error: "BACKEND_URL has unexpected characters" });
    }

    // Upload to a temp dir, run as root with the secret on stdin (so sudo does not log it), clean up.
    const b64 = (s) => Buffer.from(s).toString("base64");
    const command = [
      `d=$(mktemp -d)`,
      `echo '${b64(script)}' | base64 -d > "$d/upgrade.sh"`,
      `echo '${b64(webhookSecret)}' | base64 -d | sudo bash "$d/upgrade.sh" --secret-stdin ${region.id}${backendUrl ? ` ${backendUrl}` : ""}`,
    ].join(" && ") + `; rc=$?; [ -n "$d" ] && rm -rf "$d"; exit $rc`;

    upgrading.add(regionId);
    const io = req.app.get("io");
    const emit = (event, data) => io?.to(`user:${userId}`).emit(event, { regionId, ...data });

    res.json({ success: true, message: "Upgrade started. Watch the log." });
    console.log(`Upgrade of ${regionId} started by user ${userId}`);
    emit("upgrade:log", { type: "info", message: `Upgrading ${region.name} (${region.host}) as ${username}...` });

    execSshStream(
      { host: region.host, username, privateKey, password },
      command,
      (data) => emit("upgrade:log", data),
      null,
      { successMessage: null }
    )
      .then(async (output) => {
        if (!output.includes("UPGRADE_OK")) throw new Error("The upgrade script did not finish (no UPGRADE_OK)");
        // Check that the backend's own access (vpnctl + sudoers) works with the new script
        let status = null;
        try {
          status = await getStatus(region);
        } catch (e) {
          emit("upgrade:log", { type: "error", message: `Upgrade done, but the backend could not read the status as vpnctl: ${e.message}` });
        }
        console.log(`Upgrade of ${regionId} finished`);
        emit("upgrade:complete", { message: `${region.name} upgraded`, status });
      })
      .catch((err) => {
        console.error(`Upgrade of ${regionId} failed: ${err.message}`);
        emit("upgrade:error", { message: err.message });
      })
      .finally(() => upgrading.delete(regionId));
  } catch (err) {
    upgrading.delete(regionId);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

export default router;
