import { Router } from "express";
import prisma from "../lib/prisma.js";
import { authenticateAppToken, compareVersions, revokeAppToken } from "../lib/appTokens.js";
import { getOrCreateDeviceConfig, getConfigStatus, HttpError } from "../lib/deviceConfig.js";

// API for apps such as AJBrowser (Phase 7). Sign in with POST /api/auth/device-login, then send
// `Authorization: Bearer <app token>` and `X-App-Version: <version>` to everything here except /info.
//
// Settings (vpn-back/.env):
//   APP_MIN_VERSION              apps older than this get 426 "please update"
//   APP_LATEST_VERSION           newest version, for an "update available" hint
//   APP_DOWNLOAD_URL             where to get it
//   APP_DEFAULT_REGION           region the app selects first
//   APP_CONFIG_DURATION_MINUTES  session length of app configs; 0 = unlimited; unset = the user's plan default

const router = Router();

function defaultRegionId(regions) {
  const wanted = process.env.APP_DEFAULT_REGION;
  return regions.find((r) => r.id === wanted)?.id ?? regions[0]?.id ?? null;
}

function appConfigDuration() {
  const v = process.env.APP_CONFIG_DURATION_MINUTES;
  if (v === undefined || v === "") return null;
  const n = Number.parseInt(v, 10);
  return Number.isInteger(n) && n >= 0 ? n : null;
}

// GET /api/app/info?version=1.2.3 - no sign-in needed; the app checks it at start
router.get("/info", (req, res) => {
  const minVersion = process.env.APP_MIN_VERSION || null;
  const latestVersion = process.env.APP_LATEST_VERSION || null;
  const version = typeof req.query.version === "string" ? req.query.version : null;
  res.json({
    minVersion,
    latestVersion,
    downloadUrl: process.env.APP_DOWNLOAD_URL || null,
    updateRequired: !!(version && minVersion && compareVersions(version, minVersion) < 0),
    updateAvailable: !!(version && latestVersion && compareVersions(version, latestVersion) < 0),
  });
});

router.use(authenticateAppToken);

// GET /api/app/me - who is signed in, this app's VPN device and its configs
router.get("/me", async (req, res) => {
  try {
    const t = req.appToken;
    const configs = await prisma.vpnConfig.findMany({
      where: { userId: t.userId, deviceName: t.deviceName, isActive: true },
      orderBy: { regionId: "asc" },
    });
    const regions = new Map(
      (await prisma.region.findMany({ select: { id: true, name: true, keyVersion: true } })).map((r) => [r.id, r])
    );
    res.json({
      user: { username: req.user.username },
      deviceName: t.deviceName,
      label: t.label,
      configs: configs.map((c) => ({
        regionId: c.regionId,
        regionName: regions.get(c.regionId)?.name ?? c.regionId,
        ip: c.ip,
        isOutdated: c.serverKeyVersion < (regions.get(c.regionId)?.keyVersion ?? 0),
        ...getConfigStatus(c),
      })),
    });
  } catch (err) {
    console.error("APP ME ERROR:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// GET /api/app/regions - regions the app can connect to
router.get("/regions", async (req, res) => {
  try {
    const regions = await prisma.region.findMany({
      where: { isActive: true },
      select: { id: true, name: true },
      orderBy: { name: "asc" },
    });
    res.json({ regions, defaultRegionId: defaultRegionId(regions) });
  } catch (err) {
    console.error("APP REGIONS ERROR:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

// POST /api/app/config { regionId } - this app's WireGuard config for a region (made on first call, returned
// again afterwards; a new one with new keys after its session expired). The app feeds `config` to wireproxy.
router.post("/config", async (req, res) => {
  try {
    const t = req.appToken;
    const { conf, config, region, created } = await getOrCreateDeviceConfig({
      userId: t.userId,
      regionId: req.body?.regionId,
      deviceName: t.deviceName,
      clientType: t.clientType,
      customDuration: appConfigDuration(),
      appTokenId: t.id,
    });
    res.json({
      regionId: region.id,
      regionName: region.name,
      deviceName: t.deviceName,
      ip: config.ip,
      keyVersion: region.keyVersion,
      created,
      config: conf,
      ...getConfigStatus(config),
    });
  } catch (err) {
    if (err instanceof HttpError) return res.status(err.status).json({ error: err.message });
    console.error("APP CONFIG ERROR:", err);
    res.status(500).json({ error: err.message });
  }
});

// POST /api/app/sign-out - the app signs itself out: token revoked, its VPN configs removed
router.post("/sign-out", async (req, res) => {
  try {
    const result = await revokeAppToken(req.appToken, req.app.get("io"));
    res.json({ success: true, ...result });
  } catch (err) {
    console.error("APP SIGN-OUT ERROR:", err);
    res.status(500).json({ error: "Internal server error" });
  }
});

export default router;
