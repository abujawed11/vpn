import prisma from "./prisma.js";
import { dumpPeers, addPeerCommand, removePeerCommand, runBatch, WG_KEY_RE } from "./wgServer.js";

// Peer resync: MySQL is the source of truth for which peers a region's WireGuard server should have.
// `vpnctl-wg.sh add-peer` uses `wg set`, which lives only in memory, so a VPS reboot or a `wg-quick@wg0` restart drops
// every peer. resyncRegion() puts them back:
//   - active, not-expired configs missing on the server (or with the wrong IP) are added again;
//   - peers on the server that no active config knows ("orphans") are reported, and removed only when asked
//     (removeOrphans, or RESYNC_REMOVE_ORPHANS=true).
// Active configs whose time is up are left alone: wg-expiry removes them and marks them inactive.

const BATCH_SIZE = 25; // vpnctl commands per SSH connection
const removeOrphansDefault = () => process.env.RESYNC_REMOVE_ORPHANS === "true";

const running = new Map(); // regionId -> Promise of the resync in progress

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

async function withRetries(fn, attempts, delayMs) {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      if (i >= attempts) throw e;
      await sleep(delayMs);
    }
  }
}

/**
 * Resync one region. If a resync of the same region is already running, its result is returned instead.
 * @param {string} regionId
 * @param {object} [opts]
 * @param {boolean} [opts.removeOrphans] remove peers on the server that no active config knows (default: env)
 * @param {string} [opts.reason] for the log: "manual", "region-boot", "backend-start"
 * @param {number} [opts.attempts] tries to reach the server (a region that just booted may not accept SSH yet)
 */
export function resyncRegion(regionId, opts = {}) {
  if (running.has(regionId)) return running.get(regionId);
  const p = doResync(regionId, opts).finally(() => running.delete(regionId));
  running.set(regionId, p);
  return p;
}

/**
 * Like resyncRegion, but never joins a resync that is already running: waits for it, then starts a fresh one.
 * For when the region's address just changed (a replacement server) and a running resync may still be trying the
 * old address.
 */
export async function resyncRegionFresh(regionId, opts = {}) {
  const current = running.get(regionId);
  if (current) await current.catch(() => {});
  return resyncRegion(regionId, opts);
}

async function doResync(regionId, { removeOrphans = removeOrphansDefault(), reason = "manual", attempts = 1 } = {}) {
  const region = await prisma.region.findUnique({ where: { id: regionId } });
  if (!region) {
    const err = new Error(`Region ${regionId} not found`);
    err.status = 404;
    throw err;
  }

  const started = Date.now();
  const now = new Date();
  const report = {
    regionId,
    reason,
    removeOrphans,
    serverPeers: 0,
    activeConfigs: 0,
    added: [], // { configId, user, deviceName, ip, publicKey, why: "missing" | "wrong-ip" }
    orphans: [], // { publicKey, allowedIps, endpoint, latestHandshake }
    removed: [], // public keys
    skippedExpired: 0,
    errors: [],
  };

  const peers = await withRetries(() => dumpPeers(region), attempts, 10_000);
  report.serverPeers = peers.length;
  const onServer = new Map(peers.map((p) => [p.publicKey, p]));

  const configs = await prisma.vpnConfig.findMany({
    where: { regionId, isActive: true },
    include: { user: { select: { username: true } } },
  });
  report.activeConfigs = configs.length;

  // Every active config (even an expired one waiting for wg-expiry) is a known peer, not an orphan.
  const known = new Set(configs.map((c) => c.publicKey));

  const toAdd = [];
  for (const c of configs) {
    if (c.expiresAt && c.expiresAt <= now) {
      report.skippedExpired++;
      continue;
    }
    const peer = onServer.get(c.publicKey);
    const why = !peer ? "missing" : !peer.allowedIps.includes(`${c.ip}/32`) ? "wrong-ip" : null;
    if (!why) continue;
    try {
      toAdd.push({ cmd: addPeerCommand(c.publicKey, c.ip), entry: {
        configId: c.id, user: c.user?.username ?? null, deviceName: c.deviceName, ip: c.ip, publicKey: c.publicKey, why,
      } });
    } catch (e) {
      report.errors.push(`Config ${c.id} (${c.deviceName}): ${e.message}`);
    }
  }

  for (const group of chunk(toAdd, BATCH_SIZE)) {
    try {
      await runBatch(region, group.map((g) => g.cmd));
      report.added.push(...group.map((g) => g.entry));
    } catch (e) {
      report.errors.push(`Adding ${group.length} peer(s) failed: ${e.message}`);
    }
  }

  report.orphans = peers
    .filter((p) => !known.has(p.publicKey))
    .map((p) => ({ publicKey: p.publicKey, allowedIps: p.allowedIps, endpoint: p.endpoint, latestHandshake: p.latestHandshake }));

  if (removeOrphans && report.orphans.length > 0) {
    // Check the database again right before removing: a config created since the dump (POST /api/config adds the
    // peer first and saves the row after) must not lose its peer.
    const stillUnknown = [];
    for (const o of report.orphans) {
      if (!WG_KEY_RE.test(o.publicKey)) {
        report.errors.push(`Orphan with unexpected key format not removed: ${o.publicKey}`);
        continue;
      }
      const exists = await prisma.vpnConfig.findFirst({
        where: { regionId, publicKey: o.publicKey, isActive: true },
        select: { id: true },
      });
      if (!exists) stillUnknown.push(o.publicKey);
    }
    for (const group of chunk(stillUnknown, BATCH_SIZE)) {
      try {
        await runBatch(region, group.map(removePeerCommand));
        report.removed.push(...group);
      } catch (e) {
        report.errors.push(`Removing ${group.length} orphan peer(s) failed: ${e.message}`);
      }
    }
  }

  report.durationMs = Date.now() - started;
  console.log(
    `Resync ${regionId} (${reason}): ${report.serverPeers} on server, ${report.activeConfigs} active in DB, ` +
      `added ${report.added.length}, orphans ${report.orphans.length}, removed ${report.removed.length}, ` +
      `expired skipped ${report.skippedExpired}, errors ${report.errors.length}`
  );
  for (const e of report.errors) console.error(`Resync ${regionId}: ${e}`);
  return report;
}

// Resync every active region, one after another. Used when the backend starts: if a VPS rebooted while the backend
// was down, its boot webhook may have given up before the backend came back.
export async function resyncAllRegions(opts = {}) {
  const regions = await prisma.region.findMany({ where: { isActive: true }, select: { id: true } });
  const results = [];
  for (const { id } of regions) {
    try {
      results.push(await resyncRegion(id, opts));
    } catch (e) {
      console.error(`Resync ${id} (${opts.reason ?? "manual"}) failed: ${e.message}`);
      results.push({ regionId: id, error: e.message });
    }
  }
  return results;
}
