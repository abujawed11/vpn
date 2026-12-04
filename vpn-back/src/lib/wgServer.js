import { loadPrivateKey, execSsh } from "./ssh.js";

// Helpers for talking to a region's WireGuard server through `sudo /usr/local/bin/vpnctl-wg.sh` as the vpnctl user.

const VPNCTL = "sudo /usr/local/bin/vpnctl-wg.sh";

// A WireGuard public key is 32 bytes in base64 (44 chars ending in "="). Checked before it goes into a shell command.
export const WG_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const IPV4_RE = /^(25[0-5]|2[0-4]\d|1?\d?\d)(\.(25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;

export function sshTarget(region) {
  return {
    host: region.host,
    username: process.env.SSH_USER || "vpnctl",
    privateKey: loadPrivateKey(),
  };
}

// Parses `wg show <iface> dump`. The first line is the interface (it holds the server's private key and is skipped);
// each following line is one peer. Returns [{ publicKey, endpoint, allowedIps: [...], latestHandshake, rx, tx }].
export function parseDumpPeers(dumpText) {
  const lines = dumpText.split("\n").map((l) => l.trim()).filter(Boolean);
  return lines.slice(1).map((line) => {
    const [publicKey, , endpoint, allowedIps, latestHandshake, rx, tx] = line.split("\t");
    return {
      publicKey,
      endpoint: endpoint && endpoint !== "(none)" ? endpoint : null,
      allowedIps: allowedIps && allowedIps !== "(none)" ? allowedIps.split(",").map((s) => s.trim()) : [],
      latestHandshake: Number(latestHandshake) || 0, // unix seconds, 0 = never
      rx: Number(rx) || 0,
      tx: Number(tx) || 0,
    };
  });
}

// dumpPeers with a short per-region cache, for things polled by many dashboards (user device status).
// Failures are cached too, so an unreachable server isn't retried on every poll.
const dumpCache = new Map(); // regionId -> { at, promise }
export function dumpPeersCached(region, ttlMs = 20_000) {
  const hit = dumpCache.get(region.id);
  if (hit && Date.now() - hit.at < ttlMs) return hit.promise;
  const promise = dumpPeers(region);
  dumpCache.set(region.id, { at: Date.now(), promise });
  promise.catch(() => {}); // a cached rejection must not be reported as unhandled
  return promise;
}

export async function dumpPeers(region) {
  // quiet: the dump's first line is the server's private key
  const dump = await execSsh(sshTarget(region), `${VPNCTL} dump`, { quiet: true });
  return parseDumpPeers(dump);
}

function assertKey(publicKey) {
  if (!WG_KEY_RE.test(publicKey)) throw new Error("Public key has an unexpected format");
}

function assertIp(ip) {
  if (!IPV4_RE.test(ip)) throw new Error(`IP address has an unexpected format: ${ip}`);
}

export function addPeerCommand(publicKey, ip) {
  assertKey(publicKey);
  assertIp(ip);
  return `${VPNCTL} add-peer ${publicKey} ${ip}/32`;
}

export function removePeerCommand(publicKey) {
  assertKey(publicKey);
  return `${VPNCTL} remove-peer ${publicKey}`;
}

export async function addPeer(region, publicKey, ip) {
  await execSsh(sshTarget(region), addPeerCommand(publicKey, ip));
}

export async function removePeer(region, publicKey) {
  await execSsh(sshTarget(region), removePeerCommand(publicKey));
}

// `vpnctl-wg.sh status` (control script v2+, installed by upgrade.sh): key=value lines -> object
export function parseStatus(text) {
  const out = {};
  for (const line of text.split("\n")) {
    const m = line.trim().match(/^([a-z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

export async function getStatus(region) {
  return parseStatus(await execSsh(sshTarget(region), `${VPNCTL} status`, { quiet: true }));
}

// Runs several vpnctl commands over one SSH connection; stops at the first failure.
export async function runBatch(region, commands) {
  if (commands.length === 0) return;
  await execSsh(sshTarget(region), commands.join(" && "));
}
