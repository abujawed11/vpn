import { useEffect, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { useSocket } from "../hooks/useSocket";
import { Link } from "react-router-dom";
import QRCode from "qrcode";

const API = import.meta.env.VITE_API_URL || "http://localhost:5050";

const DEFAULT_DEVICE = "Default";
const DEVICE_NAME_RE = /^[A-Za-z0-9 _.-]{1,30}$/;

// Same as configFileName in vpn-back/src/routes/config.js. WireGuard for Windows uses the file name as the tunnel name
// (max 32 chars of [A-Za-z0-9_=+.-]); the Default device keeps the old name.
function configFileName(regionId, deviceName) {
  const base = deviceName === DEFAULT_DEVICE ? `myvpn-${regionId}` : `myvpn-${regionId}-${deviceName}`;
  return `${base.replace(/[^A-Za-z0-9_=+.-]/g, "-").slice(0, 32)}.conf`;
}

// A device counts as connected if it made a handshake recently (WireGuard renews every 2 min while traffic flows,
// and the configs use a 25 s keepalive).
const ONLINE_WINDOW_SECONDS = 180;
const DEVICE_SUGGESTIONS = ["PC", "Phone", "Laptop", "Tablet"];

function timeAgo(unixSeconds) {
  const s = Math.max(0, Math.floor(Date.now() / 1000 - unixSeconds));
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

function formatBytes(n) {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

// Group configs by region, keeping the order the API returns (region, then device)
function groupByRegion(configs) {
  const groups = [];
  const byId = new Map();
  for (const c of configs) {
    if (!byId.has(c.regionId)) {
      const g = { regionId: c.regionId, regionName: c.regionName, configs: [] };
      byId.set(c.regionId, g);
      groups.push(g);
    }
    byId.get(c.regionId).configs.push(c);
  }
  return groups;
}

export default function Dashboard() {
  const [regions, setRegions] = useState([]);
  const [regionId, setRegionId] = useState("");
  const [deviceName, setDeviceName] = useState("PC");
  const [loading, setLoading] = useState(false);
  const [myConfigs, setMyConfigs] = useState([]);
  const [userPlan, setUserPlan] = useState("free");
  const [maxRegions, setMaxRegions] = useState(2);
  const [usedRegions, setUsedRegions] = useState(0);
  const [error, setError] = useState("");
  const [wsConnected, setWsConnected] = useState(false);
  const [customDuration, setCustomDuration] = useState(null); // null = use plan default
  const [adBlockEnabled, setAdBlockEnabled] = useState(false); // admin only
  // Live device state from the servers: { regions: { [id]: { online } }, devices: { [configId]: { latestHandshake, ... } } }
  const [deviceStatus, setDeviceStatus] = useState({ regions: {}, devices: {} });
  const [addingIn, setAddingIn] = useState(null); // region id with the "+ Add device" field open
  const [addName, setAddName] = useState("");
  const [qr, setQr] = useState(null); // { title, dataUrl }
  const [appTokens, setAppTokens] = useState([]); // AJBrowser sign-ins

  const { user, token, logout } = useAuth();

  // WebSocket connection
  useSocket(token, {
    onConnect: () => {
      console.log("WebSocket connected");
      setWsConnected(true);
    },
    onDisconnect: () => {
      console.log("WebSocket disconnected");
      setWsConnected(false);
    },
    onTimerStarted: (data) => {
      console.log("Timer started:", data);
      // Refresh configs to get updated status
      fetchMyConfigs();
    },
    onTimerExpired: (data) => {
      console.log("Timer expired:", data);
      // Refresh configs to show expired status
      fetchMyConfigs();
    },
    onConfigOutdated: () => {
      // Server key / endpoint changed: refresh to show the "download again" banner
      fetchMyConfigs();
    },
  });

  useEffect(() => {
    // Fetch regions
    fetch(`${API}/api/regions`)
      .then((r) => r.json())
      .then((data) => {
        setRegions(data);
        if (data?.[0]?.id) setRegionId(data[0].id);
      })
      .catch(console.error);

    // Fetch user's configs
    fetchMyConfigs();

    // Poll every 5 seconds for timer updates (less frequent now with WebSocket)
    const interval = setInterval(fetchMyConfigs, 5000);

    fetchAppTokens();

    // Last seen / online come from the servers (cached there for ~20 s): poll less often
    fetchDeviceStatus();
    const statusInterval = setInterval(fetchDeviceStatus, 30000);
    return () => {
      clearInterval(interval);
      clearInterval(statusInterval);
    };
  }, [token]);

  async function fetchAppTokens() {
    try {
      const res = await fetch(`${API}/api/auth/app-tokens`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) setAppTokens(await res.json());
    } catch (err) {
      console.error("Failed to fetch app sign-ins:", err);
    }
  }

  async function revokeApp(t) {
    const name = t.label ? `${t.label} (${t.deviceName})` : t.deviceName;
    if (!confirm(`Sign out ${name}? Its VPN configs are removed too, so it disconnects right away.`)) return;
    setError("");
    try {
      const res = await fetch(`${API}/api/auth/app-tokens/${t.id}`, {
        method: "DELETE",
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to sign out the app");
      if (data.errors?.length) setError(`Signed out, but: ${data.errors.join("; ")}`);
    } catch (e) {
      setError(e.message);
    }
    fetchAppTokens();
    fetchMyConfigs();
    fetchDeviceStatus();
  }

  async function fetchDeviceStatus() {
    try {
      const res = await fetch(`${API}/api/config/my-devices-status`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (res.ok) setDeviceStatus(await res.json());
    } catch (err) {
      console.error("Failed to fetch device status:", err);
    }
  }

  async function fetchMyConfigs() {
    try {
      const res = await fetch(`${API}/api/config/my-configs`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      const data = await res.json();
      if (res.ok) {
        setMyConfigs(data.configs || []);
        setUserPlan(data.plan || "free");
        setMaxRegions(data.maxRegions || 2);
        setUsedRegions(data.usedRegions ?? 0);
      }
    } catch (err) {
      console.error("Failed to fetch configs:", err);
    }
  }

  // Gets (or creates) the config of one device in one region; returns its text.
  async function requestConfig(selectedRegionId, selectedDevice) {
    const payload = { regionId: selectedRegionId, deviceName: selectedDevice };

    // Add custom duration if admin has selected one
    if (user?.role === 'admin' && customDuration !== null) {
      payload.customDuration = customDuration;
    }

    // Add ad-blocker setting if admin has enabled it
    if (user?.role === 'admin' && adBlockEnabled) {
      payload.adBlockEnabled = true;
    }

    const res = await fetch(`${API}/api/config`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(payload),
    });

    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.error || "Failed to generate config");
    }
    return res.text();
  }

  function checkDeviceName(name) {
    if (DEVICE_NAME_RE.test(name)) return true;
    setError("Device name must be 1-30 characters: letters, numbers, spaces, '_', '-' or '.'");
    return false;
  }

  async function downloadConfig(selectedRegionId = regionId, selectedDevice = deviceName.trim()) {
    if (!selectedRegionId || !checkDeviceName(selectedDevice)) return false;
    setLoading(true);
    setError("");

    try {
      const text = await requestConfig(selectedRegionId, selectedDevice);
      const url = window.URL.createObjectURL(new Blob([text], { type: "text/plain" }));

      const a = document.createElement("a");
      a.href = url;
      a.download = configFileName(selectedRegionId, selectedDevice);
      document.body.appendChild(a);
      a.click();
      a.remove();

      window.URL.revokeObjectURL(url);

      // Refresh configs list
      fetchMyConfigs();
      fetchDeviceStatus();
      return true;
    } catch (e) {
      setError(e.message);
      return false;
    } finally {
      setLoading(false);
    }
  }

  // QR code for the WireGuard mobile app ("+" > "Scan from QR code")
  async function showQr(config) {
    setLoading(true);
    setError("");
    try {
      const text = await requestConfig(config.regionId, config.deviceName);
      const dataUrl = await QRCode.toDataURL(text, { errorCorrectionLevel: "M", margin: 2, width: 320 });
      setQr({ title: `${config.regionName} · ${config.deviceName}`, dataUrl });
      fetchMyConfigs();
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  async function addDevice(group) {
    const name = addName.trim();
    if (group.configs.some((c) => c.deviceName.toLowerCase() === name.toLowerCase())) {
      setError(`${group.regionName} already has a device called "${name}". Use Download on it, or pick another name.`);
      return;
    }
    if (await downloadConfig(group.regionId, name)) {
      setAddingIn(null);
      setAddName("");
    }
  }

  function openAddDevice(group) {
    const used = new Set(group.configs.map((c) => c.deviceName.toLowerCase()));
    setAddName(DEVICE_SUGGESTIONS.find((n) => !used.has(n.toLowerCase())) ?? "");
    setAddingIn(group.regionId);
    setError("");
  }

  async function deleteConfig(config) {
    const label = `${config.deviceName} (${config.regionName})`;
    if (!confirm(`Delete ${label}? Its config stops working right away. This cannot be undone.`)) {
      return;
    }

    setLoading(true);
    setError("");

    try {
      const send = (force) =>
        fetch(`${API}/api/config/${config.id}${force ? "?force=true" : ""}`, {
          method: "DELETE",
          headers: {
            Authorization: `Bearer ${token}`,
          },
        });

      let res = await send(false);

      // The server couldn't be reached to remove the peer: offer to delete it from the list anyway
      if (res.status === 502) {
        const err = await res.json();
        if (
          err.canForce &&
          confirm(`${err.error}\n\nDelete ${label} from the list anyway? The peer may keep working on the server until it is removed there.`)
        ) {
          res = await send(true);
        } else {
          throw new Error(err.error || "Failed to delete config");
        }
      }

      if (!res.ok) {
        const err = await res.json();
        throw new Error(err.error || "Failed to delete config");
      }

      // Refresh configs list
      fetchMyConfigs();
      fetchDeviceStatus();
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
  }

  // "Connected" / "last seen ..." for one device, from the live server state
  function connectionInfo(config) {
    const region = deviceStatus.regions[config.regionId];
    const dev = deviceStatus.devices[config.id];
    if (!region || !dev) return { text: "checking...", className: "text-gray-500" };
    if (!region.online) return { text: "server not reachable", className: "text-gray-500" };
    if (!dev.onServer) {
      return config.status === "expired"
        ? { text: "disconnected", className: "text-gray-500" }
        : { text: "not on the server yet; ask the admin to resync", className: "text-orange-400" };
    }
    if (!dev.latestHandshake) return { text: "never connected", className: "text-gray-400" };
    const age = Date.now() / 1000 - dev.latestHandshake;
    if (age < ONLINE_WINDOW_SECONDS) return { text: "connected", className: "text-green-400", online: true };
    return { text: `last seen ${timeAgo(dev.latestHandshake)}`, className: "text-gray-400" };
  }

  function getStatusBadge(status) {
    switch (status) {
      case "pending":
        return (
          <span className="px-2 py-1 text-xs rounded bg-yellow-500/20 text-yellow-400">
            Pending
          </span>
        );
      case "active":
        return (
          <span className="px-2 py-1 text-xs rounded bg-green-500/20 text-green-400">
            Active
          </span>
        );
      case "expired":
        return (
          <span className="px-2 py-1 text-xs rounded bg-red-500/20 text-red-400">
            Expired
          </span>
        );
      default:
        return null;
    }
  }

  return (
    <div className="min-h-screen bg-gray-900">
      {/* Header */}
      <header className="bg-gray-800 border-b border-gray-700">
        <div className="max-w-4xl mx-auto px-4 py-4 flex justify-between items-center">
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-bold text-white">VPN Dashboard</h1>
            {/* WebSocket Status Indicator */}
            <div className="flex items-center gap-1.5">
              <div
                className={`w-2 h-2 rounded-full ${
                  wsConnected ? "bg-green-500" : "bg-red-500"
                }`}
              />
              <span className="text-xs text-gray-400">
                {wsConnected ? "Live" : "Offline"}
              </span>
            </div>
          </div>
          <div className="flex items-center gap-4">
            {user?.role === 'admin' && (
              <Link
                to="/admin/regions"
                className="text-xs px-2 py-1 rounded bg-purple-600 hover:bg-purple-700 text-white transition font-medium"
              >
                Admin Panel
              </Link>
            )}
            <span className="text-gray-400">
              {user?.username}{" "}
              <span className="text-xs px-2 py-0.5 rounded bg-blue-500/20 text-blue-400 ml-1">
                {userPlan}
              </span>
            </span>
            <button
              onClick={logout}
              className="text-red-400 hover:text-red-300 transition"
            >
              Logout
            </button>
          </div>
        </div>
      </header>

      {/* Main Content */}
      <main className="max-w-4xl mx-auto px-4 py-8">
        {/* Error Message */}
        {error && (
          <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded mb-6">
            {error}
          </div>
        )}

        {/* Config Generator */}
        <div className="bg-gray-800 rounded-lg p-6 mb-8">
          <div className="flex justify-between items-center mb-4">
            <h2 className="text-lg font-semibold text-white">
              Add a Device
            </h2>
            {userPlan === "free" && (
              <span className="text-sm text-gray-400">
                {usedRegions}/{maxRegions} regions used
              </span>
            )}
          </div>

          <div className="space-y-4">
            <div className="flex gap-4 items-end">
              <div className="flex-1">
                <label className="block text-gray-300 mb-2">Select Region</label>
                <select
                  value={regionId}
                  onChange={(e) => setRegionId(e.target.value)}
                  className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                >
                  {regions.map((r) => (
                    <option key={r.id} value={r.id}>
                      {r.name}
                    </option>
                  ))}
                </select>
              </div>
              <div className="flex-1">
                <label className="block text-gray-300 mb-2">Device</label>
                <input
                  type="text"
                  value={deviceName}
                  onChange={(e) => setDeviceName(e.target.value)}
                  maxLength={30}
                  placeholder="PC, Phone, Browser..."
                  className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                />
              </div>
              {user?.role === 'admin' && (
                <div className="flex-1">
                  <label className="block text-gray-300 mb-2">Session Duration (Admin)</label>
                  <select
                    value={customDuration ?? ""}
                    onChange={(e) => setCustomDuration(e.target.value === "" ? null : parseInt(e.target.value))}
                    className="w-full px-4 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                  >
                    <option value="">Default (5 min free / 60 min paid)</option>
                    <option value="5">5 minutes</option>
                    <option value="10">10 minutes</option>
                    <option value="15">15 minutes</option>
                    <option value="30">30 minutes</option>
                    <option value="60">1 hour</option>
                    <option value="120">2 hours</option>
                    <option value="300">5 hours</option>
                    <option value="720">12 hours</option>
                    <option value="1440">24 hours</option>
                    <option value="0">Unlimited ♾️</option>
                  </select>
                </div>
              )}
              <button
                onClick={() => downloadConfig()}
                disabled={loading || !regionId}
                className="bg-blue-600 hover:bg-blue-700 disabled:bg-blue-600/50 text-white font-medium py-2 px-6 rounded transition"
              >
                {loading ? "Generating..." : "Get config"}
              </button>
            </div>
            {user?.role === 'admin' && customDuration !== null && (
              <p className="text-sm text-blue-400">
                ⏱️ Custom duration: {customDuration === 0 ? "Unlimited" : `${customDuration} minutes`}
              </p>
            )}
            {user?.role === 'admin' && (
              <div className="flex items-center gap-3 p-3 bg-purple-500/10 border border-purple-500/30 rounded">
                <input
                  type="checkbox"
                  id="adBlockToggle"
                  checked={adBlockEnabled}
                  onChange={(e) => setAdBlockEnabled(e.target.checked)}
                  className="w-4 h-4 rounded border-gray-600 bg-gray-700 text-purple-600 focus:ring-purple-500"
                />
                <label htmlFor="adBlockToggle" className="text-sm text-purple-300 cursor-pointer flex items-center gap-2">
                  <span>🛡️ Enable Ad-Blocker</span>
                  <span className="text-xs text-gray-400">(DNS-based blocking via AdGuard)</span>
                </label>
              </div>
            )}
          </div>

          <p className="text-gray-400 text-sm mt-4">
            Download the config file and import it into the WireGuard app.
            Use a different device name for each device: one config can't be
            used on two devices at the same time. Timer starts when you connect.
          </p>
        </div>

        {/* My devices, grouped by region */}
        <div className="bg-gray-800 rounded-lg p-6">
          <h2 className="text-lg font-semibold text-white mb-4">
            My Devices
          </h2>

          {myConfigs.length === 0 ? (
            <p className="text-gray-400">
              No devices yet. Add one above.
            </p>
          ) : (
            <div className="space-y-6">
              {groupByRegion(myConfigs).map((group) => {
                const regionState = deviceStatus.regions[group.regionId];
                return (
                  <div key={group.regionId}>
                    <div className="flex items-center justify-between mb-2">
                      <div className="flex items-center gap-2">
                        <span className="text-white font-medium">{group.regionName}</span>
                        <span
                          className={`w-2 h-2 rounded-full ${
                            !regionState ? "bg-gray-500" : regionState.online ? "bg-green-500" : "bg-red-500"
                          }`}
                        />
                        <span className="text-xs text-gray-400">
                          {!regionState ? "checking" : regionState.online ? "server online" : "server not reachable"}
                        </span>
                      </div>
                      {addingIn !== group.regionId && (
                        <button
                          onClick={() => openAddDevice(group)}
                          disabled={loading}
                          className="text-sm text-blue-400 hover:text-blue-300 disabled:opacity-50"
                        >
                          + Add device
                        </button>
                      )}
                    </div>

                    {addingIn === group.regionId && (
                      <form
                        onSubmit={(e) => {
                          e.preventDefault();
                          addDevice(group);
                        }}
                        className="mb-3 p-3 rounded-lg bg-gray-700/60 border border-gray-600 flex flex-wrap items-center gap-2"
                      >
                        <input
                          value={addName}
                          onChange={(e) => setAddName(e.target.value)}
                          maxLength={30}
                          placeholder="Device name"
                          autoFocus
                          className="px-3 py-1.5 bg-gray-800 border border-gray-600 rounded text-white text-sm focus:outline-none focus:border-blue-500"
                        />
                        {DEVICE_SUGGESTIONS.filter(
                          (n) => !group.configs.some((c) => c.deviceName.toLowerCase() === n.toLowerCase())
                        ).map((n) => (
                          <button
                            key={n}
                            type="button"
                            onClick={() => setAddName(n)}
                            className="px-2 py-1 text-xs rounded bg-gray-600 text-gray-200 hover:bg-gray-500"
                          >
                            {n}
                          </button>
                        ))}
                        <div className="flex gap-2 ml-auto">
                          <button
                            type="button"
                            onClick={() => setAddingIn(null)}
                            className="px-3 py-1.5 text-sm text-gray-300 hover:text-white"
                          >
                            Cancel
                          </button>
                          <button
                            type="submit"
                            disabled={loading || !addName.trim()}
                            className="px-3 py-1.5 text-sm rounded bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white"
                          >
                            {loading ? "Creating..." : "Add & download"}
                          </button>
                        </div>
                      </form>
                    )}

                    <div className="space-y-2">
                      {group.configs.map((config) => {
                        const conn = connectionInfo(config);
                        const dev = deviceStatus.devices[config.id];
                        const sessionMinutes =
                          config.firstHandshakeAt && config.expiresAt
                            ? Math.max(1, Math.round((new Date(config.expiresAt) - new Date(config.firstHandshakeAt)) / 60000))
                            : null;
                        return (
                          <div key={config.id} className="bg-gray-700 rounded-lg p-4">
                            <div className="flex justify-between items-start gap-4">
                              <div className="min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span className="text-white font-medium">
                                    {config.clientType === "ajbrowser" ? "🌐" : "💻"} {config.deviceName}
                                  </span>
                                  {getStatusBadge(config.status)}
                                  {config.adBlockEnabled && (
                                    <span className="px-2 py-1 text-xs rounded bg-purple-500/20 text-purple-400 flex items-center gap-1">
                                      🛡️ Ad-Block
                                    </span>
                                  )}
                                </div>
                                <div className="text-sm text-gray-400 mt-1 flex flex-wrap gap-x-3">
                                  <span className="font-mono">{config.ip}</span>
                                  <span className={conn.className}>
                                    {conn.online && "● "}
                                    {conn.text}
                                  </span>
                                  {dev?.onServer && (dev.rx > 0 || dev.tx > 0) && (
                                    <span title="Download / upload since the server's WireGuard last started">
                                      ↓ {formatBytes(dev.tx)} ↑ {formatBytes(dev.rx)}
                                    </span>
                                  )}
                                </div>
                              </div>
                              <div className="flex gap-3 shrink-0">
                                <button
                                  onClick={() => downloadConfig(config.regionId, config.deviceName)}
                                  disabled={loading}
                                  className="text-blue-400 hover:text-blue-300 text-sm transition disabled:opacity-50"
                                >
                                  {config.status === "expired" ? "Get new config" : "Download"}
                                </button>
                                <button
                                  onClick={() => showQr(config)}
                                  disabled={loading}
                                  className="text-blue-400 hover:text-blue-300 text-sm transition disabled:opacity-50"
                                  title="Scan with the WireGuard app on a phone"
                                >
                                  QR
                                </button>
                                <button
                                  onClick={() => deleteConfig(config)}
                                  disabled={loading}
                                  className="text-red-400 hover:text-red-300 text-sm transition disabled:opacity-50"
                                >
                                  Delete
                                </button>
                              </div>
                            </div>

                            {config.isOutdated && (
                              <div className="mt-3 px-3 py-2 rounded bg-orange-500/20 border border-orange-500/40 text-orange-300 text-sm">
                                ⚠️ The server's key or address changed. Download this config again and
                                re-import it, or this device won't connect.
                              </div>
                            )}

                            {/* Session */}
                            <div className="mt-3 pt-3 border-t border-gray-600">
                              {config.status === "pending" && (
                                <p className="text-yellow-400 text-sm">
                                  Connect VPN to start timer
                                </p>
                              )}
                              {config.status === "active" && (
                                config.isUnlimited ? (
                                  <div className="bg-green-500/20 rounded p-2 text-center">
                                    <span className="text-green-400 text-sm font-medium">
                                      ♾️ Unlimited Session - Never Expires
                                    </span>
                                  </div>
                                ) : (
                                  <div className="flex items-center gap-2">
                                    <div className="flex-1 bg-gray-600 rounded-full h-2 overflow-hidden">
                                      <div
                                        className="bg-green-500 h-full transition-all duration-500"
                                        style={{
                                          width: `${Math.min(100, (config.remainingMinutes / (sessionMinutes ?? config.remainingMinutes)) * 100)}%`,
                                        }}
                                      />
                                    </div>
                                    <span className="text-green-400 text-sm font-medium whitespace-nowrap">
                                      {config.remainingMinutes} of {sessionMinutes ?? "?"} min left
                                    </span>
                                  </div>
                                )
                              )}
                              {config.status === "expired" && (
                                <p className="text-red-400 text-sm">
                                  Session expired. Use "Get new config" to continue (new keys: import the new file).
                                </p>
                              )}
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Connected apps (AJBrowser sign-ins) */}
        {appTokens.length > 0 && (
          <div className="bg-gray-800 rounded-lg p-6 mt-8">
            <h2 className="text-lg font-semibold text-white mb-1">Connected Apps</h2>
            <p className="text-sm text-gray-400 mb-4">
              Apps signed in to your account. Signing one out also removes its VPN configs (use it for a lost device).
            </p>
            <div className="space-y-2">
              {appTokens.filter((t) => !t.revokedAt).map((t) => (
                <div key={t.id} className="bg-gray-700 rounded-lg p-3 flex justify-between items-center gap-4">
                  <div className="min-w-0">
                    <div className="text-white font-medium">
                      🌐 {t.clientType === "ajbrowser" ? "AJBrowser" : t.clientType}
                      {t.label && <span className="text-gray-300 font-normal"> · {t.label}</span>}
                    </div>
                    <div className="text-xs text-gray-400 flex flex-wrap gap-x-3">
                      <span>device "{t.deviceName}"</span>
                      {t.appVersion && <span>v{t.appVersion}</span>}
                      <span>signed in {new Date(t.createdAt).toLocaleDateString()}</span>
                      <span>
                        last used {t.lastUsedAt ? timeAgo(new Date(t.lastUsedAt).getTime() / 1000) : "never"}
                        {t.lastUsedIp ? ` from ${t.lastUsedIp}` : ""}
                      </span>
                    </div>
                  </div>
                  <button
                    onClick={() => revokeApp(t)}
                    className="text-red-400 hover:text-red-300 text-sm shrink-0"
                  >
                    Sign out
                  </button>
                </div>
              ))}
              {appTokens.every((t) => t.revokedAt) && (
                <p className="text-sm text-gray-400">No apps signed in.</p>
              )}
              {appTokens.some((t) => t.revokedAt) && (
                <p className="text-xs text-gray-500">
                  {appTokens.filter((t) => t.revokedAt).length} signed-out app(s) not shown.
                </p>
              )}
            </div>
          </div>
        )}

        {/* QR code for the WireGuard mobile app */}
        {qr && (
          <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50" onClick={() => setQr(null)}>
            <div className="bg-gray-800 rounded-lg max-w-sm w-full p-6 shadow-xl border border-gray-700 text-center" onClick={(e) => e.stopPropagation()}>
              <h3 className="text-lg font-bold text-white mb-1">{qr.title}</h3>
              <p className="text-sm text-gray-400 mb-4">
                WireGuard app → <b>+</b> → <b>Scan from QR code</b>
              </p>
              <img src={qr.dataUrl} alt="WireGuard config QR code" className="mx-auto rounded bg-white" width={320} height={320} />
              <p className="text-xs text-orange-300 mt-4">
                This code contains the device's private key: don't share it or screenshots of it.
              </p>
              <button onClick={() => setQr(null)} className="mt-4 px-4 py-2 text-gray-300 hover:text-white transition">
                Close
              </button>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
