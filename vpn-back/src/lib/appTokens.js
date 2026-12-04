import crypto from "crypto";
import prisma from "./prisma.js";
import { removePeer } from "./wgServer.js";

// App tokens: long-lived sign-ins for apps such as AJBrowser (Phase 7).
// The token is shown to the app once; only its SHA-256 hash is stored (it has 256 bits of randomness, so a fast
// hash is enough, unlike passwords). App tokens only work on /api/app/*, and the web login token does not.

const TOKEN_PREFIX = "ajb_";
const LAST_USED_WRITE_MS = 60_000; // update lastUsedAt at most once a minute per token
export const APP_DEVICE_BASE = "Browser"; // VPN device names of app tokens: Browser, Browser 2, ...

export const hashToken = (token) => crypto.createHash("sha256").update(token, "utf8").digest("hex");

export function newToken() {
  return TOKEN_PREFIX + crypto.randomBytes(32).toString("base64url");
}

// Picks this token's VPN device name: the first of "Browser", "Browser 2", ... that no other live app token uses
// and that is not one of the user's own (dashboard-made) active devices, so an app never shares keys with
// another install or takes over a device like "PC".
export async function allocateDeviceName(userId) {
  const [tokens, manual] = await Promise.all([
    prisma.appToken.findMany({ where: { userId, revokedAt: null }, select: { deviceName: true } }),
    prisma.vpnConfig.findMany({ where: { userId, isActive: true, appTokenId: null }, select: { deviceName: true } }),
  ]);
  const used = new Set([...tokens, ...manual].map((t) => t.deviceName.toLowerCase()));
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? APP_DEVICE_BASE : `${APP_DEVICE_BASE} ${n}`;
    if (!used.has(name.toLowerCase())) return name;
  }
  throw new Error("Too many app devices");
}

// "1.10.2" > "1.9" etc. Missing parts count as 0; anything non-numeric is ignored.
export function compareVersions(a, b) {
  const pa = String(a).split(".").map((x) => parseInt(x, 10) || 0);
  const pb = String(b).split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return Math.sign(d);
  }
  return 0;
}

// Express middleware for /api/app/*: `Authorization: Bearer ajb_...`. Sets req.user = { userId, username, role },
// req.appToken. Also refuses apps older than APP_MIN_VERSION (from the X-App-Version header) with 426.
export async function authenticateAppToken(req, res, next) {
  try {
    const token = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    if (!token || !token.startsWith(TOKEN_PREFIX)) {
      return res.status(401).json({ error: "App token required" });
    }

    const appToken = await prisma.appToken.findUnique({
      where: { tokenHash: hashToken(token) },
      include: { user: { select: { id: true, username: true, role: true } } },
    });
    if (!appToken || appToken.revokedAt) {
      return res.status(401).json({ error: "This app's sign-in was revoked or is unknown. Sign in again." });
    }

    const minVersion = process.env.APP_MIN_VERSION;
    const version = req.headers["x-app-version"];
    if (minVersion && (!version || compareVersions(version, minVersion) < 0)) {
      return res.status(426).json({ error: `Please update the app (version ${minVersion} or newer is required).`, minVersion });
    }

    if (!appToken.lastUsedAt || Date.now() - appToken.lastUsedAt.getTime() > LAST_USED_WRITE_MS
        || (version && version !== appToken.appVersion)) {
      await prisma.appToken.update({
        where: { id: appToken.id },
        data: {
          lastUsedAt: new Date(),
          lastUsedIp: String(req.ip ?? "").slice(0, 64) || null,
          ...(version && { appVersion: String(version).slice(0, 30) }),
        },
      });
    }

    req.appToken = appToken;
    req.user = { userId: appToken.user.id, username: appToken.user.username, role: appToken.user.role };
    next();
  } catch (err) {
    console.error("App token check failed:", err);
    res.status(500).json({ error: "Internal server error" });
  }
}

// Revokes a token and removes the VPN configs it created (peers off the servers, configs inactive), so a lost
// device's stored WireGuard keys stop working too. Returns { configsRemoved, errors }.
export async function revokeAppToken(appToken, io) {
  if (!appToken.revokedAt) {
    await prisma.appToken.update({ where: { id: appToken.id }, data: { revokedAt: new Date() } });
  }

  const configs = await prisma.vpnConfig.findMany({ where: { appTokenId: appToken.id, isActive: true } });
  const regions = new Map(
    (await prisma.region.findMany({ where: { id: { in: [...new Set(configs.map((c) => c.regionId))] } } })).map((r) => [r.id, r])
  );

  const errors = [];
  for (const c of configs) {
    // Inactive first: even if the server can't be reached now, resync will never add this peer back
    await prisma.vpnConfig.update({ where: { id: c.id }, data: { isActive: false } });
    const region = regions.get(c.regionId);
    if (region) {
      try {
        await removePeer(region, c.publicKey);
      } catch (e) {
        errors.push(`${c.regionId}: ${e.message} (remove it from the admin Peers page later)`);
      }
    }
    io?.to(`user:${c.userId}`).emit("timer:expired", { configId: c.id, regionId: c.regionId });
  }

  console.log(`App token ${appToken.id} (${appToken.deviceName}) revoked; ${configs.length} config(s) removed`);
  return { configsRemoved: configs.length, errors };
}

// Shape returned by the token list endpoints (never the hash)
export function tokenView(t) {
  return {
    id: t.id,
    userId: t.userId,
    username: t.user?.username,
    tokenPrefix: t.tokenPrefix,
    clientType: t.clientType,
    deviceName: t.deviceName,
    label: t.label,
    appVersion: t.appVersion,
    createdAt: t.createdAt,
    lastUsedAt: t.lastUsedAt,
    lastUsedIp: t.lastUsedIp,
    revokedAt: t.revokedAt,
  };
}
