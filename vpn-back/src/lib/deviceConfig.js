import prisma from "./prisma.js";
import { genWgKeypair } from "./wgKeys.js";
import { execSsh } from "./ssh.js";
import { pickFreeIpFromDump } from "./ipAlloc.js";
import { sshTarget, addPeerCommand, removePeer } from "./wgServer.js";

// Getting (or creating) the WireGuard config of one device in one region. Used by the dashboard
// (POST /api/config) and by apps like AJBrowser (POST /api/app/config).

export const FREE_MAX_REGIONS = parseInt(process.env.FREE_MAX_REGIONS) || 2;

// Devices: a user can have several configs (peers) in the same region, one per device ("PC", "Browser", ...).
// Configs made before devices existed are called "Default".
export const DEFAULT_DEVICE = "Default";
export const DEVICE_NAME_RE = /^[A-Za-z0-9 _.-]{1,30}$/;
export const CLIENT_TYPES = ["wireguard-app", "ajbrowser"];

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

// Session state of a config: pending (timer not started), active, expired
export function getConfigStatus(config) {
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

export function generateConfigFile(privateKey, ip, region, adBlockEnabled = false) {
  // Use AdGuard DNS for ad-blocking, otherwise use region's default DNS
  const dns = adBlockEnabled ? "94.140.14.14" : region.dns;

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

/**
 * Returns the device's config, making a new one (keys, IP, peer on the server) when the device has none or its
 * session expired.
 * @param {object} p
 * @param {number} p.userId
 * @param {string} p.regionId
 * @param {string} p.deviceName     already validated
 * @param {string} p.clientType     one of CLIENT_TYPES
 * @param {number|null} [p.customDuration]  minutes, 0 = unlimited, null = plan default (caller decides who may set it)
 * @param {boolean} [p.adBlockEnabled]
 * @param {number|null} [p.appTokenId]      app token that asked for it (revoking the token removes the config)
 * @returns {Promise<{ conf: string, config: object, region: object, created: boolean }>}
 * @throws {HttpError} 400 bad region, 403 plan limit
 */
export async function getOrCreateDeviceConfig({
  userId,
  regionId,
  deviceName,
  clientType,
  customDuration = null,
  adBlockEnabled = false,
  appTokenId = null,
}) {
  // Load region from database
  const region = regionId ? await prisma.region.findUnique({ where: { id: regionId, isActive: true } }) : null;
  if (!region) throw new HttpError(400, "Invalid regionId");

  const user = await prisma.user.findUnique({
    where: { id: userId },
    select: { plan: true },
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
      let config = existingConfig;
      if (existingConfig.serverKeyVersion !== region.keyVersion) {
        config = await prisma.vpnConfig.update({
          where: { id: existingConfig.id },
          data: { serverKeyVersion: region.keyVersion },
        });
      }
      const conf = generateConfigFile(config.privateKey, config.ip, region, config.adBlockEnabled);
      return { conf, config, region, created: false };
    }
  }

  // Free plan: limited number of regions (any number of devices inside a region already in use)
  if (user?.plan === "free") {
    const usedRegions = await prisma.vpnConfig.findMany({
      where: { userId, isActive: true },
      distinct: ["regionId"],
      select: { regionId: true },
    });
    const alreadyUsesRegion = usedRegions.some((c) => c.regionId === regionId);
    if (!alreadyUsesRegion && usedRegions.length >= FREE_MAX_REGIONS) {
      throw new HttpError(403, `Free plan allows max ${FREE_MAX_REGIONS} regions. Upgrade to add more.`);
    }
  }

  // Generate new config
  const target = sshTarget(region);

  // 1) client keypair
  const { priv, pub } = await genWgKeypair();

  // 2) dump to allocate IP (quiet: the dump's first line is the server's private key)
  const dump = await execSsh(target, `sudo /usr/local/bin/vpnctl-wg.sh dump`, { quiet: true });
  const ip = pickFreeIpFromDump(region.baseIp, dump);

  // 3) add peer on WireGuard server
  await execSsh(target, addPeerCommand(pub, ip));

  // 4) Save config to database
  const data = {
    publicKey: pub,
    privateKey: priv,
    ip,
    clientType,
    serverKeyVersion: region.keyVersion,
    isActive: true,
    firstHandshakeAt: null,
    expiresAt: null,
    customDuration,
    adBlockEnabled: !!adBlockEnabled,
    appTokenId,
  };

  let config;
  try {
    config = await prisma.vpnConfig.upsert({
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

  const conf = generateConfigFile(priv, ip, region, data.adBlockEnabled);
  return { conf, config, region, created: true };
}
