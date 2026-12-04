#!/usr/bin/env bash
set -euo pipefail

###############################################################################
# VPN region upgrade (Phase 3 of the plan). Installs / updates everything the backend manages on a region:
#   - /usr/local/bin/vpnctl-wg.sh  control script run by the backend (dump, add-peer, remove-peer, set-mtu,
#                                  rotate-key, status, version) + its sudoers rule
#   - wg-monitor   first-handshake webhook (starts the session timer)
#   - wg-expiry    removes expired peers
#   - wg-resync    after wg0 starts (boot or restart) asks the backend to re-add peers from its database
#   - MTU 1420 on wg0, live and in wg0.conf
# Settings (region ID, backend URL, webhook secret) are kept in /etc/vpnctl/agent.env (root only).
#
# Idempotent and safe on a live server: it never rewrites the peers, never restarts WireGuard and never changes
# the server key. Used by "Upgrade server" in the admin panel and at the end of remote-install.sh.
#
# Usage (as root):
#   upgrade.sh                                   keep the current settings (agent.env or the old wg-monitor.sh)
#   upgrade.sh [--secret-stdin] [REGION_ID] [BACKEND_URL]
#       --secret-stdin  read the webhook secret from the first line of stdin (keeps it off the command line,
#                       which sudo would log)
###############################################################################

SCRIPT_VERSION=2
WG_IFACE="wg0"
WG_CONF="/etc/wireguard/${WG_IFACE}.conf"
MTU=1420
AGENT_ENV="/etc/vpnctl/agent.env"
LEGACY_MONITOR="/usr/local/bin/wg-monitor.sh"

log() { echo "[upgrade] $*"; }
fail() { echo "[upgrade] ERROR: $*" >&2; exit 1; }

[ "$EUID" -eq 0 ] || fail "run as root (sudo)"
command -v wg >/dev/null || fail "WireGuard tools are not installed (run the full install instead)"

# ---------------------------------------------------------------------------
# Settings
# ---------------------------------------------------------------------------
SECRET_FROM_STDIN=""
if [ "${1:-}" = "--secret-stdin" ]; then
  shift
  IFS= read -r SECRET_FROM_STDIN || true
  [ -n "$SECRET_FROM_STDIN" ] || fail "--secret-stdin given but no secret on stdin"
fi
ARG_REGION_ID="${1:-}"
ARG_BACKEND_URL="${2:-}"

REGION_ID=""; BACKEND_URL=""; WEBHOOK_SECRET=""
if [ -f "$AGENT_ENV" ]; then
  # shellcheck disable=SC1090
  . "$AGENT_ENV"
elif [ -f "$LEGACY_MONITOR" ]; then
  # Regions installed before this script: settings are inside wg-monitor.sh as NAME="value" lines
  read_legacy() { sed -n "s/^$1=\"\([^\"]*\)\".*/\1/p" "$LEGACY_MONITOR" | head -n1; }
  REGION_ID="$(read_legacy REGION_ID)"
  WEBHOOK_SECRET="$(read_legacy WEBHOOK_SECRET)"
  BACKEND_URL="$(read_legacy BACKEND_URL)"
  BACKEND_URL="${BACKEND_URL%/api/webhook/handshake}"
fi

[ -n "$ARG_REGION_ID" ] && REGION_ID="$ARG_REGION_ID"
[ -n "$ARG_BACKEND_URL" ] && BACKEND_URL="$ARG_BACKEND_URL"
[ -n "$SECRET_FROM_STDIN" ] && WEBHOOK_SECRET="$SECRET_FROM_STDIN"
BACKEND_URL="${BACKEND_URL%/}"

