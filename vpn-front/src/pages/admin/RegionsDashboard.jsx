import { useState, useEffect, useRef } from "react";
import { useAuth } from "../../context/AuthContext";
import { useNavigate } from "react-router-dom";
import { useSocket } from "../../hooks/useSocket";

const API = import.meta.env.VITE_API_URL || "http://localhost:5050";

function formatBytes(n) {
  if (!n) return "0 B";
  const units = ["B", "KB", "MB", "GB", "TB"];
  const i = Math.min(units.length - 1, Math.floor(Math.log(n) / Math.log(1024)));
  return `${(n / 1024 ** i).toFixed(i === 0 ? 0 : 1)} ${units[i]}`;
}

function timeAgo(unixSeconds) {
  if (!unixSeconds) return "never";
  const s = Math.max(0, Math.floor(Date.now() / 1000 - unixSeconds));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

// Peer states from GET /api/admin/regions/:id/peers
const PEER_STATES = {
  ok: { label: "OK", className: "bg-green-500/20 text-green-400", hint: "On the server, active config" },
  expired: { label: "Expired", className: "bg-orange-500/20 text-orange-400", hint: "Time is up; the expiry service removes it within a minute" },
  inactive: { label: "Inactive", className: "bg-red-500/20 text-red-400", hint: "On the server, but its config is inactive" },
  orphan: { label: "Orphan", className: "bg-yellow-500/20 text-yellow-400", hint: "On the server, no config in the database" },
  missing: { label: "Missing", className: "bg-blue-500/20 text-blue-300", hint: "Active config, not on the server: use Resync peers" },
};

export default function RegionsDashboard() {
  const [regions, setRegions] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const { token, logout, user } = useAuth();
  const navigate = useNavigate();

  // Resync peers: { region, loading, report, error }
  const [resync, setResync] = useState(null);

  // Rotate server key: { region, confirm, phase: "form"|"running"|"done"|"failed", result, error }
  const [rotate, setRotate] = useState(null);

  // Peers window: { region, loading, data, error, busyKey }
  const [peersView, setPeersView] = useState(null);

  // Upgrade server: { region, username, password, sshKey, keyName, phase: "form"|"running"|"done"|"failed", logs, status, error }
  const [upgrade, setUpgrade] = useState(null);
  const upgradeLogsEndRef = useRef(null);

  // Setup logs state
  const [setupLogs, setSetupLogs] = useState([]);
  const [setupInProgress, setSetupInProgress] = useState(false);
  const logsEndRef = useRef(null);

  // Form state
  const [showModal, setShowModal] = useState(false);
  const [setupMode, setSetupMode] = useState("manual"); // manual or automated
  const [automationLoading, setAutomationLoading] = useState(false);
  const [editingRegion, setEditingRegion] = useState(null);
  const [formData, setFormData] = useState({
    id: "",
    name: "",
    host: "",
    endpoint: "",
    serverPublicKey: "",
    baseIp: "",
    dns: "1.1.1.1",
    isActive: true,
    sshUser: "ubuntu",
    sshPassword: "",
    sshKeyFile: null,
  });

  // Socket.io for real-time setup logs
  useSocket(token, {
    onConnect: () => {
      console.log("WebSocket connected (Admin)");
    },
    onDisconnect: () => {
      console.log("WebSocket disconnected (Admin)");
    },
    onSetupLog: (data) => {
      setSetupLogs(prev => [...prev, data]);
      // Auto-scroll to bottom
      setTimeout(() => logsEndRef.current?.scrollIntoView({ behavior: "smooth" }), 100);
    },
    onSetupComplete: (data) => {
      setSetupLogs(prev => [...prev, { type: "success", message: "✅ " + data.message }]);
      setSetupInProgress(false);
      setTimeout(() => {
        fetchRegions();
        setShowModal(false);
        setSetupLogs([]);
      }, 2000);
    },
    onSetupError: (data) => {
      setSetupLogs(prev => [...prev, { type: "error", message: "❌ " + data.message }]);
      setSetupInProgress(false);
    },
    onUpgradeLog: (data) => {
      setUpgrade(prev => prev && prev.region.id === data.regionId ? { ...prev, logs: [...prev.logs, data] } : prev);
      setTimeout(() => upgradeLogsEndRef.current?.scrollIntoView({ behavior: "smooth" }), 100);
    },
    onUpgradeComplete: (data) => {
      setUpgrade(prev => prev && prev.region.id === data.regionId
        ? { ...prev, phase: "done", status: data.status, logs: [...prev.logs, { type: "success", message: "✅ " + data.message }] }
        : prev);
    },
    onUpgradeError: (data) => {
      setUpgrade(prev => prev && prev.region.id === data.regionId
        ? { ...prev, phase: "failed", error: data.message, logs: [...prev.logs, { type: "error", message: "❌ Upgrade failed" }] }
        : prev);
    },
  });

  useEffect(() => {
    fetchRegions();
  }, [token]);

  async function fetchRegions() {
    try {
      setLoading(true);
      const res = await fetch(`${API}/api/admin/regions`, {
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });
      if (!res.ok) throw new Error("Failed to fetch regions");
      const data = await res.json();
      setRegions(data);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }

  async function handleDelete(id) {
    if (!confirm(`Delete region "${id.trim()}"? Its VPN configs are deleted too, and devices using it stop working. This cannot be undone.`)) return;

    try {
      const res = await fetch(`${API}/api/admin/regions/${encodeURIComponent(id)}`, {
        method: "DELETE",
        headers: {
          Authorization: `Bearer ${token}`,
        },
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || `Failed to delete region (HTTP ${res.status})`);
      fetchRegions();
    } catch (err) {
      alert(err.message);
    }
  }

  // Puts the region's WireGuard peers back in line with the database (re-adds peers lost by a reboot).
  // removeOrphans also removes peers on the server that no active config knows.
  async function runResync(region, removeOrphans = false) {
    setResync({ region, loading: true, report: null, error: "" });
    try {
      const res = await fetch(`${API}/api/admin/regions/${encodeURIComponent(region.id)}/resync`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ removeOrphans }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Resync failed");
      setResync({ region, loading: false, report: data, error: "" });
    } catch (err) {
      setResync({ region, loading: false, report: null, error: err.message });
    }
  }

  async function loadPeers(region) {
    setPeersView(prev => ({ region, data: prev?.region.id === region.id ? prev.data : null, loading: true, error: "", busyKey: null }));
    try {
      const res = await fetch(`${API}/api/admin/regions/${encodeURIComponent(region.id)}/peers`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Failed to load peers");
      setPeersView(prev => prev && prev.region.id === region.id ? { ...prev, loading: false, data } : prev);
    } catch (err) {
      setPeersView(prev => prev && prev.region.id === region.id ? { ...prev, loading: false, error: err.message } : prev);
    }
  }

  // kind: "expire" | "delete" | "remove"
  async function peerAction(kind, peer) {
    const { region } = peersView;
    const who = peer.config ? `${peer.config.username ?? "?"} / ${peer.config.deviceName}` : peer.publicKey.slice(0, 12) + "…";
    const questions = {
      expire: `Expire ${who} now? It is disconnected and its config marked inactive; the user has to get the config again.`,
      delete: `Delete ${who}? The peer is removed from the server and the config deleted.`,
      remove: `Remove peer ${who} from ${region.name}? It is disconnected.`,
    };
    if (!confirm(questions[kind])) return;

    const request = (force = false) => {
      const base = `${API}/api/admin/regions/${encodeURIComponent(region.id)}/peers`;
      if (kind === "expire") return fetch(`${base}/${peer.config.id}/expire`, { method: "POST", headers: { Authorization: `Bearer ${token}` } });
      if (kind === "delete") return fetch(`${base}/${peer.config.id}${force ? "?force=true" : ""}`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } });
      return fetch(`${base}/remove`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ publicKey: peer.publicKey }),
      });
    };

    setPeersView(prev => ({ ...prev, busyKey: peer.publicKey, error: "" }));
    try {
      let res = await request();
      let data = await res.json().catch(() => ({}));
      if (!res.ok && data.canForce && confirm(`${data.error}\n\nDelete the config anyway? The peer may stay on the server until it is removed there.`)) {
        res = await request(true);
        data = await res.json().catch(() => ({}));
      }
      if (!res.ok) throw new Error(data.error || "Action failed");
    } catch (err) {
      setPeersView(prev => ({ ...prev, error: err.message }));
    }
    await loadPeers(region);
  }

  async function startRotate(e) {
    e.preventDefault();
    const { region, confirm: typed } = rotate;
    setRotate(prev => ({ ...prev, phase: "running", error: "" }));
    try {
      const res = await fetch(`${API}/api/admin/regions/${encodeURIComponent(region.id)}/rotate-key`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ confirm: typed }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Key rotation failed");
      setRotate(prev => ({ ...prev, phase: "done", result: data }));
    } catch (err) {
      setRotate(prev => ({ ...prev, phase: "failed", error: err.message }));
    }
    fetchRegions(); // the region's key changed (or may have): never keep editing a stale copy
  }

  function openUpgrade(region) {
    setUpgrade({ region, username: "ubuntu", password: "", sshKey: null, keyName: "", phase: "form", logs: [], status: null, error: "" });
  }

  function handleUpgradeKeyFile(e) {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (event) => setUpgrade(prev => ({ ...prev, sshKey: event.target.result, keyName: file.name }));
    reader.readAsText(file);
  }

  async function startUpgrade(e) {
    e.preventDefault();
    const { region, username, password, sshKey } = upgrade;
    setUpgrade(prev => ({ ...prev, phase: "running", logs: [], error: "", status: null }));
    try {
      const res = await fetch(`${API}/api/admin/regions/${encodeURIComponent(region.id)}/upgrade`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify({ username, password: password || undefined, sshKey: sshKey || undefined }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data.error || "Upgrade failed to start");
    } catch (err) {
      setUpgrade(prev => ({ ...prev, phase: "failed", error: err.message }));
    }
  }

  function removeOrphans() {
    const { region, report } = resync;
    if (!confirm(`Remove ${report.orphans.length} peer(s) from ${region.name} that no config in the database knows? They will be disconnected.`)) return;
    runResync(region, true);
  }

  async function handleSubmit(e) {
    e.preventDefault();
    setError("");

    if (setupMode === "automated" && !editingRegion) {
        return runAutomation();
    }

    try {
      const url = editingRegion 
        ? `${API}/api/admin/regions/${encodeURIComponent(editingRegion.id)}`
        : `${API}/api/admin/regions`;
      
      const method = editingRegion ? "PUT" : "POST";

      // Editing: send only the fields that changed, so a form opened before a key rotation can't put the old
      // server key back.
      let body = formData;
      if (editingRegion) {
        const fields = ["name", "host", "endpoint", "serverPublicKey", "baseIp", "dns", "isActive"];
        body = Object.fromEntries(fields.filter((f) => formData[f] !== editingRegion[f]).map((f) => [f, formData[f]]));
      }

      const res = await fetch(url, {
        method,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: JSON.stringify(body),
      });

      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || "Failed to save region");
      }
      if (data.configsOutdated) {
        alert(`Saved. Configs for this region are now marked outdated: users (${data.usersNotified}) must download them again.`);
      }

      setShowModal(false);
      resetForm();
      fetchRegions();
    } catch (err) {
      setError(err.message);
    }
  }

  async function handleKeyFileChange(e) {
    const file = e.target.files[0];
    if (!file) return;

    // Read file content
    const reader = new FileReader();
    reader.onload = (event) => {
      setFormData({ ...formData, sshKeyFile: event.target.result });
    };
    reader.readAsText(file);
  }

  async function runAutomation() {
    setAutomationLoading(true);
    setSetupInProgress(true);
    setSetupLogs([]);
    setError("");

    try {
        const payload = {
            host: formData.host,
            username: formData.sshUser,
            baseIp: formData.baseIp,
            regionId: formData.id
        };

        // Include password or SSH key
        if (formData.sshPassword) {
            payload.password = formData.sshPassword;
        } else if (formData.sshKeyFile) {
            payload.sshKey = formData.sshKeyFile;
        }

        const res = await fetch(`${API}/api/setup/run-automation`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token}`,
            },
            body: JSON.stringify(payload),
        });

        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Automation failed");

        // Setup started - logs will come via WebSocket
        setSetupLogs([{ type: "info", message: "📡 Setup started. Connecting to server..." }]);
    } catch (err) {
        setError(err.message);
        setSetupInProgress(false);
    } finally {
        setAutomationLoading(false);
    }
  }

  function openEditModal(region) {
    setEditingRegion(region);
    setSetupMode("manual");
    setFormData({
      id: region.id,
      name: region.name,
      host: region.host,
      endpoint: region.endpoint,
      serverPublicKey: region.serverPublicKey,
      baseIp: region.baseIp,
      dns: region.dns,
      isActive: region.isActive,
      sshUser: "root",
      sshPassword: "",
      sshKeyFile: null,
    });
    setShowModal(true);
  }

  function openAddModal() {
    setEditingRegion(null);
    setSetupMode("automated");
    resetForm();
    setShowModal(true);
  }

  function resetForm() {
    setFormData({
      id: "",
      name: "",
      host: "",
      endpoint: "",
      serverPublicKey: "",
      baseIp: "",
      dns: "1.1.1.1",
      isActive: true,
      sshUser: "root",
      sshPassword: "",
      sshKeyFile: null,
    });
  }

  return (
    <div className="min-h-screen bg-gray-900 text-white">
      {/* Header */}
      <header className="bg-gray-800 border-b border-gray-700">
        <div className="max-w-6xl mx-auto px-4 py-4 flex justify-between items-center">
          <div className="flex items-center gap-3">
            <h1 className="text-xl font-bold">VPN Admin Panel</h1>
            <span className="px-2 py-0.5 rounded bg-purple-500/20 text-purple-400 text-xs">
              Regions
            </span>
          </div>
          <div className="flex items-center gap-4">
             <button
              onClick={() => navigate('/')}
              className="text-gray-400 hover:text-white transition"
            >
              Back to User Dashboard
            </button>
            <span className="text-gray-400">
              {user?.username} (Admin)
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

      <main className="max-w-6xl mx-auto px-4 py-8">
        <div className="flex justify-between items-center mb-6">
          <h2 className="text-2xl font-semibold">Regions Management</h2>
          <button
            onClick={openAddModal}
            className="bg-blue-600 hover:bg-blue-700 text-white px-4 py-2 rounded transition flex items-center gap-2"
          >
            <span>+</span> Add / Setup Region
          </button>
        </div>

        {error && (
          <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded mb-6">
            {error}
          </div>
        )}

        {loading ? (
          <div className="text-center py-8 text-gray-400">Loading regions...</div>
        ) : regions.length === 0 ? (
          <div className="bg-gray-800 rounded-lg p-8 text-center text-gray-400">
            No regions found. Click "Add Region" to create one.
          </div>
        ) : (
          <div className="bg-gray-800 rounded-lg overflow-hidden border border-gray-700">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="bg-gray-700/50 border-b border-gray-700 text-gray-300 text-sm">
                  <th className="px-6 py-3 font-medium">ID</th>
                  <th className="px-6 py-3 font-medium">Name</th>
                  <th className="px-6 py-3 font-medium">Host IP</th>
                  <th className="px-6 py-3 font-medium">Base IP</th>
                  <th className="px-6 py-3 font-medium">Status</th>
                  <th className="px-6 py-3 font-medium text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-700">
                {regions.map((region) => (
                  <tr key={region.id} className="hover:bg-gray-700/30 transition">
                    <td className="px-6 py-4 font-mono text-sm text-gray-400">{region.id}</td>
                    <td className="px-6 py-4 font-medium">{region.name}</td>
                    <td className="px-6 py-4 text-gray-400">{region.host}</td>
                    <td className="px-6 py-4 text-gray-400">{region.baseIp}</td>
                    <td className="px-6 py-4">
                      {region.isActive ? (
                        <span className="px-2 py-1 text-xs rounded bg-green-500/20 text-green-400">
                          Active
                        </span>
                      ) : (
                        <span className="px-2 py-1 text-xs rounded bg-red-500/20 text-red-400">
                          Disabled
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4 text-right space-x-3">
                      <button
                        onClick={() => loadPeers(region)}
                        className="text-purple-400 hover:text-purple-300 text-sm"
                        title="Peers on the server, joined with the database"
                      >
                        Peers
                      </button>
                      <button
                        onClick={() => runResync(region)}
                        className="text-green-400 hover:text-green-300 text-sm"
                        title="Re-add peers missing on the server (e.g. after a reboot)"
                      >
                        Resync peers
                      </button>
                      <button
                        onClick={() => openUpgrade(region)}
                        className="text-yellow-400 hover:text-yellow-300 text-sm"
                        title="Install the latest control script and services, set MTU 1420 (peers stay connected)"
                      >
                        Upgrade server
                      </button>
                      <button
                        onClick={() => setRotate({ region, confirm: "", phase: "form", result: null, error: "" })}
                        className="text-red-400 hover:text-red-300 text-sm"
                        title="New WireGuard server key; every device in this region must download its config again"
                      >
                        Rotate key
                      </button>
                      <button
                        onClick={() => openEditModal(region)}
                        className="text-blue-400 hover:text-blue-300 text-sm"
                      >
                        Edit
                      </button>
                      <button
                        onClick={() => handleDelete(region.id)}
                        className="text-red-400 hover:text-red-300 text-sm"
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </main>

      {/* Peers */}
      {peersView && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-gray-800 rounded-lg max-w-6xl w-full p-6 shadow-xl border border-gray-700 max-h-[90vh] flex flex-col">
            <div className="flex justify-between items-center mb-4 gap-4 flex-wrap">
              <h3 className="text-xl font-bold">Peers: {peersView.region.name}</h3>
              <div className="flex gap-3 text-sm">
                <button
                  onClick={() => runResync(peersView.region)}
                  className="text-green-400 hover:text-green-300"
                >
                  Resync peers
                </button>
                <button
                  onClick={() => loadPeers(peersView.region)}
                  disabled={peersView.loading}
                  className="text-blue-400 hover:text-blue-300 disabled:opacity-50"
                >
                  {peersView.loading ? "Loading..." : "Refresh"}
                </button>
              </div>
            </div>

            {peersView.error && (
              <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded mb-3 text-sm">{peersView.error}</div>
            )}

            {peersView.data && (
              <>
                <div className="flex flex-wrap gap-3 mb-4 text-sm">
                  <div className="bg-gray-700/50 rounded px-3 py-2">
                    <span className="text-gray-400">On server </span>
                    <span className="font-semibold">{peersView.data.totals.onServer}</span>
                  </div>
                  <div className="bg-gray-700/50 rounded px-3 py-2" title="Since the WireGuard interface last started">
                    <span className="text-gray-400">Traffic </span>
                    <span className="font-semibold">
                      ↓ {formatBytes(peersView.data.totals.tx)} · ↑ {formatBytes(peersView.data.totals.rx)}
                    </span>
                  </div>
                  {Object.entries(peersView.data.totals.byState).map(([state, n]) => (
                    <div key={state} className={`rounded px-3 py-2 ${PEER_STATES[state]?.className ?? ""}`} title={PEER_STATES[state]?.hint}>
                      {PEER_STATES[state]?.label ?? state} {n}
                    </div>
                  ))}
                </div>

                <div className="overflow-auto flex-1">
                  {peersView.data.peers.length === 0 ? (
                    <div className="text-center text-gray-400 py-8">No peers on this server and no active configs.</div>
                  ) : (
                    <table className="w-full text-left text-sm border-collapse">
                      <thead className="sticky top-0 bg-gray-800">
                        <tr className="text-gray-400 border-b border-gray-700">
                          <th className="py-2 pr-3 font-medium">State</th>
                          <th className="py-2 pr-3 font-medium">User / device</th>
                          <th className="py-2 pr-3 font-medium">IP</th>
                          <th className="py-2 pr-3 font-medium">Last handshake</th>
                          <th className="py-2 pr-3 font-medium" title="User's download / upload since the interface started">↓ / ↑</th>
                          <th className="py-2 pr-3 font-medium">Endpoint</th>
                          <th className="py-2 pr-3 font-medium">Session</th>
                          <th className="py-2 font-medium text-right">Actions</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-gray-700/60">
                        {peersView.data.peers.map((p) => {
                          const st = PEER_STATES[p.state] ?? { label: p.state, className: "" };
                          const c = p.config;
                          const busy = peersView.busyKey === p.publicKey;
                          return (
                            <tr key={`${p.publicKey}-${p.state}`} className={busy ? "opacity-50" : ""}>
                              <td className="py-2 pr-3">
                                <span className={`px-2 py-0.5 text-xs rounded ${st.className}`} title={st.hint}>{st.label}</span>
                              </td>
                              <td className="py-2 pr-3">
                                {c ? (
                                  <>
                                    <div className="font-medium">{c.username ?? "?"}</div>
                                    <div className="text-xs text-gray-400">
                                      {c.deviceName}{c.clientType === "ajbrowser" ? " · AJBrowser" : ""}
                                    </div>
                                  </>
                                ) : (
                                  <span className="font-mono text-xs text-gray-400" title={p.publicKey}>{p.publicKey.slice(0, 12)}…</span>
                                )}
                              </td>
                              <td className="py-2 pr-3 font-mono text-xs">{c?.ip ?? p.allowedIps.join(", ")}</td>
                              <td className="py-2 pr-3 text-gray-300" title={p.latestHandshake ? new Date(p.latestHandshake * 1000).toLocaleString() : ""}>
                                {p.onServer ? timeAgo(p.latestHandshake) : "—"}
                              </td>
                              <td className="py-2 pr-3 text-gray-300 whitespace-nowrap">
                                {p.onServer ? `${formatBytes(p.tx)} / ${formatBytes(p.rx)}` : "—"}
                              </td>
                              <td className="py-2 pr-3 font-mono text-xs text-gray-400">{p.endpoint ?? "—"}</td>
                              <td className="py-2 pr-3 text-xs text-gray-400">
                                {!c || !c.isActive ? "—"
                                  : !c.firstHandshakeAt ? "not started"
                                  : !c.expiresAt ? "unlimited"
                                  : new Date(c.expiresAt) > new Date() ? `until ${new Date(c.expiresAt).toLocaleTimeString()}`
                                  : "expired"}
                              </td>
                              <td className="py-2 text-right whitespace-nowrap space-x-3">
                                {c && c.isActive && p.onServer && (
                                  <button disabled={busy} onClick={() => peerAction("expire", p)} className="text-orange-400 hover:text-orange-300 disabled:opacity-50">
                                    Expire now
                                  </button>
                                )}
                                {c && c.isActive && (
                                  <button disabled={busy} onClick={() => peerAction("delete", p)} className="text-red-400 hover:text-red-300 disabled:opacity-50">
                                    Delete
                                  </button>
                                )}
                                {(!c || !c.isActive) && p.onServer && (
                                  <button disabled={busy} onClick={() => peerAction("remove", p)} className="text-yellow-400 hover:text-yellow-300 disabled:opacity-50">
                                    Remove
                                  </button>
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  )}
                </div>
                <div className="text-xs text-gray-500 mt-2">
                  Checked {new Date(peersView.data.checkedAt).toLocaleTimeString()}. Traffic counters restart when WireGuard restarts.
                </div>
              </>
            )}

            {!peersView.data && peersView.loading && (
              <div className="flex items-center gap-3 text-gray-300 py-6">
                <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                Reading the server...
              </div>
            )}

            <div className="flex justify-end mt-4 pt-4 border-t border-gray-700">
              <button onClick={() => setPeersView(null)} className="px-4 py-2 text-gray-300 hover:text-white transition">
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Rotate server key */}
      {rotate && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-gray-800 rounded-lg max-w-xl w-full p-6 shadow-xl border border-red-700/60 max-h-[90vh] overflow-y-auto">
            <h3 className="text-xl font-bold mb-4">Rotate server key: {rotate.region.name}</h3>

            {(rotate.phase === "form" || rotate.phase === "running") && (
              <form onSubmit={startRotate} className="space-y-4 text-sm">
                <div className="bg-red-500/10 border border-red-500/40 rounded p-3 text-gray-200 space-y-2">
                  <p>The server gets a new WireGuard key. WireGuard is not restarted, but:</p>
                  <ul className="list-disc pl-5 space-y-1">
                    <li><b>Every device in this region disconnects</b> within ~2–3 minutes (at its next handshake).</li>
                    <li>Each device must <b>download its config again</b> and re-import it; the dashboard shows a banner.</li>
                    <li>Needs the upgraded control script (Upgrade server first).</li>
                  </ul>
                </div>
                <div>
                  <label className="block text-gray-400 mb-1">
                    Type <span className="font-mono text-white">{rotate.region.id}</span> to confirm
                  </label>
                  <input
                    className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2 font-mono"
                    value={rotate.confirm}
                    onChange={(e) => setRotate(prev => ({ ...prev, confirm: e.target.value }))}
                    disabled={rotate.phase === "running"}
                    autoFocus
                  />
                </div>
                <div className="flex gap-3 justify-end pt-4 border-t border-gray-700">
                  <button
                    type="button"
                    onClick={() => setRotate(null)}
                    disabled={rotate.phase === "running"}
                    className="px-4 py-2 text-gray-300 hover:text-white transition disabled:opacity-50"
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={rotate.confirm !== rotate.region.id || rotate.phase === "running"}
                    className="bg-red-600 hover:bg-red-700 text-white px-6 py-2 rounded transition disabled:opacity-40 flex items-center gap-2"
                  >
                    {rotate.phase === "running" && (
                      <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                    )}
                    Rotate key
                  </button>
                </div>
              </form>
            )}

            {rotate.phase === "done" && rotate.result && (
              <div className="space-y-3 text-sm">
                <div className="text-green-400">✅ Key rotated (config version {rotate.result.keyVersion}).</div>
                <div>
                  <div className="text-gray-400 text-xs">Old public key</div>
                  <div className="font-mono text-xs break-all text-gray-500 line-through">{rotate.result.oldPublicKey}</div>
                </div>
                <div>
                  <div className="text-gray-400 text-xs">New public key</div>
                  <div className="font-mono text-xs break-all">{rotate.result.newPublicKey}</div>
                </div>
                <div className="text-gray-300">
                  {rotate.result.usersNotified} user(s) with configs in this region were told to download again.
                  Download your own configs for this region again now.
                </div>
              </div>
            )}

            {rotate.phase === "failed" && (
              <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded text-sm break-words">{rotate.error}</div>
            )}

            {(rotate.phase === "done" || rotate.phase === "failed") && (
              <div className="flex justify-end mt-6 pt-4 border-t border-gray-700">
                <button onClick={() => setRotate(null)} className="px-4 py-2 text-gray-300 hover:text-white transition">
                  Close
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Upgrade server */}
      {upgrade && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-gray-800 rounded-lg max-w-2xl w-full p-6 shadow-xl border border-gray-700 max-h-[90vh] overflow-y-auto">
            <h3 className="text-xl font-bold mb-2">Upgrade server: {upgrade.region.name}</h3>
            <p className="text-sm text-gray-400 mb-4">
              Installs the latest control script, the monitor / expiry / resync services and sets MTU 1420.
              Peers stay connected; WireGuard is not restarted. Needs the server's admin login (not vpnctl).
            </p>

            {upgrade.phase === "form" && (
              <form onSubmit={startUpgrade} className="space-y-4">
                <div>
                  <label className="block text-sm text-gray-400 mb-1">SSH user</label>
                  <input
                    className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2"
                    value={upgrade.username}
                    onChange={(e) => setUpgrade(prev => ({ ...prev, username: e.target.value }))}
                    required
                  />
                </div>
                <div>
                  <label className="block text-sm text-gray-400 mb-1">SSH key (.pem / .ppk)</label>
                  <input type="file" accept=".pem,.ppk,.key,*" onChange={handleUpgradeKeyFile} className="text-sm text-gray-300" />
                  {upgrade.keyName && <div className="text-xs text-green-400 mt-1">Loaded {upgrade.keyName}</div>}
                </div>
                <div>
                  <label className="block text-sm text-gray-400 mb-1">or password</label>
                  <input
                    type="password"
                    className="w-full bg-gray-900 border border-gray-700 rounded px-3 py-2"
                    value={upgrade.password}
                    onChange={(e) => setUpgrade(prev => ({ ...prev, password: e.target.value }))}
                  />
                </div>
                <div className="flex gap-3 justify-end pt-4 border-t border-gray-700">
                  <button type="button" onClick={() => setUpgrade(null)} className="px-4 py-2 text-gray-300 hover:text-white transition">
                    Cancel
                  </button>
                  <button type="submit" className="bg-yellow-600 hover:bg-yellow-700 text-white px-6 py-2 rounded transition">
                    Start upgrade
                  </button>
                </div>
              </form>
            )}

            {upgrade.phase !== "form" && (
              <>
                <div className="bg-black/60 rounded p-3 font-mono text-xs h-72 overflow-y-auto">
                  {upgrade.logs.length === 0 && upgrade.phase === "running" && <div className="text-gray-500">Connecting...</div>}
                  {upgrade.logs.map((l, i) => (
                    <div
                      key={i}
                      className={l.type === "error" ? "text-red-400" : l.type === "success" ? "text-green-400" : l.type === "info" ? "text-blue-300" : "text-gray-300"}
                    >
                      {l.message}
                    </div>
                  ))}
                  <div ref={upgradeLogsEndRef} />
                </div>

                {upgrade.error && (
                  <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded mt-3 text-sm break-words max-h-32 overflow-y-auto">
                    {upgrade.error}
                  </div>
                )}

                {upgrade.status && (
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 mt-4 text-sm">
                    {[
                      ["Script", `v${upgrade.status.version ?? "?"}`],
                      ["MTU", `${upgrade.status.mtu ?? "?"} (conf ${upgrade.status.conf_mtu || "-"})`],
                      ["Peers", upgrade.status.peers ?? "?"],
                      ["Reboot needed", upgrade.status.reboot_required === "1" ? "yes" : "no"],
                    ].map(([label, value]) => (
                      <div key={label} className="bg-gray-700/50 rounded p-3">
                        <div className="text-gray-400 text-xs">{label}</div>
                        <div className="font-semibold">{value}</div>
                      </div>
                    ))}
                  </div>
                )}

                <div className="flex gap-3 justify-end mt-6 pt-4 border-t border-gray-700">
                  {upgrade.phase === "failed" && (
                    <button
                      onClick={() => setUpgrade(prev => ({ ...prev, phase: "form" }))}
                      className="px-4 py-2 text-yellow-400 hover:text-yellow-300 transition"
                    >
                      Back
                    </button>
                  )}
                  <button
                    onClick={() => setUpgrade(null)}
                    disabled={upgrade.phase === "running"}
                    className="px-4 py-2 text-gray-300 hover:text-white transition disabled:opacity-50"
                  >
                    Close
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {/* Resync result */}
      {resync && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-gray-800 rounded-lg max-w-2xl w-full p-6 shadow-xl border border-gray-700 max-h-[90vh] overflow-y-auto">
            <h3 className="text-xl font-bold mb-4">Resync peers: {resync.region.name}</h3>

            {resync.loading && (
              <div className="flex items-center gap-3 text-gray-300">
                <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                Comparing the server with the database...
              </div>
            )}

            {resync.error && (
              <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded">{resync.error}</div>
            )}

            {resync.report && (
              <div className="space-y-4 text-sm">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                  {[
                    ["On server", resync.report.serverPeers],
                    ["Active in DB", resync.report.activeConfigs],
                    ["Re-added", resync.report.added.length],
                    ["Orphans", resync.report.orphans.length],
                  ].map(([label, value]) => (
                    <div key={label} className="bg-gray-700/50 rounded p-3">
                      <div className="text-gray-400 text-xs">{label}</div>
                      <div className="text-xl font-semibold">{value}</div>
                    </div>
                  ))}
                </div>

                {resync.report.added.length === 0 && resync.report.orphans.length === 0 && resync.report.errors.length === 0 && (
                  <div className="text-green-400">✅ Server and database already match.</div>
                )}

                {resync.report.added.length > 0 && (
                  <div>
                    <div className="font-medium mb-1 text-green-400">Re-added</div>
                    <ul className="space-y-1 text-gray-300">
                      {resync.report.added.map((a) => (
                        <li key={a.publicKey} className="font-mono text-xs">
                          {a.ip} · {a.user ?? "?"} / {a.deviceName} · {a.why === "missing" ? "was missing" : "had the wrong IP"}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {resync.report.orphans.length > 0 && (
                  <div>
                    <div className="font-medium mb-1 text-yellow-400">
                      Orphans (on the server, not in the database){resync.report.removeOrphans ? "" : " - not removed"}
                    </div>
                    <ul className="space-y-1 text-gray-300">
                      {resync.report.orphans.map((o) => (
                        <li key={o.publicKey} className="font-mono text-xs break-all">
                          {o.allowedIps.join(", ") || "no IP"} · {o.publicKey.slice(0, 12)}… ·{" "}
                          {o.latestHandshake ? `last handshake ${new Date(o.latestHandshake * 1000).toLocaleString()}` : "never connected"}
                          {resync.report.removed.includes(o.publicKey) && <span className="text-red-400"> · removed</span>}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}

                {resync.report.skippedExpired > 0 && (
                  <div className="text-gray-400">
                    {resync.report.skippedExpired} expired config(s) skipped (the expiry service removes them).
                  </div>
                )}

                {resync.report.errors.length > 0 && (
                  <div className="bg-red-500/20 border border-red-500 text-red-400 px-4 py-2 rounded space-y-1">
                    {resync.report.errors.map((e, i) => <div key={i}>{e}</div>)}
                  </div>
                )}
              </div>
            )}

            <div className="flex gap-3 justify-end mt-6 pt-4 border-t border-gray-700">
              {resync.report && !resync.report.removeOrphans && resync.report.orphans.length > 0 && (
                <button
                  onClick={removeOrphans}
                  className="bg-red-600 hover:bg-red-700 text-white px-4 py-2 rounded transition"
                >
                  Remove orphans
                </button>
              )}
              <button
                onClick={() => {
                  setResync(null);
                  if (peersView) loadPeers(peersView.region);
                }}
                disabled={resync.loading}
                className="px-4 py-2 text-gray-300 hover:text-white transition disabled:opacity-50"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Modal */}
      {showModal && (
        <div className="fixed inset-0 bg-black/70 flex items-center justify-center p-4 z-50">
          <div className="bg-gray-800 rounded-lg max-w-2xl w-full p-6 shadow-xl border border-gray-700 max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center mb-6">
                <h3 className="text-xl font-bold">
                {editingRegion ? "Edit Region" : "Add New Region"}
                </h3>
                {!editingRegion && (
                    <div className="flex bg-gray-700 p-1 rounded-lg">
                        <button 
                            onClick={() => setSetupMode("automated")}
                            className={`px-3 py-1 rounded text-sm transition ${setupMode === 'automated' ? 'bg-blue-600 text-white' : 'text-gray-400'}`}
                        >
                            Automated Setup
                        </button>
                        <button 
                            onClick={() => setSetupMode("manual")}
                            className={`px-3 py-1 rounded text-sm transition ${setupMode === 'manual' ? 'bg-blue-600 text-white' : 'text-gray-400'}`}
                        >
                            Manual Add
                        </button>
                    </div>
                )}
            </div>
            
            <form onSubmit={handleSubmit} className="space-y-4">
              {setupMode === "automated" && !editingRegion ? (
                // Automated Setup Fields
                <div className="space-y-4">
                    <p className="text-sm text-gray-400 bg-blue-500/10 border border-blue-500/20 p-3 rounded">
                        This will SSH into your server, install WireGuard, setup monitoring, and register it in the DB.
                    </p>
                    <div className="grid grid-cols-2 gap-4">
                        <div>
                            <label className="block text-sm text-gray-400 mb-1">Host IP</label>
                            <input
                                type="text"
                                required
                                value={formData.host}
                                onChange={e => setFormData({...formData, host: e.target.value})}
                                placeholder="1.2.3.4"
                                className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                            />
                        </div>
                        <div>
                            <label className="block text-sm text-gray-400 mb-1">Region ID</label>
                            <input
                                type="text"
                                required
                                value={formData.id}
                                onChange={e => setFormData({...formData, id: e.target.value})}
                                placeholder="us-east-1"
                                className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                            />
                        </div>
                    </div>
                    <div className="grid grid-cols-2 gap-4">
                        <div>
                            <label className="block text-sm text-gray-400 mb-1">SSH Username</label>
                            <input
                                type="text"
                                required
                                value={formData.sshUser}
                                onChange={e => setFormData({...formData, sshUser: e.target.value})}
                                placeholder="root (default)"
                                className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                            />
                        </div>
                        <div>
                            <label className="block text-sm text-gray-400 mb-1">SSH Password (Optional)</label>
                            <input
                                type="password"
                                value={formData.sshPassword}
                                onChange={e => setFormData({...formData, sshPassword: e.target.value})}
                                placeholder="Leave blank to use SSH Key"
                                className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                            />
                        </div>
                    </div>
                    <div>
                        <label className="block text-sm text-gray-400 mb-1">SSH Key File (Optional)</label>
                        <input
                            type="file"
                            accept=".pem,.key,.ppk"
                            onChange={handleKeyFileChange}
                            className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500 file:mr-4 file:py-2 file:px-4 file:rounded file:border-0 file:text-sm file:font-semibold file:bg-blue-600 file:text-white hover:file:bg-blue-700"
                        />
                        <p className="text-xs text-gray-500 mt-1">
                            Upload .pem, .key, or .ppk file. PPK files will be auto-converted. Leave blank if using password or backend's default key.
                        </p>
                        {formData.sshKeyFile && (
                            <p className="text-xs text-green-400 mt-1">✓ Key file loaded</p>
                        )}
                    </div>
                    <div>
                        <label className="block text-sm text-gray-400 mb-1">Base IP Subnet</label>
                        <input
                            type="text"
                            required
                            value={formData.baseIp}
                            onChange={e => setFormData({...formData, baseIp: e.target.value})}
                            placeholder="10.80.0"
                            className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                        />
                    </div>
                </div>
              ) : (
                // Manual / Edit Fields
                <>
                <div className="grid grid-cols-2 gap-4">
                    <div>
                    <label className="block text-sm text-gray-400 mb-1">Region ID (Unique)</label>
                    <input
                        type="text"
                        required
                        disabled={!!editingRegion}
                        value={formData.id}
                        onChange={e => setFormData({...formData, id: e.target.value})}
                        placeholder="e.g., sg-singapore"
                        className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500 disabled:opacity-50"
                    />
                    </div>
                    <div>
                    <label className="block text-sm text-gray-400 mb-1">Display Name</label>
                    <input
                        type="text"
                        required
                        value={formData.name}
                        onChange={e => setFormData({...formData, name: e.target.value})}
                        placeholder="e.g., Singapore"
                        className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                    />
                    </div>
                </div>

                <div className="grid grid-cols-2 gap-4">
                    <div>
                    <label className="block text-sm text-gray-400 mb-1">Host IP (SSH)</label>
                    <input
                        type="text"
                        required
                        value={formData.host}
                        onChange={e => setFormData({...formData, host: e.target.value})}
                        placeholder="e.g., 13.229.x.x"
                        className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                    />
                    </div>
                    <div>
                    <label className="block text-sm text-gray-400 mb-1">WireGuard Endpoint</label>
                    <input
                        type="text"
                        required
                        value={formData.endpoint}
                        onChange={e => setFormData({...formData, endpoint: e.target.value})}
                        placeholder="e.g., 13.229.x.x:51820"
                        className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                    />
                    </div>
                </div>

                <div>
                    <label className="block text-sm text-gray-400 mb-1">Server Public Key</label>
                    <input
                    type="text"
                    required
                    value={formData.serverPublicKey}
                    onChange={e => setFormData({...formData, serverPublicKey: e.target.value})}
                    className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500 font-mono text-sm"
                    />
                </div>

                <div className="grid grid-cols-2 gap-4">
                    <div>
                    <label className="block text-sm text-gray-400 mb-1">Base IP (Private)</label>
                    <input
                        type="text"
                        required
                        value={formData.baseIp}
                        onChange={e => setFormData({...formData, baseIp: e.target.value})}
                        placeholder="e.g., 10.60.0"
                        className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                    />
                    </div>
                    <div>
                    <label className="block text-sm text-gray-400 mb-1">DNS Server</label>
                    <input
                        type="text"
                        required
                        value={formData.dns}
                        onChange={e => setFormData({...formData, dns: e.target.value})}
                        placeholder="1.1.1.1"
                        className="w-full px-3 py-2 bg-gray-700 border border-gray-600 rounded text-white focus:outline-none focus:border-blue-500"
                    />
                    </div>
                </div>

                <div className="flex items-center gap-2 mt-2">
                    <input
                    type="checkbox"
                    id="isActive"
                    checked={formData.isActive}
                    onChange={e => setFormData({...formData, isActive: e.target.checked})}
                    className="w-4 h-4 rounded border-gray-600 bg-gray-700 text-blue-600 focus:ring-blue-500"
                    />
                    <label htmlFor="isActive" className="text-gray-300">Region Active (Visible to users)</label>
                </div>
                </>
              )}

              {/* Live Logs Terminal */}
              {setupLogs.length > 0 && (
                <div className="mt-6 pt-4 border-t border-gray-700">
                  <div className="flex items-center justify-between mb-2">
                    <h4 className="text-sm font-medium text-gray-300">Setup Logs</h4>
                    {setupInProgress && (
                      <div className="flex items-center gap-2 text-xs text-blue-400">
                        <div className="w-2 h-2 bg-blue-400 rounded-full animate-pulse" />
                        Running...
                      </div>
                    )}
                  </div>
                  <div className="bg-gray-900 rounded border border-gray-700 p-4 font-mono text-xs max-h-96 overflow-y-auto">
                    {setupLogs.map((log, idx) => (
                      <div
                        key={idx}
                        className={`mb-1 ${
                          log.type === "error"
                            ? "text-red-400"
                            : log.type === "success"
                            ? "text-green-400"
                            : log.type === "info"
                            ? "text-blue-400"
                            : "text-gray-300"
                        }`}
                      >
                        {log.message}
                      </div>
                    ))}
                    <div ref={logsEndRef} />
                  </div>
                </div>
              )}

              <div className="flex gap-3 justify-end mt-6 pt-4 border-t border-gray-700">
                <button
                  type="button"
                  onClick={() => {
                    setShowModal(false);
                    setSetupLogs([]);
                  }}
                  disabled={automationLoading || setupInProgress}
                  className="px-4 py-2 text-gray-300 hover:text-white transition disabled:opacity-50"
                >
                  {setupInProgress ? "Close" : "Cancel"}
                </button>
                {!setupInProgress && (
                  <button
                    type="submit"
                    disabled={automationLoading}
                    className="bg-blue-600 hover:bg-blue-700 text-white px-6 py-2 rounded transition flex items-center gap-2 disabled:opacity-50"
                  >
                    {automationLoading ? (
                        <>
                          <div className="w-4 h-4 border-2 border-white/30 border-t-white rounded-full animate-spin" />
                          Starting...
                        </>
                    ) : (
                      editingRegion ? "Update Region" : (setupMode === 'automated' ? "Start Automation" : "Create Region")
                    )}
                  </button>
                )}
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
