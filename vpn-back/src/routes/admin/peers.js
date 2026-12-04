import { Router } from "express";
import prisma from "../../lib/prisma.js";
import { dumpPeers, removePeer, WG_KEY_RE } from "../../lib/wgServer.js";

// Admin peers page (Phase 4): what is on a region's WireGuard server, joined with the database.
// Mounted at /api/admin/regions (admin only), next to routes/admin/regions.js.

const router = Router();

async function loadRegion(id, res) {
  const region = await prisma.region.findUnique({ where: { id } });
  if (!region) res.status(404).json({ error: "Region not found" });
  return region;
}

// GET /:id/peers
// One row per peer on the server and per active config missing from the server:
//   state "ok"       on the server and an active config
//   state "expired"  on the server, active config whose time is up (wg-expiry removes it within a minute)
//   state "inactive" on the server, but its config is inactive (should have been removed)
//   state "orphan"   on the server, no config with this key
//   state "missing"  active config, not on the server (Resync peers adds it back)
router.get("/:id/peers", async (req, res) => {
  try {
    const region = await loadRegion(req.params.id, res);
    if (!region) return;

    const peers = await dumpPeers(region);
    const configs = await prisma.vpnConfig.findMany({
      where: { regionId: region.id, publicKey: { in: peers.map((p) => p.publicKey) } },
      include: { user: { select: { id: true, username: true, email: true } } },
    });
    const activeMissing = await prisma.vpnConfig.findMany({
      where: { regionId: region.id, isActive: true, publicKey: { notIn: peers.map((p) => p.publicKey) } },
      include: { user: { select: { id: true, username: true, email: true } } },
    });

    // A key could appear in an old inactive row and a new active one: prefer the active row
    const byKey = new Map();
    for (const c of configs) {
      if (!byKey.has(c.publicKey) || c.isActive) byKey.set(c.publicKey, c);
    }

    const now = new Date();
    const configView = (c) => ({
      id: c.id,
      userId: c.userId,
      username: c.user?.username ?? null,
      email: c.user?.email ?? null,
      deviceName: c.deviceName,
      clientType: c.clientType,
      ip: c.ip,
      isActive: c.isActive,
      firstHandshakeAt: c.firstHandshakeAt,
      expiresAt: c.expiresAt,
      customDuration: c.customDuration,
      createdAt: c.createdAt,
    });

    const rows = peers.map((p) => {
      const c = byKey.get(p.publicKey);
      let state = "orphan";
      if (c) state = !c.isActive ? "inactive" : c.expiresAt && c.expiresAt <= now ? "expired" : "ok";
      return {
        publicKey: p.publicKey,
        onServer: true,
        allowedIps: p.allowedIps,
        endpoint: p.endpoint,
        latestHandshake: p.latestHandshake,
        rx: p.rx,
        tx: p.tx,
        state,
        config: c ? configView(c) : null,
      };
    });

    for (const c of activeMissing) {
      rows.push({
        publicKey: c.publicKey,
        onServer: false,
        allowedIps: [],
        endpoint: null,
        latestHandshake: 0,
        rx: 0,
        tx: 0,
        state: "missing",
        config: configView(c),
      });
    }

    // Most recently active first, then by IP
    const ipNum = (r) => {
      const ip = r.config?.ip ?? r.allowedIps[0]?.split("/")[0] ?? "";
      return ip.split(".").reduce((n, x) => n * 256 + (Number(x) || 0), 0);
    };
    rows.sort((a, b) => b.latestHandshake - a.latestHandshake || ipNum(a) - ipNum(b));

    res.json({
      regionId: region.id,
      checkedAt: now.toISOString(),
      totals: {
        onServer: peers.length,
        rx: peers.reduce((n, p) => n + p.rx, 0),
        tx: peers.reduce((n, p) => n + p.tx, 0),
        byState: rows.reduce((acc, r) => ({ ...acc, [r.state]: (acc[r.state] ?? 0) + 1 }), {}),
      },
      peers: rows,
    });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

async function loadConfig(regionId, configId, res) {
  const id = Number.parseInt(configId, 10);
  if (!Number.isInteger(id)) {
    res.status(400).json({ error: "Invalid config id" });
    return null;
  }
  const config = await prisma.vpnConfig.findFirst({ where: { id, regionId } });
  if (!config) res.status(404).json({ error: "Config not found in this region" });
  return config;
}

// POST /:id/peers/:configId/expire - disconnect a device now, the same way the session timer does:
// the peer is removed from the server and the config marked inactive (resync will not add it back).
// Like an expired session it leaves the user's list; getting a config for that device again makes new keys.
router.post("/:id/peers/:configId/expire", async (req, res) => {
  try {
    const region = await loadRegion(req.params.id, res);
    if (!region) return;
    const config = await loadConfig(region.id, req.params.configId, res);
    if (!config) return;

    // Database first: if the server can't be reached, the peer is still not re-added by a resync, and wg-expiry
    // does not touch inactive configs, so report it.
    await prisma.vpnConfig.update({ where: { id: config.id }, data: { isActive: false } });

    let serverError = null;
    try {
      await removePeer(region, config.publicKey);
    } catch (e) {
      serverError = e.message;
    }

    req.app.get("io")?.to(`user:${config.userId}`).emit("timer:expired", { configId: config.id, regionId: region.id });
    console.log(`Admin expired config ${config.id} (${config.deviceName}) in ${region.id}${serverError ? `; server: ${serverError}` : ""}`);

    if (serverError) {
      return res.status(502).json({
        error: `Config marked inactive, but the peer could not be removed from the server: ${serverError}`,
      });
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// DELETE /:id/peers/:configId - remove the peer from the server and delete the config.
// ?force=true deletes the config even if the server can't be reached.
router.delete("/:id/peers/:configId", async (req, res) => {
  try {
    const region = await loadRegion(req.params.id, res);
    if (!region) return;
    const config = await loadConfig(region.id, req.params.configId, res);
    if (!config) return;

    try {
      await removePeer(region, config.publicKey);
    } catch (e) {
      if (req.query.force !== "true") {
        return res.status(502).json({ error: `Could not remove the peer from ${region.name}: ${e.message}`, canForce: true });
      }
      console.warn(`Admin force delete: peer ${config.publicKey.substring(0, 8)}... may still be on ${region.id}: ${e.message}`);
    }

    await prisma.vpnConfig.delete({ where: { id: config.id } });
    req.app.get("io")?.to(`user:${config.userId}`).emit("timer:expired", { configId: config.id, regionId: region.id });
    console.log(`Admin deleted config ${config.id} (${config.deviceName}) in ${region.id}`);
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /:id/peers/remove - remove a peer that no active config owns (orphan, or an inactive config's peer)
// Body: { publicKey }. Refused for a key that belongs to an active config: use expire or delete for those.
router.post("/:id/peers/remove", async (req, res) => {
  try {
    const region = await loadRegion(req.params.id, res);
    if (!region) return;
    const { publicKey } = req.body ?? {};
    if (typeof publicKey !== "string" || !WG_KEY_RE.test(publicKey)) {
      return res.status(400).json({ error: "Invalid public key" });
    }

    const active = await prisma.vpnConfig.findFirst({
      where: { regionId: region.id, publicKey, isActive: true },
      select: { id: true },
    });
    if (active) {
      return res.status(409).json({ error: "This peer belongs to an active config; expire or delete the config instead" });
    }

    await removePeer(region, publicKey);
    console.log(`Admin removed peer ${publicKey.substring(0, 8)}... from ${region.id}`);
    res.json({ success: true });
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

export default router;