[ -n "$REGION_ID" ] || fail "region ID unknown: pass it as an argument"
[ -n "$BACKEND_URL" ] || fail "backend URL unknown: pass it as an argument"
[ -n "$WEBHOOK_SECRET" ] || fail "webhook secret unknown: pass it with --secret-stdin"
[[ "$REGION_ID" =~ ^[A-Za-z0-9_.-]+$ ]] || fail "region ID has unexpected characters: $REGION_ID"
[[ "$BACKEND_URL" =~ ^https?://[A-Za-z0-9._:/@%+-]+$ ]] || fail "backend URL looks wrong: $BACKEND_URL"

log "Region:  $REGION_ID"
log "Backend: $BACKEND_URL"
log "Script version: $SCRIPT_VERSION"

mkdir -p /etc/vpnctl
chmod 700 /etc/vpnctl
umask 077
{
  echo "# Written by upgrade.sh. Read by wg-monitor, wg-expiry and wg-resync."
  printf 'REGION_ID=%q\n' "$REGION_ID"
  printf 'BACKEND_URL=%q\n' "$BACKEND_URL"
  printf 'WEBHOOK_SECRET=%q\n' "$WEBHOOK_SECRET"
} > "${AGENT_ENV}.tmp"
mv "${AGENT_ENV}.tmp" "$AGENT_ENV"
chmod 600 "$AGENT_ENV"
umask 022
log "Settings saved to $AGENT_ENV"

# Writes stdin to a file atomically with the given mode
install_file() { # <path> <mode>
  local tmp="${1}.tmp.$$"
  cat > "$tmp"
  chmod "$2" "$tmp"
  mv "$tmp" "$1"
}

# ---------------------------------------------------------------------------
# vpnctl-wg.sh
# ---------------------------------------------------------------------------
install_file /usr/local/bin/vpnctl-wg.sh 755 << 'SCRIPT'
#!/usr/bin/env bash
# Control script for the VPN backend. Runs as root through sudo for the vpnctl user, so every argument is checked.
set -euo pipefail

VERSION=2
WG_IFACE="wg0"
WG_CONF="/etc/wireguard/${WG_IFACE}.conf"
KEY_DIR="/etc/wireguard"

KEY_RE='^[A-Za-z0-9+/]{43}=$'
CIDR_RE='^([0-9]{1,3}\.){3}[0-9]{1,3}/32$'

die() { echo "$*" >&2; exit 1; }
check_key() { [[ "$1" =~ $KEY_RE ]] || die "invalid public key"; }

# Sets or adds "MTU = <n>" in the [Interface] section of wg0.conf
conf_set_mtu() {
  local mtu="$1"
  [ -f "$WG_CONF" ] || return 0
  if grep -qiE '^[[:space:]]*MTU[[:space:]]*=' "$WG_CONF"; then
    sed -i -E "s/^[[:space:]]*MTU[[:space:]]*=.*/MTU = ${mtu}/I" "$WG_CONF"
  else
    sed -i -E "0,/^\[Interface\]/s//[Interface]\nMTU = ${mtu}/" "$WG_CONF"
  fi
}

case "${1:-}" in
  dump)
    wg show "$WG_IFACE" dump
    ;;

  add-peer)
    [ "$#" -eq 3 ] || die "Usage: $0 add-peer <pubkey> <ip>/32"
    check_key "$2"
    [[ "$3" =~ $CIDR_RE ]] || die "invalid allowed IP (expected a.b.c.d/32)"
    wg set "$WG_IFACE" peer "$2" allowed-ips "$3"
    ;;

  remove-peer)
    [ "$#" -eq 2 ] || die "Usage: $0 remove-peer <pubkey>"
    check_key "$2"
    wg set "$WG_IFACE" peer "$2" remove
    ;;

  set-mtu)
    [ "$#" -eq 2 ] || die "Usage: $0 set-mtu <1280-9000>"
    [[ "$2" =~ ^[0-9]+$ ]] && [ "$2" -ge 1280 ] && [ "$2" -le 9000 ] || die "MTU must be 1280-9000"
    ip link set mtu "$2" dev "$WG_IFACE"   # live; peers are kept
    conf_set_mtu "$2"
    echo "MTU=$2"
    ;;

  rotate-key)
    # New server key without restarting WireGuard: peers stay, clients need the new public key to reconnect.
    [ "$#" -eq 1 ] || die "Usage: $0 rotate-key"
    stamp="$(date +%Y%m%d-%H%M%S)"
    umask 077
    [ -f "$KEY_DIR/server.key" ] && cp -p "$KEY_DIR/server.key" "$KEY_DIR/server.key.$stamp.old"
    [ -f "$KEY_DIR/server.pub" ] && cp -p "$KEY_DIR/server.pub" "$KEY_DIR/server.pub.$stamp.old"
    wg genkey > "$KEY_DIR/server.key.new"
    wg pubkey < "$KEY_DIR/server.key.new" > "$KEY_DIR/server.pub.new"
    wg set "$WG_IFACE" private-key "$KEY_DIR/server.key.new"
    mv "$KEY_DIR/server.key.new" "$KEY_DIR/server.key"
    mv "$KEY_DIR/server.pub.new" "$KEY_DIR/server.pub"
    if [ -f "$WG_CONF" ]; then
      cp -p "$WG_CONF" "$WG_CONF.$stamp.old"
      new_priv="$(cat "$KEY_DIR/server.key")"
      # base64 has no '|' so it is safe as the sed delimiter
      sed -i -E "s|^[[:space:]]*PrivateKey[[:space:]]*=.*|PrivateKey = ${new_priv}|" "$WG_CONF"
    fi
    echo "PUBLIC_KEY=$(cat "$KEY_DIR/server.pub")"
    ;;

  status)
    # key=value lines, never the private key
    echo "version=$VERSION"
    if ip link show "$WG_IFACE" >/dev/null 2>&1; then
      echo "iface_up=$(ip link show "$WG_IFACE" | grep -q 'state \(UP\|UNKNOWN\)' && echo 1 || echo 0)"
      echo "mtu=$(cat /sys/class/net/$WG_IFACE/mtu)"
      echo "listen_port=$(wg show "$WG_IFACE" listen-port)"
      echo "public_key=$(wg show "$WG_IFACE" public-key)"
      echo "peers=$(wg show "$WG_IFACE" peers | grep -c . || true)"
    else
      echo "iface_up=0"
    fi
    echo "conf_mtu=$(sed -n -E 's/^[[:space:]]*MTU[[:space:]]*=[[:space:]]*([0-9]+).*/\1/Ip' "$WG_CONF" 2>/dev/null | head -n1)"
    echo "uptime_seconds=$(cut -d. -f1 /proc/uptime)"
    echo "reboot_required=$([ -f /var/run/reboot-required ] && echo 1 || echo 0)"
    echo "load=$(cut -d' ' -f1-3 /proc/loadavg)"
    echo "cpus=$(nproc)"
    echo "mem_total_kb=$(awk '/^MemTotal:/{print $2}' /proc/meminfo)"
    echo "mem_available_kb=$(awk '/^MemAvailable:/{print $2}' /proc/meminfo)"
    echo "disk_used_percent=$(df -P / | awk 'NR==2{gsub("%","",$5); print $5}')"
    for s in wg-monitor wg-expiry wg-resync; do
      echo "service_${s//-/_}=$(systemctl is-active "$s" 2>/dev/null || true)/$(systemctl is-enabled "$s" 2>/dev/null || true)"
    done
    ;;

  version)
    echo "$VERSION"
    ;;

  *)
    die "Usage: $0 {dump|add-peer|remove-peer|set-mtu|rotate-key|status|version}"
    ;;
