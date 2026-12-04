# VPN Admin Controls + AJBrowser VPN — Full Plan

**Created:** 2026-12-04
**Status:** Planning only — no code written yet.
**Repos involved:** `D:\react\vpn` (this repo: VPN backend + frontend) and `D:\react\AJBrowser` (the WPF/WebView2 browser).

This document records everything discussed: how a VPN can work inside AJBrowser, how proxies work, the current state of the
VPN application and servers, the problems found, the corrected advice, and the full build plan.

> ⚠️ **Secrets rule for this file:** never paste a WireGuard `PrivateKey`, SSH private key, `.env` value or webhook secret
> here. Public keys and public IPs are fine.

> **Usage context (confirmed 2026-12-04):** the VPN application is used **only by the owner** (one admin account).
> There are no other users and no free/paid plans in practice. Plan limits, user management and monetization items are
> therefore **deprioritized** (kept in the backlog only in case the app is opened to others later).

---

## Table of contents

1. [Goal](#1-goal)
2. [Background: proxy vs VPN vs extension](#2-background-proxy-vs-vpn-vs-extension)
3. [How a VPN fits into AJBrowser](#3-how-a-vpn-fits-into-ajbrowser)
4. [Current state of the VPN application](#4-current-state-of-the-vpn-application)
5. [Current state of the servers](#5-current-state-of-the-servers)
6. [Problems found](#6-problems-found)
7. [Corrected advice (what NOT to do by hand)](#7-corrected-advice-what-not-to-do-by-hand)
8. [Design: automatic vs buttons](#8-design-automatic-vs-buttons)
9. [Build plan (phases)](#9-build-plan-phases)
10. [Extra admin actions (backlog)](#10-extra-admin-actions-backlog)
11. [AJBrowser side plan](#11-ajbrowser-side-plan)
12. [Open questions](#12-open-questions)
13. [Reference: commands](#13-reference-commands)
14. [Reference: files](#14-reference-files)
15. [Reference: external links](#15-reference-external-links)

---

## 1. Goal

1. Give AJBrowser a **built-in VPN** that only covers browser traffic (not the whole PC), using the existing WireGuard
   VPS regions.
2. Control the WireGuard servers **from the VPN web application** (buttons + automation) instead of SSH commands.
3. Let AJBrowser **sign in to the VPN backend** and get its own WireGuard config (a "Browser" device) automatically.

---

## 2. Background: proxy vs VPN vs extension

### How a proxy works

```
No proxy:    AJBrowser ─────────────────────────────► example.com   (site sees YOUR IP)
With proxy:  AJBrowser ───► Proxy server (Canada) ───► example.com   (site sees the PROXY's IP)
```

| Type | How it works | What the proxy can see |
|---|---|---|
| HTTP proxy | For `https://` the browser sends `CONNECT example.com:443`; the proxy opens a raw tunnel and TLS runs end to end through it | Site name only for HTTPS; everything for plain `http://` |
| HTTPS proxy | Same, but the browser→proxy link is also encrypted | Same; ISP can't see which sites |
| SOCKS5 | Generic TCP relay, one level below HTTP; Chromium also does DNS lookups through it | Site name / IP |

### Proxy vs VPN

- A **VPN** (WireGuard/OpenVPN) creates a virtual network adapter at the OS level, so **every app** goes through an
  encrypted tunnel. Needs a driver + admin rights.
- A **proxy** is per-app: only apps configured to use it go through it.
- Browser "VPNs" (e.g. Opera's built-in VPN) are actually proxies.

### Why not an extension

VPN extensions are just proxy controllers using `chrome.proxy` + `webRequest` auth. WebView2 supports only part of the
Chrome extension APIs, and `chrome.proxy` is very likely **not** among them (not verified — can be tested with the
"load extension" button in AJBrowser's Debug Diagnostics window). They also lock you into a vendor's account.
**Decision: no extension; use a proxy built into AJBrowser.**

---

## 3. How a VPN fits into AJBrowser

### Options considered (with an existing WireGuard VPS)

| Option | How | Verdict |
|---|---|---|
| **A. Activate the WireGuard app** | Config has `AllowedIPs = 0.0.0.0/0, ::/0`, so the whole PC goes through the VPS | Works now, no code, but not a browser feature and affects the whole PC |
| **B. wireproxy inside AJBrowser** | `wireproxy` speaks WireGuard in user space (no driver/admin) and exposes a local SOCKS5 proxy; AJBrowser points WebView2 at it | ✅ **Chosen.** Browser-only, encrypted, no external app needed |
| C. SOCKS server on VPS + split tunnel | Dante/3proxy on VPS bound to `10.80.2.1`; WireGuard app with `AllowedIPs = 10.80.2.0/24`; browser uses `socks5://10.80.2.1:1080` | Works but needs the WireGuard app running; two things to manage |
| D. Plain public proxy (Squid with password) | No WireGuard at all | ❌ Weaker: PC→proxy link not encrypted like WireGuard |
| Free public proxy lists | — | ❌ Never: often run to snoop/inject |

### Option B data flow

```
AJBrowser ──socks5──► 127.0.0.1:25344 (wireproxy) ══WireGuard══► VPS (Canada) ──► internet
          (local only)                         (encrypted tunnel)
```

- The local SOCKS5 needs no login (it only listens on 127.0.0.1); WireGuard keys provide the security. This also avoids
  Chromium's limitation that **SOCKS5 with username/password is not supported**.
- wireproxy binary goes in `%LOCALAPPDATA%\AJBrowser\Tools\` (same pattern as FFmpeg).
- ⚠️ **The browser must use its own WireGuard peer** (e.g. `10.80.2.3`). One key pair = one peer; running the same
  config in the WireGuard app and wireproxy at the same time makes them fight. This is why the VPN app needs
  **multiple devices per user per region** (Phase 1).

---

## 4. Current state of the VPN application

### Architecture

```
vpn-front (React/Vite)  ──►  vpn-back (Node/Express + Prisma + MySQL + Socket.IO)  ──SSH as "vpnctl"──►  VPS regions
                                                                                    sudo /usr/local/bin/vpnctl-wg.sh
                                                                                         dump | add-peer | remove-peer
```

### How it works today

- **Add region (admin):** `POST /api/setup/run-automation` (admin only) SSHes in with an uploaded key / `.ppk` /
  password and runs `vpn-back/src/scripts/remote-install.sh`, which: installs WireGuard, creates the `vpnctl` user with
  the backend's SSH public key, creates `vpnctl-wg.sh`, writes `wg0.conf` (no peers), enables `wg-quick@wg0`, opens UFW,
  installs `wg-monitor` + `wg-expiry` services. Region is then registered via `POST /api/setup/register-region`.
- **Get config (user):** `POST /api/config` → generates keys (`wg genkey` in the container) → `vpnctl-wg.sh dump` →
  picks free IP (`lib/ipAlloc.js`, `.2`–`.254`) → `vpnctl-wg.sh add-peer <pub> <ip>/32` → saves in `vpn_configs` →
  returns `myvpn-<regionId>.conf`. (The user's PC file `myvpn-canada-vpn` came from here.)
- **Timer:** `wg-monitor.sh` (every 15 s) posts the first handshake to `/api/webhook/handshake`; `wg-expiry.sh`
  (every 60 s) asks `/api/webhook/check-expiry`, removes expired peers with `wg set … remove`, reports to
  `/api/webhook/expired`. Socket.IO pushes updates to the dashboard.
- **Routes mounted** (`vpn-back/src/index.js`): `/api/auth`, `/api/regions`, `/api/config`, `/api/webhook`,
  `/api/setup`, `/api/admin/regions` (admin).

### Database (`vpn-back/prisma/schema.prisma`)

- `User` (email, username, password, role `user|admin`, plan `free|paid`)
- `Region` (id, name, host, endpoint, **serverPublicKey**, baseIp, dns, isActive)
- `VpnConfig` (userId, regionId, publicKey, **privateKey (plain text)**, ip, firstHandshakeAt, expiresAt, isActive,
  customDuration, adBlockEnabled) with **`@@unique([userId, regionId])`** → only one config per user per region.

### Deployment (Docker Compose)

- `docker-compose.yml` is in the **repo root** (not inside `vpn-back`); `vpn-back/Dockerfile` exists
  (`node:20-alpine` + `wireguard-tools` + `openssh-client`).
- Services: `mysql` (container `vpn-mysql`, `restart: unless-stopped`, volume `mysql_data`) and `vpn-back`
  (port `5060`, `.env` from `vpn-back/.env`, SSH key `./vpnctl_ed25519` mounted read-only at
  `/run/secrets/vpnctl_ed25519`).
- `docker-entrypoint.sh` copies the key to `/root/.ssh` and runs `npx prisma db push --skip-generate` on every start
  (schema changes apply automatically on deploy).
- On the server the container is `vpn-vpn-back-1` → Compose project folder is named `vpn`. Find it with:
  `docker inspect vpn-vpn-back-1 --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}'`
  (notes say `/home/ubuntu/vpn`, but the user logs in as `root`, so verify).
- Deploy: `git pull && docker compose build vpn-back && docker compose up -d && docker logs vpn-vpn-back-1 -f`.

---

## 5. Current state of the servers

There are **two different servers**:

| Server | Role | Details |
|---|---|---|
| `srv991231` (non-AWS VPS) | Runs the **VPN backend** + MySQL (Docker), also Link Cloud (`link-cloud-api`, `link-cloud-worker`, `link-cloud-redis`) and `seedr-server-aria2` | Shows "System restart required" |
| AWS EC2 `ip-172-31-11-37`, public `15.156.81.55` (Canada) | **WireGuard region** | `wg0`, `10.80.2.1/24`, port `51820/udp`, outbound iface `ens5` |

### WireGuard VPS findings (2026-12-04)

- `wg-quick@wg0` active since 2026-10-16.
- One peer: the user's PC, `10.80.2.2/32`; ~34 GiB sent / 1.46 GiB received.
- `/etc/wireguard/` contains `server.key`, `server.pub`, `wg0.conf` (all from 2026-10-16).
- `wg0.conf` has **no `[Peer]` sections** ("Peers will be added dynamically via vpnctl-wg.sh").
- `wg0` MTU is **8921** (wg-quick derived it from AWS jumbo-frame MTU 9001).
- `PROJECT_SUMMARY.md` lists older region IPs (`ca-toronto` = `35.183.23.201`); those are outdated.

### Regions registered in the admin panel (checked 2026-12-04 at `https://vpn.abuwebdev.in/admin/regions`)

| ID | Name | Host IP | Base IP | Status | Notes |
|---|---|---|---|---|---|
| `canada-vpn` | canada-vpn | `15.156.81.55` | `10.80.2` | Active | AWS (ca-central-1); this is the VPS inspected above |
| `us-central1-b` | us-central1-b | `34.132.253.165` | `11.10.0` | Active | Looks like Google Cloud (zone name); ⚠️ base IP is public address space, see P14 |

The admin panel is served at **`vpn.abuwebdev.in`** (older docs mention `vpn.engageswap.in`).

### User's PC

- WireGuard for Windows with tunnel `myvpn-canada-vpn`: Address `10.80.2.2/32`, DNS `1.1.1.1`,
  Peer endpoint `15.156.81.55:51820`, AllowedIPs `0.0.0.0/0, ::/0`, keepalive 25.

---

## 6. Problems found

| # | Severity | Problem | Fix (phase) |
|---|---|---|---|
| P1 | 🔴 | **Server private key of the Canada VPS was pasted in chat** → treat as leaked (allows impersonating the server / MITM; does not decrypt past traffic thanks to WireGuard's forward secrecy) | Rotate through the app (Phase 5) |
| P2 | 🔴 | **Peers are lost on reboot**: `add-peer` uses `wg set` (in memory only); a VPS reboot or `wg-quick` restart drops every user | Automatic resync from MySQL (Phase 2) |
| P3 | 🔴 | **`vpn-back` has no `restart:` policy** in `docker-compose.yml` → after a reboot of `srv991231` the backend stays down | Add `restart: unless-stopped` (Phase 1) |
| P4 | 🟠 | **One config per user per region** (`@@unique([userId, regionId])`) → a Browser config would replace the PC config | Devices (Phase 1) |
| P5 | 🟠 | **MTU 8921** on `wg0` | MTU 1420 live + in `wg0.conf` + client configs + `remote-install.sh` (Phase 3) |
| P6 | 🟠 | App can't rotate the server key; `regions.serverPublicKey` must stay in sync | Rotate-key action (Phase 5) |
| P7 | 🟠 | Re-running `remote-install.sh` rewrites `wg0.conf` and restarts WireGuard (drops peers) → not usable as an "upgrade" | Separate upgrade script (Phase 3) |
| P8 | 🟡 | `ssh.js` uses `hostVerifier: () => true` (accepts any server) | Pin host keys (backlog) |
| P9 | 🟡 | WireGuard client private keys stored in plain text in MySQL | Encrypt at rest (backlog) |
| P10 | 🟡 | `mysql` image is unpinned (`mysql` = latest) → a pull could jump major versions | Pin to the **currently running** version (never downgrade) (Phase 1) |
| P11 | 🟡 | AWS egress is billed (~$0.09/GB beyond 100 GB/month free); 34 GiB already used by one peer | Data usage page (backlog) |
| P12 | 🟠 | **`15.156.81.55` is NOT an Elastic IP** (confirmed) → it changes if the instance is stopped/started, breaking every config and the backend's SSH access | Allocate + associate an Elastic IP, then update the region's host/endpoint and re-download configs (see Phase 5); "edit endpoint" action |
| P13 | ℹ️ | `vpnctl_ed25519` (private SSH key) is in the repo folder | Correctly git-ignored — keep it that way |
| P14 | 🟡 | Region `us-central1-b` uses base IP `11.10.0` — `11.0.0.0/8` is **public** address space (not private like `10.x`). Real sites in `11.10.0.0/24` become unreachable for its users | Move the region to a `10.x` subnet (requires re-issuing its configs); add validation in the region form/`remote-install.sh` to only allow `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` |
| P15 | 🔴 | **Region agents still posted to the dead `vpn.engageswap.in`** (`/etc/vpnctl/agent.env` `BACKEND_URL`): first-handshake, expiry and region-boot resync webhooks all failed (HTTP 000), so devices stayed *Pending* and reboot recovery didn't work. Upgrade server kept the old URL because the backend had no `BACKEND_URL` | ✅ Fixed 2026-12-04: `BACKEND_URL=https://vpn.abuwebdev.in` + `APP_CONFIG_DURATION_MINUTES=0` in `vpn-back/.env`, Upgrade server re-run; monitor now gets HTTP 200. Other regions need the same Upgrade |

---

## 7. Corrected advice (what NOT to do by hand)

Earlier in the discussion, before the VPN app was examined, manual SSH steps were suggested. **Do not run these by hand:**

- ❌ **Appending the PC peer to `wg0.conf`.** MySQL is the source of truth; a peer in `wg0.conf` would come back on every
  restart even after `wg-expiry` removed it, breaking the timer. → Use automatic resync (Phase 2) instead.
- ❌ **Rotating the server key manually.** `regions.serverPublicKey` in MySQL would be wrong, so every new config would
  be broken. → Use the app's rotate-key action (Phase 5).
- ❌ **Re-running `remote-install.sh` on an existing region** (it rewrites `wg0.conf` and restarts WireGuard).

Until Phases 2 + 3 are deployed and the region is upgraded: **avoid rebooting the Canada VPS** or restarting `wg-quick@wg0`. If it happens, the user's peer
must be re-added (`sudo /usr/local/bin/vpnctl-wg.sh add-peer <pc-public-key> 10.80.2.2/32`).

Until Phase 1 ships: after rebooting `srv991231`, run `docker compose up -d` in the project folder.

---

## 8. Design: automatic vs buttons

Principle: anything that protects users must be **automatic**; buttons are for decisions and manual fallbacks.

### Automatic (no button)

| What | How |
|---|---|
| Re-add peers after VPS reboot | A systemd oneshot on the VPS (after `wg-quick@wg0`) posts "region booted" to the backend with the webhook secret; backend re-adds all active peers from MySQL |
| MTU 1420 | Part of the config template and install/upgrade scripts |
| Server health check | Backend checks each region every few minutes (SSH reachable, `wg0` up); status dot on region card |

### Admin buttons (`vpn-front/src/pages/admin/RegionsDashboard.jsx`, per region)

| Button | Does | Safety |
|---|---|---|
| **Peers** | Table: user, device, IP, last handshake, data used, endpoint; **Remove** per peer | Read-only except Remove |
| **Resync peers** | Manual fallback for the automatic resync | Safe any time |
| **Upgrade server** | Pushes latest `vpnctl-wg.sh` + services, fixes MTU; uses the admin `ubuntu` SSH login / `.ppk` once | Live log output |
| **Rotate server key** | New key, no WireGuard restart; DB updated; users told to re-download. Devices still using the old server key disconnect at their next handshake (~2–3 min) until they re-download | ⚠️ Type region id to confirm |
| **Disable / Enable** | Already exists (`isActive`) | — |

### User dashboard (`vpn-front/src/pages/Dashboard.jsx`) → devices

```
Canada (Toronto)        ● online
  💻 PC        10.80.2.2   last seen 2 min ago    [Download] [QR] [Delete]
  🌐 Browser   10.80.2.3   last seen —            [Download] [QR] [Delete]
  [+ Add device]
```

- Timer and plan limits apply **per device** (e.g. free = 1 device per region).
- "⚠️ Config outdated — download again" banner when the server key changed.

---

## 9. Build plan (phases)

### Phase 1 — Database devices + deployment fixes  ✅ code done (branch `phase1-devices`, not deployed yet)

- [x] Add `deviceName` (default `"Default"`), `clientType` (`wireguard-app | ajbrowser`) and `serverKeyVersion` to
  `VpnConfig`; `keyVersion` to `Region`.
- [x] Unique key changed to `@@unique([userId, regionId, deviceName])`, plus `@@index([userId])` for the foreign key.
  - `prisma db push` would drop the old unique index first (MySQL refuses: the user foreign key needs it) and stops
    on the unique-constraint warning, which would crash the container (`set -e` in the entrypoint). So the change ships
    as a manual migration: `vpn-back/prisma/migrations/add_devices.sql` (safe order, Prisma's index names).
- [x] `POST /api/config` takes `deviceName` + `clientType`; returns the existing config of that device or makes a new
  one. Re-downloading updates `serverKeyVersion` (that is how outdated configs get fixed after a key rotation).
- [x] Free-plan limit now counts **distinct regions** (any number of devices in a region already used).
- [x] When a device's config is replaced (expired → regenerated), its **old peer is removed** from the server
  (previously it could stay on the server forever). If saving to the DB fails, the new peer is rolled back.
- [x] `GET /my-configs` returns `deviceName`, `clientType`, `isOutdated`, `usedRegions`.
- [x] `DELETE /api/config/:id` (was `/:regionId`) **removes the peer from the server** (previously only the DB row was
  deleted and the peer kept working). If the server can't be reached it returns 502; `?force=true` deletes anyway.
- [x] Download file name: `myvpn-<region>.conf` for Default (existing tunnel names unchanged),
  `myvpn-<region>-<device>.conf` otherwise (max 32 chars, WireGuard tunnel-name rules).
- [x] Dashboard: Device field, device badge per config, delete by id with "delete anyway" fallback, outdated banner.
- [x] Fixed: `/api/webhook/handshake` crashed (`expiresAt.toISOString()` on null) for **unlimited** sessions after
  saving the handshake → 500 to `wg-monitor`.
- [x] `docker-compose.yml`: `restart: unless-stopped` on `vpn-back`.
- [ ] Pin the MySQL image — **only to the version already running** (check with
  `docker exec vpn-mysql mysql --version`). ⚠️ Earlier advice said `mysql:8.4`: if the server runs 9.x that would be a
  downgrade, which MySQL does not support and could break the database.
- ~~Per-plan device limits~~ — not needed (single user).

#### Phase 1 deploy steps (on `srv991231`)

1. Back up the database:
   `docker exec vpn-mysql sh -c 'mysqldump -uroot -p"$MYSQL_ROOT_PASSWORD" vpn_db' > vpn_db-backup-$(date +%F).sql`
2. `cd <compose folder> && git pull` (after merging/pushing `phase1-devices`).
3. Apply the migration **before** rebuilding:
   `docker exec -i vpn-mysql sh -c 'mysql -uroot -p"$MYSQL_ROOT_PASSWORD" vpn_db' < vpn-back/prisma/migrations/add_devices.sql`
4. `docker compose build vpn-back && docker compose up -d` → `docker logs vpn-vpn-back-1 -f` should show
   "The database is already in sync with the Prisma schema".
5. Rebuild/redeploy the frontend (`vpn-front`, `npm run build`) — the new backend's DELETE route is not compatible with
   the old dashboard, so deploy both together.
6. Check: dashboard lists the existing config as device **Default**; add a test device in a region, then delete it and
   confirm with `sudo wg show` on the VPS that its peer is gone.

### Phase 2 — Peer resync (automatic + button)  ✅ code done (branch `phase2-resync`, not deployed yet)

- [x] Backend service `resyncRegion(regionId)` (`vpn-back/src/lib/resync.js`): active `VpnConfig` rows → `dump` →
  `add-peer` the ones missing on the server or with the wrong IP (batched, one SSH connection per 25 commands).
  Active configs that are already expired are skipped (wg-expiry removes them). Peers on the server that no active
  config knows are **orphans**: reported only, removed when asked (open question 5 → report by default; button
  "Remove orphans" or `RESYNC_REMOVE_ORPHANS=true`). Before removing, each orphan is checked in the DB again (a config
  being created adds its peer before saving its row). Concurrent resyncs of one region share one run.
- [x] `POST /api/webhook/region-boot` (secret-protected) → answers 202 and runs `resyncRegion` in the background
  (retries SSH 6× every 10 s, the VPS may have just booted).
- [x] Backend start → resyncs every active region after 15 s (covers a VPS reboot while the backend was down;
  `RESYNC_ON_STARTUP=false` disables it).
- [x] VPS: `wg-resync.service` (oneshot, `After=wg-quick@wg0.service`, `WantedBy=multi-user.target
  wg-quick@wg0.service` → runs at boot **and** on every `wg-quick@wg0` restart) running `/usr/local/bin/wg-resync.sh`
  (root-only, holds the secret; retries for ~15 min while the backend is unreachable).
  - Installed by `upgrade.sh` (Phase 3): existing regions via **Upgrade server**, new regions via
    `remote-install.sh` (which runs `upgrade.sh`). (An interim `install-resync.sh` was replaced by `upgrade.sh`.)
- [x] `POST /api/admin/regions/:id/resync` (`{ removeOrphans? }`) + **Resync peers** button and result window in
  `RegionsDashboard.jsx`.
- [x] `execSsh(..., { quiet: true })` for `dump`: its first line is the server's **private key**, which was being
  copied into the container logs (`docker logs vpn-vpn-back-1`). Consider old logs as having contained it (P1).

Phase 2 and Phase 3 deploy together (the VPS side of Phase 2 is installed by the Phase 3 upgrade): see
**Phase 2 + 3 deploy steps** below.

### Phase 3 — New control script + Upgrade server  ✅ code done (not deployed yet)

- [x] `vpn-back/src/scripts/upgrade.sh` — the single source for everything the backend manages on a region
  (idempotent; never rewrites peers, restarts WireGuard or changes the server key):
  - `vpnctl-wg.sh` v2: `dump`, `add-peer`, `remove-peer` (now validate the key and `a.b.c.d/32` — the script runs as
    root for the vpnctl user), `set-mtu <n>` (live + `wg0.conf`), `rotate-key` (for Phase 5: new key live with
    `wg set private-key`, old key/conf kept as `*.old`, prints `PUBLIC_KEY=`), `status` (key=value: version, iface,
    MTU live/conf, peers, uptime, reboot-required, load, RAM, disk, helper services — never the private key),
    `version`. Sudoers rule rewritten and checked with `visudo -cf`.
  - Settings (region ID, backend URL, webhook secret) moved to `/etc/vpnctl/agent.env` (root only, `600`).
    `wg-monitor.sh`, `wg-expiry.sh`, `wg-resync.sh` read it and are root-only (`700`); before, the secret was inside
    world-readable scripts. First run on an old region reads the settings from the old `wg-monitor.sh`.
  - `wg-monitor` / `wg-expiry` rewritten with the same behaviour plus: secret JSON-escaped, `curl --max-time`,
    state file in `/run` (cleared at boot, like the peers), monitor stops re-posting peers the backend answers 404
    for, expiry only accepts valid keys.
  - Services: wg-monitor, wg-expiry (restarted), wg-resync (enabled).
  - MTU 1420 live and `MTU = 1420` in `wg0.conf` (a dated backup of `wg0.conf` is made first).
  - Ends with the `status` output and `UPGRADE_OK version=2`.
  - The webhook secret is passed on **stdin** (`--secret-stdin`), so it is not on a command line that sudo logs.
- [x] `POST /api/admin/regions/:id/upgrade` (`{ username, sshKey? | password? }`): uploads `upgrade.sh` to a temp
  dir, runs it with sudo, streams the log over Socket.IO (`upgrade:log` / `upgrade:complete` / `upgrade:error`),
  then reads `status` **as vpnctl** to prove the backend's own access still works. The backend URL is passed only if
  `BACKEND_URL` is set; otherwise the server keeps the one it has. One upgrade per region at a time.
- [x] `GET /api/admin/regions/:id/status` (needs the upgraded script).
- [x] **Upgrade server** button + window (SSH user, key/.ppk or password, live log, status tiles).
- [x] `remote-install.sh`: `MTU = 1420` in `wg0.conf`; its own copies of `vpnctl-wg.sh`, sudoers and the
  monitor/expiry/resync services removed — it runs `upgrade.sh` instead. `run-automation` uploads both scripts.
- [x] Client config template (`generateConfigFile`): `MTU = 1420`.
- [ ] Run the upgrade on the Canada VPS and on `us-central1-b` (deploy steps below).

#### Phase 2 + 3 deploy steps

1. Deploy the backend + frontend (same as Phase 1 steps 2, 4, 5; no DB migration in these phases). The startup
   resync shows in `docker logs vpn-vpn-back-1` as `Resync canada-vpn (backend-start): ...` — on servers that are
   not upgraded yet it works too (it only uses `dump` / `add-peer`).
2. Optional: set `BACKEND_URL=https://<backend-url>` in `vpn-back/.env` (else the region keeps the URL it has).
3. Admin panel → **Upgrade server** on `canada-vpn`: user `ubuntu`, the AWS `.pem`/`.ppk`. Expect `UPGRADE_OK` and
   status tiles: script v2, MTU 1420 (conf 1420). Then the same for `us-central1-b` (its own user/key).
   Manual alternative: `scp vpn-back/src/scripts/upgrade.sh ubuntu@<IP>:` and `ssh ubuntu@<IP> 'sudo bash upgrade.sh'`.
4. **Resync peers** on each region: expect "Server and database already match" (or orphans listed; decide before
   pressing **Remove orphans** — e.g. a peer added by hand).
5. Check on the VPS: `systemctl is-enabled wg-resync`, `journalctl -u wg-monitor -n 20`, `ip link show wg0` (mtu 1420).
6. Real test (when convenient; the PC tunnel drops for a moment): `sudo systemctl restart wg-quick@wg0`
   → within ~10–30 s `sudo wg show` lists the peers again and the PC reconnects.
7. Optional: re-download the PC config to get `MTU = 1420` in it (WireGuard for Windows already picks 1420 by
   default, so this is cosmetic).

### Phase 4 — Admin peers page  ✅ code done (not deployed yet)

Routes in `vpn-back/src/routes/admin/peers.js` (mounted at `/api/admin/regions`, admin only). Works on servers that
are not upgraded yet (uses only `dump` / `remove-peer`). No DB migration.

- [x] `GET /api/admin/regions/:id/peers`: `dump` joined with `VpnConfig` + `User` → per peer: user, device, client
  type, IP, last handshake, rx/tx, endpoint, session, and a **state**: `ok`, `expired` (time up, wg-expiry removes it
  within a minute), `inactive` (config inactive but peer still on the server), `orphan` (no config), `missing`
  (active config not on the server → Resync). Totals: peers, traffic, count per state.
- [x] Actions:
  - **Expire now** (`POST …/peers/:configId/expire`): removes the peer and marks the config inactive, same as the
    timer running out. Chosen over a "kick" that keeps the config active, because the resync would put such a peer
    straight back. The user's dashboard refreshes (`timer:expired`); getting that device's config again makes new keys.
  - **Delete** (`DELETE …/peers/:configId`, `?force=true` if the server is unreachable): peer + config row.
  - **Remove** (`POST …/peers/remove` `{ publicKey }`): for orphan / inactive peers only; refused (409) for a key
    owned by an active config.
- [x] **Peers** button + window in `RegionsDashboard.jsx` (state badges, traffic, Refresh, Resync from inside).
- Note: rx/tx are WireGuard counters since the interface started (reset on reboot/restart); a running data-usage
  total needs storing samples (backlog: data usage page).

### Phase 5 — Rotate server key  ✅ code done (not deployed yet; the rotation itself is still to do)

- [x] `vpnctl-wg.sh rotate-key` (in control script v2, Phase 3): `wg genkey` → `wg set wg0 private-key` (live, no
  restart) → `server.key`/`server.pub` and the `PrivateKey` line in `wg0.conf` updated (old ones kept as `*.old`) →
  prints `PUBLIC_KEY=…`.
- [x] `POST /api/admin/regions/:id/rotate-key` (`{ confirm: "<region id>" }`), in `routes/admin/regions.js`:
  1. Refuses unless the server runs control script **v2** (else "Upgrade server first") **and** the server's
     current public key equals `regions.serverPublicKey` (if they already differ, fix that first with Edit).
  2. Rotates, saves the new `serverPublicKey`, bumps `keyVersion`, emits `config:outdated` to every user with an
     active config in the region (their dashboard refreshes and shows the "download again" banner).
  3. If saving fails after the server already rotated, the answer and the backend log carry the new public key to
     paste in Edit.
  - One upgrade / rotation per region at a time (shared lock; Edit is refused while one runs).
- [x] **Rotate key** button with type-the-region-id confirm; shows old/new key and how many users were told.
- [x] **Edit region** now bumps `keyVersion` (configs outdated + users told) when the server public key, endpoint or
  DNS changes — needed for the Elastic IP switch. The form sends only changed fields, so a form opened before a
  rotation can't write the old key back. A pasted key must be a valid WireGuard key.
- ⚠️ Correction to earlier notes: rotation does **not** keep users connected. WireGuard isn't restarted, but devices
  holding the old server public key fail their next handshake (~2–3 min) until they re-download.
- [ ] **Rotate the leaked Canada key** (P1) together with the **Elastic IP switch** (P12), so the PC config is
  re-downloaded only once — steps below.

#### Phase 5 run steps (Canada: Elastic IP + key rotation)

Prerequisites: Phases 2–4 deployed and **Upgrade server** done on `canada-vpn` (status shows script v2).
The PC tunnel is down from step 2 until step 6.

1. AWS console → EC2 → **Elastic IPs** → *Allocate Elastic IP address* → select it → *Associate* → the Canada
   instance. (The old `15.156.81.55` is released right away and stops working.)
2. Check the instance's security group still allows **UDP 51820** from anywhere and **TCP 22** from `srv991231`.
3. Admin panel → **Edit** `canada-vpn`: Host = new IP, Endpoint = `<new IP>:51820` → Save (configs marked outdated).
4. **Peers** on `canada-vpn` loads → the backend reaches the new IP.
5. **Rotate key** → type `canada-vpn` → note the new public key.
6. User dashboard → **Download** the PC config again → in WireGuard for Windows remove the old `myvpn-canada-vpn`
   tunnel and import the new file (same name) → Activate. Check: `sudo wg show` on the VPS shows a fresh handshake;
   whatismyip shows the new Elastic IP.
7. Optional: `us-central1-b` — rotate only if its key was ever exposed (not known). On GCP, check whether its
   external IP is static (VPC network → IP addresses → *Reserve*), same reason as P12.
- Cost note: AWS bills every public IPv4 (~$0.005/hour ≈ $3.6/month) whether auto-assigned or Elastic, so an
  Elastic IP attached to a running instance costs about the same as now. An Elastic IP **not** attached to a running
  instance is still billed — release it if the server is ever removed.

### Phase 6 — User dashboard devices view  ✅ code done (not deployed yet)

- [x] "My Devices" grouped by region, with a server online/offline dot per region (`vpn-front/src/pages/Dashboard.jsx`).
- [x] Per device: name + icon (💻 / 🌐 AJBrowser), IP, **connected / last seen …** (handshake within 3 min =
  connected), download/upload since the server's WireGuard started, status badge, outdated banner.
- [x] **+ Add device** per region: inline name field with suggestions (PC, Phone, Laptop, Tablet — ones already used
  are hidden), refuses a duplicate name, creates and downloads the config. The top card is now "Add a Device" (for
  a region with no devices yet; admin duration / ad-block options still there).
- [x] Download / **QR** / Delete per device. QR is drawn in the browser with the `qrcode` npm package (new frontend
  dependency) for the WireGuard mobile app; the window warns that it contains the private key. Expired devices show
  **Get new config**.
- [x] Per-device timer bar now uses the real session length (`expiresAt − firstHandshakeAt`), was hard-coded to
  5 minutes; label "N of M min left".
- [x] Backend: `GET /api/config/my-devices-status` → live state of the user's own peers only, from `dump` cached
  ~20 s per region (`dumpPeersCached` in `lib/wgServer.js`), so dashboards polling every 30 s don't each open an
  SSH connection; an unreachable server is cached too.
- Note: `npm audit` on `vpn-front` reports existing high-severity advisories in vite, react-router, socket.io-client
  (ws / socket.io-parser), rollup, postcss — not from `qrcode`. Worth an `npm audit fix` / upgrade pass (backlog).

### Phase 7 — AJBrowser connection (VPN backend side)  ✅ code done (not deployed yet)

- [x] **App tokens** (`lib/appTokens.js`, table `app_tokens` / model `AppToken`): `POST /api/auth/device-login`
  → random 256-bit token `ajb_…`, shown once, stored as SHA-256 hash (+ 12-char prefix for lists), with label
  (computer name), app version, created, last used (time + IP, written at most once a minute), revoked.
  App tokens only work on `/api/app/*`; the web JWT does not work there and vice versa.
- [x] Each app token gets its **own VPN device**: `Browser`, `Browser 2`, … — never a name another live app token
  uses or one of the user's own dashboard devices (e.g. `PC`), so two installs never share a key and the app can't
  take over a device. `VpnConfig.appTokenId` records which token made a config.
- [x] **Revoke** removes the token **and its VPN configs** (peers off the servers, configs inactive; resync won't
  add them back) — otherwise a lost laptop's stored WireGuard key would keep working. User: dashboard
  **Connected Apps → Sign out** (`GET/DELETE /api/auth/app-tokens[/:id]`); app itself: `POST /api/app/sign-out`;
  admin (all users): `GET/DELETE /api/admin/app-tokens[/:id]` (API only, no admin UI yet).
- [x] `GET /api/app/regions`, `POST /api/app/config`, `GET /api/app/me`, `GET /api/app/info` (contract below).
- [x] Minimum version: `APP_MIN_VERSION` → 426 on sign-in and on every `/api/app` call with an older
  `X-App-Version`; `/api/app/info` also says `updateAvailable` (`APP_LATEST_VERSION`, `APP_DOWNLOAD_URL`).
- [x] Default region `APP_DEFAULT_REGION`; app session length `APP_CONFIG_DURATION_MINUTES` (set `0` for unlimited,
  else the user's plan default applies and the browser VPN expires like any device).
- [x] `TRUST_PROXY` env (behind nginx) so "last used from" shows the real IP.
- [x] Refactor: config create/return logic moved from `routes/config.js` to `lib/deviceConfig.js`
  (`getOrCreateDeviceConfig`), shared by the dashboard and the app (behaviour unchanged; admin options still
  checked against the role in the database).
- [x] Schema: new table + nullable column → applied by `prisma db push` on container start, no manual migration.
- Not done (single user, deprioritized): per-client allow switch, kill-switch/ad-block policy from the server,
  Link Cloud shared account (open question 4), sign-in rate limiting (also missing on `/api/auth/login`; backlog).

#### API contract for AJBrowser

All JSON. After sign-in send `Authorization: Bearer <token>` and `X-App-Version: <version>`.

| Call | Body / query | Answer |
|---|---|---|
| `GET /api/app/info?version=1.0.0` | — (no token) | `{ minVersion, latestVersion, downloadUrl, updateRequired, updateAvailable }` |
| `POST /api/auth/device-login` | `{ username, password, clientType: "ajbrowser", label, appVersion }` | 201 `{ token, tokenId, deviceName, user }` · 401 bad login · 426 too old |
| `GET /api/app/me` | — | `{ user: { username }, deviceName, label, configs: [{ regionId, regionName, ip, isOutdated, status, remainingMinutes, isUnlimited }] }` |
| `GET /api/app/regions` | — | `{ regions: [{ id, name }], defaultRegionId }` |
| `POST /api/app/config` | `{ regionId }` | `{ regionId, regionName, deviceName, ip, keyVersion, created, config, status, remainingMinutes, isUnlimited }` — `config` is the full WireGuard `.conf` text for wireproxy |
| `POST /api/app/sign-out` | — | `{ success, configsRemoved }` |

Errors: `{ error }` with 400 (bad region), 401 (no/revoked token → sign in again), 403 (plan limit), 426 (update;
`minVersion`), 500. App behaviour to build: call `/api/app/config` when the VPN is switched on or the region changes,
again when `status` is `expired` (new keys, restart wireproxy) or `isOutdated` (server key rotated), and treat 401 as
"signed out".

### Phase 8+ — Backlog

See [section 10](#10-extra-admin-actions-backlog).

---

## 10. Extra admin actions (backlog)

⭐ = recommended early.

### AJBrowser connection
- ⭐ App tokens with revoke · ⭐ per-client switch · minimum version · default region · browser policy (kill switch,
  region switching, ad-block DNS) · Link Cloud single account (optional)

### Users and plans
- ⭐ User list with search (plan, role, devices, data used, last online)
- ⭐ Change plan / extend time / unlimited (move `customDuration` to user level)
- Suspend / ban user (removes peers in every region, blocks sign-in)
- Kick device (disconnect now, keep device) · reset password · "view as user" · device limit per plan

### Servers and regions
- ⭐ Server health page (SSH, `wg0`, CPU/RAM/disk, uptime, reboot-required, peer count)
- ⭐ Data usage + estimated AWS cost (from `wg show` transfer counters)
- Region capacity (max 253 peers per /24; hide when full)
- Maintenance mode (hide from new users, banner for existing, safe reboot → auto resync)
- Reboot / restart WireGuard button (with resync after)
- ~~Edit endpoint / IP (marks configs outdated)~~ done in Phase 5 (Edit bumps the config version)

### Security
- ⭐ Rotate server key (Phase 5) · pin SSH host keys (replace `hostVerifier: () => true`) · audit log · admin 2FA ·
  encrypt stored WireGuard private keys

### System
- Backend status (version, uptime, DB, WebSocket clients) · MySQL backup (download + nightly; currently none) ·
  announcements banner (dashboard + AJBrowser)

### Priority (single-user setup)
1. Phases 1–6 · 2. App tokens (revoke a lost device) · 3. Health + data usage (AWS/GCP bandwidth cost) ·
4. Backups, host-key pinning · 5. Only if the app is opened to others: users/plans/suspend, per-client switch,
minimum version, audit log, 2FA

---

## 11. AJBrowser side plan  (built 2026-12-04 as AJBrowser Phase 7.6, awaiting manual checks)

Repo: `C:\Users\MD ABUBAKAR\source\repos\AJBrowser` on this PC (C#, WPF, `net10.0-windows`, `Microsoft.Web.WebView2` 1.0.4370.26).
Details, checklist and manual checks: AJBrowser `IMPLEMENTATION_PLAN.md` → Phase 7.6 and `PROGRESS.md` §6d. Steps 2–7 below
are built; the spike (step 1) was skipped in favour of the real implementation, so the manual checks double as the spike.
wireproxy moved to `windtf/wireproxy` (v1.1.3, ISC; Windows asset is `.tar.gz` with a SHA-256 digest). The private key
reaches wireproxy as `PrivateKey = $AJB_WG_PRIVATE_KEY` (env var), never in a file.
WebView2 environment is created once in `AJBrowser/Browser/BrowserEnvironment.cs` (`CreateAsync`, with
`AreBrowserExtensionsEnabled = true`) and shared by all tabs.

### How the proxy is applied

WebView2 has no runtime proxy API; proxy is set with Chromium switches at environment creation:

```csharp
AdditionalBrowserArguments =
    "--proxy-server=\"socks5://127.0.0.1:25344\" " +
    "--proxy-bypass-list=\"<-loopback>\" " +
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp " +  // WebRTC IP leak
    "--disable-quic"                                               // keep HTTP/3 off the direct path
```

### Constraints

1. **Changing VPN on/off or region needs a relaunch of the environment**: save tabs → close all WebViews → recreate
   environment → restore tabs. Per-tab proxy would need separate profiles (heavy; not planned).
2. Chromium **cannot authenticate to SOCKS5**; HTTP proxy auth may work via `BasicAuthenticationRequested`
   (unverified). Not needed with wireproxy (local, no auth).
3. **The app's own HTTP traffic is separate:** download manager, HLS downloader and Link Cloud use .NET `HttpClient`
   → set `HttpClientHandler.Proxy` / `SocketsHttpHandler.Proxy` to the same SOCKS5 when the VPN is on, or downloads
   leak the real IP.
4. DNS: fine with SOCKS5 (remote resolution).

### Steps

1. **Spike:** run wireproxy manually with a Browser-device config; launch WebView2 with `--proxy-server`; confirm IP,
   WebRTC leak test, environment recreate + tab restore.
2. Settings: VPN on/off, region, stored config (private key protected with DPAPI) in `settings.json`.
3. Manage wireproxy process (start/stop, health check, port selection, crash → kill switch behaviour).
4. Environment recreate on toggle; toolbar VPN button with status (off / connecting / Canada ●).
5. Route `HttpClient`s through the proxy.
6. Leak protection + "check my IP" page.
7. Phase 7 integration: "Sign in to VPN" (device token) → region list → auto-fetch Browser config (API contract in
   Phase 7 above).

### wireproxy notes

- Single Go binary, ISC license (add to `THIRD-PARTY-NOTICES.md`).
- Config: a WireGuard config plus a `[Socks5]` section with `BindAddress = 127.0.0.1:<port>`.
- Check the exact config syntax and current release on GitHub before implementing.

---

## 12. Open questions

1. ~~Is the Canada server registered?~~ **Answered:** yes, `canada-vpn`, active (see section 5). The second region
   `us-central1-b` also needs the Phase 3 upgrade (resync, MTU) and P14 fix.
2. Where exactly is the Compose project on `srv991231`? (run the `docker inspect` command above)
3. ~~Free plan rules / Elastic IP~~ **Answered:** single user, no plans needed. `15.156.81.55` is not an Elastic IP
   (fix planned in Phase 5, P12).
4. One account for VPN + Link Cloud, or separate?
5. ~~On resync, should peers present on the VPS but missing in DB be removed automatically or only reported?~~
   **Decided (Phase 2):** reported by default; removed with the **Remove orphans** button or `RESYNC_REMOVE_ORPHANS=true`.

---

## 13. Reference: commands

### Replacing a region server (VPS deleted, or moving to another provider)

1. New VPS: **Ubuntu** (or Debian; the setup uses apt), public IPv4. Firewall / security group: **UDP 51820** from anywhere,
   **TCP 22** from the backend server (and your IP). AWS: attach an **Elastic IP** before setup.
2. Admin → **Add / Setup Region**: host = new IP, user = the VPS admin user (AWS: `ubuntu` + .pem/.ppk), **same Region ID**
   (e.g. `canada-vpn`) and **same Base IP** (`10.80.2`) to keep every device. A different region id = a new region
   (old devices stay on the dead one; delete it).
3. Setup registers the new IP and key under the same id. Since 2026-12-04 it then bumps `keyVersion` (every config shows
   "download again"; AJBrowser fetches a new one by itself) and runs a **fresh resync** (devices are put on the new server).
   Older backends: click **Resync peers** after setup.
4. Users: dashboard → **Download** each device again → re-import in the WireGuard app. AJBrowser: nothing to do (if it still
   says "Waiting…", turn its VPN off and on).
5. Check: admin **Peers** (devices on server), dashboard (Active after connecting), and the agent's backend URL:
   `sudo grep BACKEND_URL /etc/vpnctl/agent.env` must be the live site (P15). Requires `BACKEND_URL` in `vpn-back/.env`.
6. Keep an admin SSH key for the new server somewhere safe (AWS never shows a key pair's private key again).

### Inspect WireGuard on a VPS

```bash
sudo wg show interfaces                 # interface name (wg0)
sudo wg show                            # peers, handshakes, transfer (private key hidden)
sudo ls -l /etc/wireguard/
sudo cat /etc/wireguard/wg0.conf        # contains PrivateKey — never share it
sudo systemctl status wg-quick@wg0
ip addr show wg0
sudo /usr/local/bin/vpnctl-wg.sh dump   # what the backend sees
```

### From the backend machine

```bash
ssh -i vpnctl_ed25519 vpnctl@<REGION-IP> 'sudo /usr/local/bin/vpnctl-wg.sh dump'
```

### Backend server (Docker)

```bash
docker ps -a
docker inspect vpn-vpn-back-1 --format '{{ index .Config.Labels "com.docker.compose.project.working_dir" }}'
cd <that folder> && git pull && docker compose build vpn-back && docker compose up -d
docker logs vpn-vpn-back-1 -f
```

### Emergency: re-add the PC peer after a VPS reboot (until Phase 2)

```bash
sudo /usr/local/bin/vpnctl-wg.sh add-peer <pc-public-key> 10.80.2.2/32
```

---

## 14. Reference: files

### VPN repo (`D:\react\vpn`)

| File | Purpose |
|---|---|
| `docker-compose.yml` | mysql + vpn-back services |
| `vpn-back/Dockerfile`, `vpn-back/docker-entrypoint.sh` | Image; key copy + `prisma db push` on start |
| `vpn-back/prisma/schema.prisma` | User, Region, VpnConfig |
| `vpn-back/src/index.js` | Express + Socket.IO, route mounting |
| `vpn-back/src/routes/config.js` | Config creation, `generateConfigFile`, my-configs, delete |
| `vpn-back/src/routes/setup.js` | `run-automation` (admin SSH setup), `register-region` |
| `vpn-back/src/routes/webhook.js` | handshake, check-expiry, expired |
| `vpn-back/src/routes/admin/regions.js` | Admin region CRUD, resync, status, upgrade |
| `vpn-back/src/routes/admin/peers.js` | Admin peers page: list (server ⋈ DB), expire, delete, remove orphan |
| `vpn-back/src/lib/ssh.js` | `execSsh`, `execSshStream` (`hostVerifier: () => true`) |
| `vpn-back/src/lib/wgKeys.js` | `wg genkey` / `wg pubkey` |
| `vpn-back/src/lib/ipAlloc.js` | Free IP from `dump` |
| `vpn-back/src/lib/ppkConverter.js` | PuTTY `.ppk` → OpenSSH |
| `vpn-back/src/scripts/remote-install.sh` | Full region install (used by run-automation); runs `upgrade.sh` |
| `vpn-back/src/scripts/upgrade.sh` | Control script, agent services, MTU on a region (Upgrade server; safe on live servers) |
| `vpn-back/src/lib/wgServer.js` | vpnctl commands over SSH: dump parsing, add/remove peer, status |
| `vpn-back/src/lib/resync.js` | Peer resync (DB → server) |
| `vpn-back/src/lib/deviceConfig.js` | Get/create a device config (dashboard + app), config file template |
| `vpn-back/src/lib/appTokens.js` | App tokens: create, check (middleware), revoke (+ configs) |
| `vpn-back/src/routes/app.js` | AJBrowser API (`/api/app`) |
| `vpn-back/src/routes/admin/appTokens.js` | Admin list / revoke of app sign-ins |
| `scripts/setup-vpn-region.sh`, `scripts/ec2-vpn-setup.sh`, `scripts/install-monitor.sh`, `scripts/wg-*.sh` | Older/manual setup + monitor/expiry scripts |
| `vpn-front/src/pages/admin/RegionsDashboard.jsx` | Admin regions UI |
| `vpn-front/src/pages/Dashboard.jsx` | User dashboard: devices per region, add device, download / QR / delete, live status |
| `vpn-front/src/hooks/useSocket.js` | Socket.IO client |
| `PROJECT_SUMMARY.md`, `PLAN.md`, `admin-setup-plan.md`, `MONETIZATION_PLAN.md`, `DOCKER_MIGRATION_STEPS.md`, `scripts/NEW_REGION_SETUP_GUIDE.md` | Earlier docs |

### AJBrowser repo (`C:\Users\MD ABUBAKAR\source\repos\AJBrowser`)

| File | Purpose |
|---|---|
| `AJBrowser/Browser/BrowserEnvironment.cs` | Creates the shared WebView2 environment (proxy switches go here) |
| `AJBrowser/Browser/ExtensionManager.cs` | Loads uBlock Origin Lite |
| `AJBrowser/Diagnostics/DiagnosticsWindow.xaml.cs` | Debug-only spike window (can test extensions / switches) |
| `AJBrowser.Core/LinkCloud/LinkCloudClient.cs` | Link Cloud HTTP client (must use the proxy when VPN is on) |
| `IMPLEMENTATION_PLAN.md`, `PROGRESS.md` | AJBrowser roadmap |

---

## 15. Reference: external links

- WireGuard: https://www.wireguard.com/ · quick start https://www.wireguard.com/quickstart/
- `wg-quick(8)`: https://git.zx2c4.com/wireguard-tools/about/src/man/wg-quick.8
- `wg(8)`: https://git.zx2c4.com/wireguard-tools/about/src/man/wg.8
- wireproxy (WireGuard → SOCKS5/HTTP, user space): https://github.com/windtf/wireproxy (was whyvl/wireproxy)
- WebView2 `CoreWebView2EnvironmentOptions.AdditionalBrowserArguments`:
  https://learn.microsoft.com/microsoft-edge/webview2/reference/winrt/microsoft_web_webview2_core/corewebview2environmentoptions
- WebView2 browser extensions support: https://learn.microsoft.com/microsoft-edge/webview2/how-to/browser-extensions
- Chromium proxy switches (`--proxy-server`, `--proxy-bypass-list`):
  https://chromium.googlesource.com/chromium/src/+/HEAD/net/docs/proxy.md
- Docker Compose restart policy: https://docs.docker.com/reference/compose-file/services/#restart
- Prisma `db push`: https://www.prisma.io/docs/orm/prisma-migrate/workflows/prototyping-your-schema
