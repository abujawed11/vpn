import express from "express";
import { genWgKeypair } from "../lib/wgKeys.js";
import { execSsh } from "../lib/ssh.js";
import { pickFreeIpFromDump } from "../lib/ipAlloc.js";
import { sshTarget, addPeerCommand, removePeer, dumpPeersCached } from "../lib/wgServer.js";
import { authenticateToken } from "../middleware/auth.js";
import prisma from "../lib/prisma.js";

const router = express.Router();

const FREE_MAX_REGIONS = parseInt(process.env.FREE_MAX_REGIONS) || 2;

// Devices: a user can have several configs (peers) in the same region, one per device ("PC", "Browser", ...).
// Configs made before devices existed are called "Default".
const DEFAULT_DEVICE = "Default";
const DEVICE_NAME_RE = /^[A-Za-z0-9 _.-]{1,30}$/;
const CLIENT_TYPES = ["wireguard-app", "ajbrowser"];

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

function sendConfigFile(res, conf, regionId, deviceName) {
  res.setHeader("Content-Type", "text/plain");
  res.setHeader("Content-Disposition", `attachment; filename="${configFileName(regionId, deviceName)}"`);
  res.send(conf);
}

// Helper to calculate config status
function getConfigStatus(config) {
  const now = new Date();

  if (!config.firstHandshakeAt) {
    return {
      status: "pending",
      remainingMinutes: null,
      message: "Connect VPN to start timer",
      isUnlimited: config.customDuration === 0,
    };
  }

  // Check if unlimited session (expiresAt is null)
  if (!config.expiresAt) {
    return {
      status: "active",
      remainingMinutes: null,
      message: "Unlimited session",
      isUnlimited: true,
    };
  }

  if (new Date(config.expiresAt) > now) {
    const remaining = Math.ceil((new Date(config.expiresAt) - now) / 60000);
    return {
      status: "active",
      remainingMinutes: remaining,
      message: `${remaining} min remaining`,
      isUnlimited: false,
    };
  }

  return {
    status: "expired",
    remainingMinutes: 0,
    message: "Expired",
    isUnlimited: false,
  };
}

// POST /api/config - get (or create) the config of one device in one region
// Body: { regionId, deviceName?, clientType?, customDuration?, adBlockEnabled? }
router.post("/", authenticateToken, async (req, res) => {
  try {
    const { regionId, customDuration, adBlockEnabled } = req.body; // customDuration/adBlockEnabled: admin only
    const userId = req.user.userId;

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

    // Load region from database
    const region = await prisma.region.findUnique({
      where: { id: regionId, isActive: true },
    });
    if (!region) return res.status(400).json({ error: "Invalid regionId" });

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { plan: true, role: true },
    });

    const deviceKey = { userId_regionId_deviceName: { userId, regionId, deviceName } };
    const existingConfig = await prisma.vpnConfig.findUnique({ where: deviceKey });

    if (existingConfig && existingConfig.isActive) {
      const status = getConfigStatus(existingConfig);
      if (status.status === "expired") {
        // Mark as inactive so a new one is generated below
        await prisma.vpnConfig.update({
          where: { id: existingConfig.id },
          data: { isActive: false },
        });
      } else {
        // Return the existing config. It is built with the region's current server key, so downloading it again is
        // also how an outdated config (server key rotated) gets fixed.
        if (existingConfig.serverKeyVersion !== region.keyVersion) {
          await prisma.vpnConfig.update({
            where: { id: existingConfig.id },
            data: { serverKeyVersion: region.keyVersion },
          });
        }
        const conf = generateConfigFile(
          existingConfig.privateKey,
          existingConfig.ip,
          region,
          existingConfig.adBlockEnabled
        );
        return sendConfigFile(res, conf, regionId, deviceName);
      }
    }

    // Free plan: limited number of regions (any number of devices inside a region already in use)
    if (user.plan === "free") {
      const usedRegions = await prisma.vpnConfig.findMany({
        where: { userId, isActive: true },
        distinct: ["regionId"],
        select: { regionId: true },
      });
      const alreadyUsesRegion = usedRegions.some((c) => c.regionId === regionId);
      if (!alreadyUsesRegion && usedRegions.length >= FREE_MAX_REGIONS) {
        return res.status(403).json({
          error: `Free plan allows max ${FREE_MAX_REGIONS} regions. Upgrade to add more.`,
        });
      }
    }

    // Generate new config
    const target = sshTarget(region);

    // 1) client keypair
    const { priv, pub } = await genWgKeypair();

    // 2) dump to allocate IP
    const dump = await execSsh(target, `sudo /usr/local/bin/vpnctl-wg.sh dump`, { quiet: true });
    const ip = pickFreeIpFromDump(region.baseIp, dump);

    // 3) add peer on WireGuard server
    await execSsh(target, addPeerCommand(pub, ip));

    // 4) Save config to database. Only admins can set custom duration and ad-blocking.
    const isAdmin = user?.role === "admin";
    const durationToSet = isAdmin && typeof customDuration === "number" ? customDuration : null;
    const adBlockToSet = isAdmin && adBlockEnabled ? true : false;

    const data = {
      publicKey: pub,
      privateKey: priv,
      ip,
      clientType,
      serverKeyVersion: region.keyVersion,
      isActive: true,
      firstHandshakeAt: null,
      expiresAt: null,
      customDuration: durationToSet,
      adBlockEnabled: adBlockToSet,
    };

    try {
      await prisma.vpnConfig.upsert({
        where: deviceKey,
        update: data,
        create: { userId, regionId, deviceName, ...data },
      });
    } catch (dbError) {
      // Don't leave a peer on the server that no config knows about
      await removePeer(region, pub).catch((e) =>
        console.error(`Could not roll back peer ${pub.substring(0, 8)}... on ${regionId}: ${e.message}`)
      );
      throw dbError;
    }

    // 5) The device's previous peer (expired or replaced) must not keep working on the server
    if (existingConfig && existingConfig.publicKey !== pub) {
      await removePeer(region, existingConfig.publicKey).catch((e) =>
        console.error(`Could not remove old peer ${existingConfig.publicKey.substring(0, 8)}... on ${regionId}: ${e.message}`)
      );
    }

    // 6) return config file
    const conf = generateConfigFile(priv, ip, region, adBlockToSet);
    sendConfigFile(res, conf, regionId, deviceName);
  } catch (e) {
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

function generateConfigFile(privateKey, ip, region, adBlockEnabled = false) {
  // Use AdGuard DNS for ad-blocking, otherwise use region's default DNS
  const dns = adBlockEnabled ? '94.140.14.14' : region.dns;

  return `[Interface]
PrivateKey = ${privateKey}
Address = ${ip}/32
DNS = ${dns}
MTU = 1420

[Peer]
PublicKey = ${region.serverPublicKey}
Endpoint = ${region.endpoint}
AllowedIPs = 0.0.0.0/0, ::/0
PersistentKeepalive = 25
`;
}

export default router;
