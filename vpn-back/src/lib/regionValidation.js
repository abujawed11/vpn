// Checks for region fields that come from the admin form. The region id ends up in URLs, file names and shell
// commands on the VPN server, so it must be plain; the base IP must be a private /24 (P14 in the plan: a public
// range like 11.x would make real sites in it unreachable for VPN users).

export const REGION_ID_RE = /^[A-Za-z0-9_.-]{1,50}$/;

const BASE_IP_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

// Returns an error message, or null when the id is fine. Call with the trimmed value.
export function regionIdError(id) {
  if (typeof id !== "string" || !REGION_ID_RE.test(id)) {
    return "Region ID must be 1-50 characters: letters, numbers, '-', '_' or '.' (no spaces or tabs)";
  }
  return null;
}

// baseIp is the first three parts of the VPN subnet, e.g. "10.80.2" for 10.80.2.0/24
export function baseIpError(baseIp) {
  const m = typeof baseIp === "string" ? baseIp.match(BASE_IP_RE) : null;
  if (!m || m.slice(1).some((x) => Number(x) > 255)) {
    return "Base IP must look like 10.80.2 (first three parts of a /24)";
  }
  const [a, b] = [Number(m[1]), Number(m[2])];
  const isPrivate = a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  if (!isPrivate) {
    return "Base IP must be in a private range (10.x.x, 172.16-31.x, 192.168.x), otherwise real sites in that range become unreachable over the VPN";
  }
  return null;
}