esac
SCRIPT
log "vpnctl-wg.sh v$SCRIPT_VERSION installed"

if id vpnctl >/dev/null 2>&1; then
  echo 'vpnctl ALL=(root) NOPASSWD: /usr/local/bin/vpnctl-wg.sh' | install_file /etc/sudoers.d/vpnctl.new 440
  if visudo -cf /etc/sudoers.d/vpnctl.new >/dev/null; then
    mv /etc/sudoers.d/vpnctl.new /etc/sudoers.d/vpnctl
    log "sudoers rule for vpnctl OK"
  else
    rm -f /etc/sudoers.d/vpnctl.new
    fail "sudoers rule did not validate"
  fi
else
  log "WARNING: user vpnctl does not exist; the backend cannot manage this server"
fi

# ---------------------------------------------------------------------------
# Agent scripts (read their settings from agent.env, so the secret is not inside them)
# ---------------------------------------------------------------------------
install_file /usr/local/bin/wg-monitor.sh 700 << 'SCRIPT'
#!/bin/bash
# Reports each peer's first handshake to the backend (starts the session timer).
. /etc/vpnctl/agent.env
WG_INTERFACE="wg0"
STATE_FILE="/run/wg-handshakes-notified"   # cleared at boot, like the peers
CHECK_INTERVAL=15
URL="${BACKEND_URL}/api/webhook/handshake"

