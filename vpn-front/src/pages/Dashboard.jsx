import { useEffect, useState } from "react";
import { useAuth } from "../context/AuthContext";
import { useSocket } from "../hooks/useSocket";
import { Link } from "react-router-dom";

const API = import.meta.env.VITE_API_URL || "http://localhost:5050";

const DEFAULT_DEVICE = "Default";
const DEVICE_NAME_RE = /^[A-Za-z0-9 _.-]{1,30}$/;

// Same as configFileName in vpn-back/src/routes/config.js. WireGuard for Windows uses the file name as the tunnel name
// (max 32 chars of [A-Za-z0-9_=+.-]); the Default device keeps the old name.
function configFileName(regionId, deviceName) {
  const base = deviceName === DEFAULT_DEVICE ? `myvpn-${regionId}` : `myvpn-${regionId}-${deviceName}`;
  return `${base.replace(/[^A-Za-z0-9_=+.-]/g, "-").slice(0, 32)}.conf`;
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
    return () => clearInterval(interval);
  }, [token]);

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

  async function downloadConfig(selectedRegionId = regionId, selectedDevice = deviceName.trim()) {
    if (!selectedRegionId) return;
    if (!DEVICE_NAME_RE.test(selectedDevice)) {
      setError("Device name must be 1-30 characters: letters, numbers, spaces, '_', '-' or '.'");
      return;
    }
    setLoading(true);
    setError("");

    try {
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
        const err = await res.json();
        throw new Error(err.error || "Failed to generate config");
      }

      const blob = await res.blob();
      const url = window.URL.createObjectURL(blob);

      const a = document.createElement("a");
      a.href = url;
      a.download = configFileName(selectedRegionId, selectedDevice);
      document.body.appendChild(a);
      a.click();
      a.remove();

      window.URL.revokeObjectURL(url);

      // Refresh configs list
      fetchMyConfigs();
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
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
    } catch (e) {
      setError(e.message);
    } finally {
      setLoading(false);
    }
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
              Generate VPN Config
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
                {loading ? "Generating..." : "Download Config"}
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

        {/* My Configs */}
        <div className="bg-gray-800 rounded-lg p-6">
          <h2 className="text-lg font-semibold text-white mb-4">
            My Configs
          </h2>

          {myConfigs.length === 0 ? (
            <p className="text-gray-400">
              No configs yet. Generate one above.
            </p>
          ) : (
            <div className="space-y-3">
              {myConfigs.map((config) => (
                <div
                  key={config.id}
                  className="bg-gray-700 rounded-lg p-4"
                >
                  <div className="flex justify-between items-start">
                    <div>
                      <div className="flex items-center gap-2 flex-wrap">
                        <span className="text-white font-medium">
                          {config.regionName}
                        </span>
                        <span className="px-2 py-1 text-xs rounded bg-gray-600 text-gray-200">
                          {config.clientType === "ajbrowser" ? "🌐" : "💻"} {config.deviceName}
                        </span>
                        {getStatusBadge(config.status)}
                        {config.adBlockEnabled && (
                          <span className="px-2 py-1 text-xs rounded bg-purple-500/20 text-purple-400 flex items-center gap-1">
                            🛡️ Ad-Block
                          </span>
                        )}
                      </div>
                      <span className="text-gray-400 text-sm">
                        IP: {config.ip}
                      </span>
                    </div>
                    <div className="flex gap-3">
                      <button
                        onClick={() => downloadConfig(config.regionId, config.deviceName)}
                        disabled={loading}
                        className="text-blue-400 hover:text-blue-300 text-sm transition disabled:opacity-50"
                      >
                        Download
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

                  {/* Status Message */}
                  <div className="mt-3 pt-3 border-t border-gray-600">
                    {config.status === "pending" && (
                      <p className="text-yellow-400 text-sm">
                        Connect VPN to start timer
                      </p>
                    )}
                    {config.status === "active" && (
                      config.isUnlimited ? (
                        <div className="flex items-center gap-2">
                          <div className="flex-1 bg-green-500/20 rounded p-2 text-center">
                            <span className="text-green-400 text-sm font-medium">
                              ♾️ Unlimited Session - Never Expires
                            </span>
                          </div>
                        </div>
                      ) : (
                        <div className="flex items-center gap-2">
                          <div className="flex-1 bg-gray-600 rounded-full h-2 overflow-hidden">
                            <div
                              className="bg-green-500 h-full transition-all duration-500"
                              style={{
                                width: `${Math.min(100, (config.remainingMinutes / 5) * 100)}%`,
                              }}
                            />
                          </div>
                          <span className="text-green-400 text-sm font-medium">
                            {config.remainingMinutes} min left
                          </span>
                        </div>
                      )
                    )}
                    {config.status === "expired" && (
                      <p className="text-red-400 text-sm">
                        Session expired. Generate a new config to continue.
                      </p>
                    )}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </main>
    </div>
  );
}
