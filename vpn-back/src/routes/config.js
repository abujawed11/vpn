import express from "express";
import { removePeer, dumpPeersCached } from "../lib/wgServer.js";
import {
  FREE_MAX_REGIONS,
  DEFAULT_DEVICE,
  DEVICE_NAME_RE,
  CLIENT_TYPES,
  HttpError,
  getConfigStatus,
  getOrCreateDeviceConfig,
} from "../lib/deviceConfig.js";
import { authenticateToken } from "../middleware/auth.js";
import prisma from "../lib/prisma.js";

const router = express.Router();

// Returns the trimmed device name, DEFAULT_DEVICE when none was given, or null when it is invalid.
function parseDeviceName(value) {
  if (value === undefined || value === null || String(value).trim() === "") return DEFAULT_DEVICE;
  const name = String(value).trim();
  return DEVICE_NAME_RE.test(name) ? name : null;
}

// File name the config is downloaded as. WireGuard for Windows uses it as the tunnel name, which allows at most
// 32 characters from [A-Za-z0-9_=+.-]. The Default device keeps the old name so existing tunnels keep their name.
// vpn-front/src/pages/Dashboard.jsx has the same function.
function configFileName(regionId, deviceName) {
  const base = deviceName === DEFAULT_DEVICE ? `myvpn-${regionId}` : `myvpn-${regionId}-${deviceName}`;
  return `${base.replace(/[^A-Za-z0-9_=+.-]/g, "-").slice(0, 32)}.conf`;
}

// POST /api/config - get (or create) the config of one device in one region
// Body: { regionId, deviceName?, clientType?, customDuration?, adBlockEnabled? }
router.post("/", authenticateToken, async (req, res) => {
  try {
    const { regionId, customDuration, adBlockEnabled } = req.body; // customDuration/adBlockEnabled: admin only

    const deviceName = parseDeviceName(req.body.deviceName);
    if (!deviceName) {
      return res.status(400).json({
        error: "Device name must be 1-30 characters: letters, numbers, spaces, '_', '-' or '.'",
      });
    }

    const clientType = req.body.clientType ?? "wireguard-app";
    if (!CLIENT_TYPES.includes(clientType)) {
      return res.status(400).json({ error: "Invalid clientType" });
    }

    // Only admins can set custom duration and ad-blocking (role read from the database, not the token)
    const dbUser = await prisma.user.findUnique({ where: { id: req.user.userId }, select: { role: true } });
    const isAdmin = dbUser?.role === "admin";
    const { conf } = await getOrCreateDeviceConfig({
      userId: req.user.userId,
      regionId,
      deviceName,
      clientType,
      customDuration: isAdmin && typeof customDuration === "number" ? customDuration : null,
      adBlockEnabled: isAdmin && !!adBlockEnabled,
    });

    res.setHeader("Content-Type", "text/plain");
    res.setHeader("Content-Disposition", `attachment; filename="${configFileName(regionId, deviceName)}"`);
    res.send(conf);
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    console.error("CONFIG ERROR:", e);
    res.status(500).json({ error: e.message });
  }
});

// Get user's active configs (devices) with status
router.get("/my-configs", authenticateToken, async (req, res) => {
  try {
    const userId = req.user.userId;

    // Get user plan
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { plan: true },
    });

    const configs = await prisma.vpnConfig.findMany({
      where: {
        userId,
        isActive: true,
      },
      select: {
        id: true,
        regionId: true,
        deviceName: true,
        clientType: true,
        serverKeyVersion: true,
        ip: true,
        createdAt: true,
        firstHandshakeAt: true,
        expiresAt: true,
        customDuration: true,
        adBlockEnabled: true,
      },
      orderBy: [{ regionId: "asc" }, { deviceName: "asc" }],
    });

    // Load all active regions
    const regions = await prisma.region.findMany({
      where: { isActive: true },
      select: { id: true, name: true, keyVersion: true },
    });

    const regionMap = Object.fromEntries(regions.map((r) => [r.id, r]));

    // Enrich with region names, status and whether the server key changed since the config was downloaded
    const enrichedConfigs = configs.map((config) => {
      const region = regionMap[config.regionId];
      return {
        ...config,
        regionName: region?.name || config.regionId,
        isOutdated: region ? config.serverKeyVersion < region.keyVersion : false,
        ...getConfigStatus(config),
      };
    });

    res.json({
      configs: enrichedConfigs,
      plan: user.plan,
      maxRegions: user.plan === "free" ? FREE_MAX_REGIONS : null,
      usedRegions: new Set(configs.map((c) => c.regionId)).size,
    });
  } catch (e) {
    console.error("GET CONFIGS ERROR:", e);
    res.status(500).json({ error: e.message });
  }
});

// GET /api/config/my-devices-status - live state of the user's devices, read from the regions' WireGuard servers
// (cached ~20 s per region). Only the user's own peers are returned.
// { regions: { [regionId]: { online, error? } }, devices: { [configId]: { onServer, latestHandshake, rx, tx } } }
router.get("/my-devices-status", authenticateToken, async (req, res) => {
  try {
    const configs = await prisma.vpnConfig.findMany({
      where: { userId: req.user.userId, isActive: true },
      select: { id: true, regionId: true, publicKey: true },
    });
    const regionIds = [...new Set(configs.map((c) => c.regionId))];
    const regions = await prisma.region.findMany({ where: { id: { in: regionIds } } });

    const result = { regions: {}, devices: {} };
    await Promise.all(
      regions.map(async (region) => {
        try {
          const peers = new Map((await dumpPeersCached(region)).map((p) => [p.publicKey, p]));
          result.regions[region.id] = { online: true };
          for (const c of configs.filter((c) => c.regionId === region.id)) {
            const p = peers.get(c.publicKey);
            result.devices[c.id] = p
              ? { onServer: true, latestHandshake: p.latestHandshake, rx: p.rx, tx: p.tx }
              : { onServer: false, latestHandshake: 0, rx: 0, tx: 0 };
          }
        } catch {
          result.regions[region.id] = { online: false, error: "Server not reachable" };
        }
      })
    );
    res.json(result);
  } catch (e) {
    console.error("DEVICE STATUS ERROR:", e);
    res.status(500).json({ error: e.message });
  }
});

// DELETE /api/config/:id - delete one device's config and remove its peer from the server
// ?force=true deletes it from the database even if the server can't be reached.
router.delete("/:id", authenticateToken, async (req, res) => {
  try {
    const id = Number.parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "Invalid config id" });
    const force = req.query.force === "true";
    const userId = req.user.userId;

    const config = await prisma.vpnConfig.findFirst({ where: { id, userId } });
    if (!config) {
      return res.status(404).json({ error: "Config not found" });
    }

    const region = await prisma.region.findUnique({ where: { id: config.regionId } });
    if (region) {
      try {
        await removePeer(region, config.publicKey);
      } catch (e) {
        if (!force) {
          return res.status(502).json({
            error: `Could not remove the peer from ${region.name}: ${e.message}`,
            canForce: true,
          });
        }
        console.warn(`Force delete: peer ${config.publicKey.substring(0, 8)}... may still be on ${region.id}: ${e.message}`);
      }
    }

    await prisma.vpnConfig.delete({ where: { id: config.id } });

    console.log(`Config deleted: user=${userId}, region=${config.regionId}, device=${config.deviceName}`);
    res.json({ success: true, message: "Config deleted successfully" });
  } catch (e) {
    console.error("DELETE CONFIG ERROR:", e);
    res.status(500).json({ error: e.message });
  }
});

export default router;