json_escape() { local bs='\' q='"' s; s=${1//"$bs"/"$bs$bs"}; printf '%s' "${s//"$q"/"$bs$q"}"; }
SECRET_JSON="$(json_escape "$WEBHOOK_SECRET")"

touch "$STATE_FILE"
log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"; }
log "Starting WireGuard monitor for $REGION_ID ($WG_INTERFACE)"

while true; do
  wg show "$WG_INTERFACE" dump 2>/dev/null | tail -n +2 | while IFS=$'\t' read -r pubkey _psk _endpoint _ips handshake _rx _tx _ka; do
    [ -z "$handshake" ] || [ "$handshake" = "0" ] && continue
    grep -qxF "$pubkey" "$STATE_FILE" 2>/dev/null && continue

    log "New handshake detected for peer: ${pubkey:0:8}..."
    response=$(curl -s --max-time 10 -w "\n%{http_code}" -X POST "$URL" -H "Content-Type: application/json" \
      -d "{\"regionId\":\"$REGION_ID\",\"publicKey\":\"$pubkey\",\"timestamp\":$handshake,\"secret\":\"$SECRET_JSON\"}")
    http_code=$(echo "$response" | tail -n1)
    body=$(echo "$response" | head -n -1)

    # 404 = not a peer the backend knows (e.g. added by hand): don't ask again every 15 s
    if [ "$http_code" = "200" ] || [ "$http_code" = "404" ]; then
      log "Backend answered HTTP $http_code: $body"
      echo "$pubkey" >> "$STATE_FILE"
    else
      log "Failed to notify backend (HTTP $http_code): $body"
    fi
  done
  sleep "$CHECK_INTERVAL"
done
SCRIPT

install_file /usr/local/bin/wg-expiry.sh 700 << 'SCRIPT'
#!/bin/bash
# Asks the backend which peers' time is up, removes them and reports back.
. /etc/vpnctl/agent.env
WG_INTERFACE="wg0"
STATE_FILE="/run/wg-handshakes-notified"
CHECK_INTERVAL=60
CHECK_URL="${BACKEND_URL}/api/webhook/check-expiry"
EXPIRED_URL="${BACKEND_URL}/api/webhook/expired"
KEY_RE='^[A-Za-z0-9+/]{43}=$'

json_escape() { local bs='\' q='"' s; s=${1//"$bs"/"$bs$bs"}; printf '%s' "${s//"$q"/"$bs$q"}"; }
SECRET_JSON="$(json_escape "$WEBHOOK_SECRET")"

log() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] $1"; }
log "Starting WireGuard expiry handler for $REGION_ID ($WG_INTERFACE)"

while true; do
  response=$(curl -s --max-time 10 -w "\n%{http_code}" -X POST "$CHECK_URL" -H "Content-Type: application/json" \
    -d "{\"regionId\":\"$REGION_ID\",\"secret\":\"$SECRET_JSON\"}")
  http_code=$(echo "$response" | tail -n1)
  body=$(echo "$response" | head -n -1)

  if [ "$http_code" = "200" ]; then
    expired_peers=$(echo "$body" | grep -oP '"expiredPeers":\s*\[\K[^\]]*' | tr -d '" ' | tr ',' '\n')
    for pubkey in $expired_peers; do
      [[ "$pubkey" =~ $KEY_RE ]] || continue
      log "Removing expired peer: ${pubkey:0:8}..."
      if wg set "$WG_INTERFACE" peer "$pubkey" remove; then
        log "Peer removed"
        curl -s --max-time 10 -X POST "$EXPIRED_URL" -H "Content-Type: application/json" \
          -d "{\"regionId\":\"$REGION_ID\",\"publicKey\":\"$pubkey\",\"secret\":\"$SECRET_JSON\"}" >/dev/null
        sed -i "\|^${pubkey}\$|d" "$STATE_FILE" 2>/dev/null
      else
        log "Failed to remove peer"
      fi
    done
  else
    log "check-expiry failed (HTTP $http_code)"
  fi
  sleep "$CHECK_INTERVAL"
done
SCRIPT

install_file /usr/local/bin/wg-resync.sh 700 << 'SCRIPT'
#!/bin/bash
# Tells the backend that wg0 came up so it re-adds the peers from its database (peers added with `wg set` live only
# in memory). Retries for ~15 minutes in case the backend is down too (e.g. both servers rebooted).
. /etc/vpnctl/agent.env
URL="${BACKEND_URL}/api/webhook/region-boot"
json_escape() { local bs='\' q='"' s; s=${1//"$bs"/"$bs$bs"}; printf '%s' "${s//"$q"/"$bs$q"}"; }
BODY="{\"regionId\":\"$REGION_ID\",\"secret\":\"$(json_escape "$WEBHOOK_SECRET")\"}"

for i in $(seq 1 60); do
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST "$URL" -H 'Content-Type: application/json' -d "$BODY")
  case "$code" in
    200|202) echo "Backend notified (HTTP $code), resync started"; exit 0 ;;
    401|404) echo "Backend rejected the request (HTTP $code): wrong webhook secret, region not registered, or backend not updated yet"; exit 1 ;;
  esac
  echo "Attempt $i: HTTP $code, retrying in 15s"
  sleep 15
done
echo "Gave up; the backend also resyncs every region when it starts, or use Resync peers in the admin panel"
exit 1
SCRIPT
log "wg-monitor, wg-expiry and wg-resync scripts installed"

install_file /etc/systemd/system/wg-monitor.service 644 << 'UNIT'
[Unit]
Description=WireGuard Handshake Monitor
After=network-online.target wg-quick@wg0.service
Wants=network-online.target wg-quick@wg0.service

[Service]
Type=simple
ExecStart=/usr/local/bin/wg-monitor.sh
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

install_file /etc/systemd/system/wg-expiry.service 644 << 'UNIT'
[Unit]
Description=WireGuard Peer Expiry Handler
After=network-online.target wg-quick@wg0.service
Wants=network-online.target wg-quick@wg0.service

[Service]
Type=simple
ExecStart=/usr/local/bin/wg-expiry.sh
Restart=always
RestartSec=5

[Install]
WantedBy=multi-user.target
UNIT

install_file /etc/systemd/system/wg-resync.service 644 << 'UNIT'
[Unit]
Description=Ask the VPN backend to re-add WireGuard peers after wg0 starts
After=network-online.target wg-quick@wg0.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/wg-resync.sh

[Install]
# Started at boot and every time wg-quick@wg0 is (re)started
WantedBy=multi-user.target wg-quick@wg0.service
UNIT

systemctl daemon-reload
systemctl enable wg-monitor wg-expiry wg-resync >/dev/null 2>&1
# Only the helper services restart; WireGuard itself is not touched
systemctl restart wg-monitor wg-expiry
log "Services enabled; wg-monitor and wg-expiry restarted"

# ---------------------------------------------------------------------------
# MTU (AWS jumbo frames made wg-quick pick 8921; 1420 is right for WireGuard over a 1500 internet path)
# ---------------------------------------------------------------------------
if [ -f "$WG_CONF" ]; then
  cp -p "$WG_CONF" "$WG_CONF.$(date +%Y%m%d-%H%M%S).bak"
fi
if ip link show "$WG_IFACE" >/dev/null 2>&1; then
  /usr/local/bin/vpnctl-wg.sh set-mtu "$MTU" >/dev/null
  log "MTU $MTU set on $WG_IFACE (live) and in $WG_CONF"
else
  log "WARNING: $WG_IFACE is not up; MTU not changed"
fi

echo ""
log "Status:"
/usr/local/bin/vpnctl-wg.sh status | sed 's/^/  /'
echo ""
echo "UPGRADE_OK version=$SCRIPT_VERSION"
