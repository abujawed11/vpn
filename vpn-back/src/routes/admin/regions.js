import { Router } from "express";
import prisma from "../../lib/prisma.js";
import { resyncRegion } from "../../lib/resync.js";
import { regionIdError, baseIpError } from "../../lib/regionValidation.js";
import { getStatus, sshTarget, WG_KEY_RE } from "../../lib/wgServer.js";
import { loadPrivateKey, execSsh, execSshStream } from "../../lib/ssh.js";
import { processSSHKey } from "../../lib/ppkConverter.js";
import fs from "fs";
import path from "path";

const busy = new Map(); // region id -> "upgrade" | "rotate-key" while one runs

// Region.keyVersion is the version of what users' config files contain from the region (server public key,
// endpoint, DNS). Bumping it marks every config made before as outdated ("download again" on the dashboard).
// Tells every user with an active config in the region; returns how many were told.
async function notifyConfigsOutdated(io, regionId, keyVersion, reason) {
  const users = await prisma.vpnConfig.findMany({
    where: { regionId, isActive: true },
    distinct: ["userId"],
    select: { userId: true },
  });
  for (const { userId } of users) {
    io?.to(`user:${userId}`).emit("config:outdated", { regionId, keyVersion, reason });
  }
  return users.length;
}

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
    const { name, host, endpoint, serverPublicKey, baseIp, dns, isActive } = req.body;
    const id = typeof req.body.id === "string" ? req.body.id.trim() : req.body.id;

    // Basic validation
    if (!id || !name || !host || !endpoint || !serverPublicKey || !baseIp) {
      return res.status(400).json({ error: "Missing required fields" });
    }
    const invalid = regionIdError(id) || baseIpError(String(baseIp).trim());
    if (invalid) return res.status(400).json({ error: invalid });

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
// Changing what goes into users' config files (server public key, endpoint, DNS) bumps keyVersion, which marks
// existing configs outdated, e.g. after moving the server to an Elastic IP. Fields left out are not changed.
router.put("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    const { name, host, endpoint, serverPublicKey, baseIp, dns, isActive } = req.body;

    if (busy.has(id)) return res.status(409).json({ error: `A ${busy.get(id)} of this region is running; try again after it` });
    if (serverPublicKey !== undefined && !WG_KEY_RE.test(serverPublicKey)) {
      return res.status(400).json({ error: "Server public key must be a WireGuard key (44 characters ending in '=')" });
    }

    const current = await prisma.region.findUnique({ where: { id } });
    if (!current) return res.status(404).json({ error: "Region not found" });

    const changed = (field, value) => value !== undefined && value !== current[field];
    const clientFacing = ["serverPublicKey", "endpoint", "dns"].filter((f) => changed(f, req.body[f]));

    const region = await prisma.region.update({
      where: { id },
      data: {
        name,
        host,
        endpoint,
        serverPublicKey,
        baseIp,
        dns,
        isActive,
        ...(clientFacing.length > 0 && { keyVersion: { increment: 1 } }),
      },
    });

    let usersNotified = 0;
    if (clientFacing.length > 0) {
      usersNotified = await notifyConfigsOutdated(req.app.get("io"), id, region.keyVersion, `${clientFacing.join(", ")} changed`);
      console.log(`Region ${id}: ${clientFacing.join(", ")} changed -> configs outdated (v${region.keyVersion}), ${usersNotified} user(s) told`);
    }
    res.json({ ...region, configsOutdated: clientFacing.length > 0, usersNotified });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /:id - Delete a region and its configs (they can't work without it). Peers stay on the VPN server; delete
// the region when the server itself is gone or about to be.
router.delete("/:id", async (req, res) => {
  try {
    const { id } = req.params;
    if (busy.has(id)) return res.status(409).json({ error: `A ${busy.get(id)} of this region is running; try again after it` });

    const region = await prisma.region.findUnique({ where: { id } });
    if (!region) return res.status(404).json({ error: `Region "${id}" not found` });

    const [{ count: configsDeleted }] = await prisma.$transaction([
      prisma.vpnConfig.deleteMany({ where: { regionId: id } }),
      prisma.region.delete({ where: { id } }),
    ]);
    console.log(`Region ${JSON.stringify(id)} deleted with ${configsDeleted} config(s)`);
    res.json({ success: true, configsDeleted });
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
  let locked = false;

  try {
    if (!username) return res.status(400).json({ error: "SSH username is required (e.g. ubuntu)" });
    if (!/^[a-z_][a-z0-9_-]*$/i.test(username)) return res.status(400).json({ error: "Invalid SSH username" });

    const region = await prisma.region.findUnique({ where: { id: regionId } });
    if (!region) return res.status(404).json({ error: "Region not found" });
    if (!/^[A-Za-z0-9_.-]+$/.test(region.id)) return res.status(400).json({ error: "Region id has unexpected characters" });

    const webhookSecret = process.env.WEBHOOK_SECRET;
    if (!webhookSecret) return res.status(500).json({ error: "WEBHOOK_SECRET is not set on the backend" });

    if (busy.has(regionId)) return res.status(409).json({ error: `A ${busy.get(regionId)} of this region is already running` });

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

    busy.set(regionId, "upgrade");
    locked = true;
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
      .finally(() => busy.delete(regionId));
  } catch (err) {
    if (locked) busy.delete(regionId);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// POST /:id/rotate-key - new WireGuard server key (Phase 5). Body: { confirm: "<region id>" }
// Runs `vpnctl-wg.sh rotate-key` (control script v2, from Upgrade server): the new key goes live with `wg set`, so
// WireGuard is not restarted and peers stay, but clients holding the old server public key fail their next
// handshake (within ~2-3 minutes) until they download their config again. Then saves the new public key, bumps
// keyVersion (configs outdated) and tells the users.
router.post("/:id/rotate-key", async (req, res) => {
  const regionId = req.params.id;
  let locked = false;
  try {
    const region = await prisma.region.findUnique({ where: { id: regionId } });
    if (!region) return res.status(404).json({ error: "Region not found" });
    if (req.body?.confirm !== region.id) {
      return res.status(400).json({ error: "Type the region id to confirm" });
    }
    if (busy.has(regionId)) return res.status(409).json({ error: `A ${busy.get(regionId)} of this region is already running` });
    busy.set(regionId, "rotate-key");
    locked = true;

    // 1) The server must run control script v2 and still have the key the database knows: if they already differ,
    //    rotating would hide the problem, so stop and let the admin look.
    let status;
    try {
      status = await getStatus(region);
    } catch (e) {
      return res.status(409).json({ error: `Could not read the server status (${e.message}). Run Upgrade server first.` });
    }
    if (Number(status.version) < 2) {
      return res.status(409).json({ error: `Control script v${status.version ?? "?"} has no rotate-key. Run Upgrade server first.` });
    }
    if (status.public_key !== region.serverPublicKey) {
      return res.status(409).json({
        error: `The server's current public key (${status.public_key}) is not the one in the database. ` +
          `Fix the region's key with Edit first (if the server's key is right, paste it there).`,
      });
    }

    // 2) Rotate on the server
    const output = await execSsh(sshTarget(region), "sudo /usr/local/bin/vpnctl-wg.sh rotate-key", { quiet: true });
    const newKey = output.match(/PUBLIC_KEY=([A-Za-z0-9+/]{43}=)/)?.[1];
    if (!newKey) {
      throw new Error("rotate-key did not print a new public key; check the server (`sudo wg show wg0 public-key`)");
    }

    // 3) Save it. If this fails the server already uses the new key, so say exactly how to recover.
    let updated;
    try {
      updated = await prisma.region.update({
        where: { id: regionId },
        data: { serverPublicKey: newKey, keyVersion: { increment: 1 } },
      });
    } catch (e) {
      console.error(`Region ${regionId}: key rotated on the server but not saved: ${e.message}. New public key: ${newKey}`);
      return res.status(500).json({
        error: `The server now uses a new key but saving it failed (${e.message}). ` +
          `Edit the region and set Server Public Key to: ${newKey}`,
        newPublicKey: newKey,
      });
    }

    const usersNotified = await notifyConfigsOutdated(req.app.get("io"), regionId, updated.keyVersion, "server key rotated");
    console.log(`Region ${regionId}: server key rotated (v${updated.keyVersion}), ${usersNotified} user(s) told`);
    res.json({
      success: true,
      oldPublicKey: region.serverPublicKey,
      newPublicKey: newKey,
      keyVersion: updated.keyVersion,
      usersNotified,
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  } finally {
    if (locked) busy.delete(regionId);
  }
});

export default router;
