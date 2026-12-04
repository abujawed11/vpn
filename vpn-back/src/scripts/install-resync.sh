#!/usr/bin/env bash
set -euo pipefail

###############################################################################
# Installs wg-resync.service on an EXISTING VPN region (Phase 2 of the plan).
#
# After wg-quick@wg0 starts (VPS boot or `systemctl restart wg-quick@wg0`), the service tells the backend
# (POST /api/webhook/region-boot) and the backend re-adds every active peer from the database. Peers added with
# `wg set` live only in memory, so without this a reboot drops every user.
#
# Safe on a live server: it does NOT touch wg0.conf, the peers or the WireGuard service.
#
# Usage (as root):
#   sudo ./install-resync.sh                                  # read settings from /usr/local/bin/wg-monitor.sh
#   sudo ./install-resync.sh <REGION_ID> <BACKEND_URL> <WEBHOOK_SECRET>
###############################################################################

if [ "$EUID" -ne 0 ]; then
  echo "Run as root (sudo)." >&2
  exit 1
fi

MONITOR=/usr/local/bin/wg-monitor.sh

if [ "$#" -eq 3 ]; then
  REGION_ID="$1"
  BACKEND_URL="${2%/}"
  WEBHOOK_SECRET="$3"
elif [ "$#" -eq 0 ] && [ -f "$MONITOR" ]; then
  # wg-monitor.sh (written by remote-install.sh) has lines like: REGION_ID="canada-vpn"
  read_var() { sed -n "s/^$1=\"\(.*\)\"$/\1/p" "$MONITOR" | head -n1; }
  REGION_ID="$(read_var REGION_ID)"
  WEBHOOK_SECRET="$(read_var WEBHOOK_SECRET)"
  BACKEND_URL="$(read_var BACKEND_URL)"
  BACKEND_URL="${BACKEND_URL%/api/webhook/handshake}"
  if [ -z "$REGION_ID" ] || [ -z "$WEBHOOK_SECRET" ] || [ -z "$BACKEND_URL" ]; then
    echo "Could not read REGION_ID / BACKEND_URL / WEBHOOK_SECRET from $MONITOR; pass them as arguments." >&2
    exit 1
  fi
else
  echo "Usage: $0 [<REGION_ID> <BACKEND_URL> <WEBHOOK_SECRET>]" >&2
  exit 1
fi

echo "Region:  $REGION_ID"
echo "Backend: $BACKEND_URL"

cat > /usr/local/bin/wg-resync.sh << EOF
#!/bin/bash
# Tells the backend that wg0 came up so it re-adds the peers from its database. Retries for ~15 minutes in case the
# backend is down too (e.g. both servers rebooted).
URL="${BACKEND_URL}/api/webhook/region-boot"
BODY='{"regionId":"${REGION_ID}","secret":"${WEBHOOK_SECRET}"}'

for i in \$(seq 1 60); do
  code=\$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 -X POST "\$URL" -H 'Content-Type: application/json' -d "\$BODY")
  case "\$code" in
    200|202) echo "Backend notified (HTTP \$code), resync started"; exit 0 ;;
    401|404) echo "Backend rejected the request (HTTP \$code): wrong webhook secret, region not registered, or backend not updated yet"; exit 1 ;;
  esac
  echo "Attempt \$i: HTTP \$code, retrying in 15s"
  sleep 15
done
echo "Gave up; the backend also resyncs every region when it starts, or use Resync peers in the admin panel"
exit 1
EOF
# Holds the webhook secret: root only
chmod 700 /usr/local/bin/wg-resync.sh

cat > /etc/systemd/system/wg-resync.service << 'EOF'
[Unit]
Description=Ask the VPN backend to re-add WireGuard peers after wg0 starts
After=network-online.target wg-quick@wg0.service
Wants=network-online.target

[Service]
Type=oneshot
ExecStart=/usr/local/bin/wg-resync.sh
StandardOutput=journal
StandardError=journal

[Install]
# Started at boot and every time wg-quick@wg0 is (re)started
WantedBy=multi-user.target wg-quick@wg0.service
EOF

systemctl daemon-reload
systemctl enable wg-resync.service

echo "Testing: asking the backend for a resync now (only adds missing peers)..."
if systemctl start wg-resync.service; then
  echo "✅ wg-resync installed and working"
else
  echo "⚠️ wg-resync installed, but the test call failed. See: journalctl -u wg-resync -n 20" >&2
fi
