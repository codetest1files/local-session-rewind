"use strict";
/**
 * Session Rewind — one-click conversation + file rewind.
 *
 * - Listens for `session:userMessagePersisted` (needs `session.observe`) and
 *   snapshots the workspace BEFORE each turn runs.
 * - Panel lists turns; confirming a rewind calls `session.truncateFrom`
 *   (needs `session.delete.all`) and optionally restores files from the
 *   snapshot taken before that turn.
 * - Snapshots live in the plugin's private data directory, capped in size,
 *   pruned to the newest MAX_SNAPSHOTS.
 * - No agent tools, no network, no shell. File writes are confined to the
 *   current workspace root; snapshot reads/writes use node:fs directly.
 */
const fsp = require("node:fs/promises");
const fs = require("node:fs");
const nodePath = require("node:path");

const SKIP_DIRS = new Set([
  ".git", "node_modules", "dist", "build", ".next", ".nuxt", "out", "target",
  "__pycache__", ".venv", "venv", "coverage", ".cache", ".turbo", ".svelte-kit",
]);
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TOTAL_BYTES = 300 * 1024 * 1024;
const MAX_SNAPSHOTS = 30;
const MAX_PREVIEW_CHARS = 160;

let pi = (typeof globalThis !== "undefined" && globalThis.pi) || null;
let running = false;
let dataDirPromise = null;
let settingsCache = null;
let snapshotQueue = Promise.resolve();

function getDataDir() {
  if (!dataDirPromise) dataDirPromise = pi.plugin.getDataPath();
  return dataDirPromise;
}

async function settingsPath() {
  return nodePath.join(await getDataDir(), "settings.json");
}

async function readSettings() {
  if (settingsCache) return settingsCache;
  try {
    const raw = await fsp.readFile(await settingsPath(), "utf8");
    settingsCache = JSON.parse(raw);
  } catch {
    settingsCache = {};
  }
  if (typeof settingsCache.autoSnapshot !== "boolean") settingsCache.autoSnapshot = true;
  return settingsCache;
}

async function writeSettings(patch) {
  const settings = await readSettings();
  Object.assign(settings, patch);
  settingsCache = settings;
  await fsp.mkdir(nodePath.dirname(await settingsPath()), { recursive: true });
  await fsp.writeFile(await settingsPath(), JSON.stringify(settings, null, 2), "utf8");
}

/* ---------------- snapshot engine ---------------- */

function safeJoin(root, rel) {
  if (typeof rel !== "string" || !rel) return null;
  const abs = nodePath.resolve(root, rel);
  const prefix = nodePath.resolve(root) + nodePath.sep;
  if (abs !== nodePath.resolve(root) && !abs.startsWith(prefix)) return null;
  return abs;
}

async function snapshotWorkspace(meta) {
  const workspace = await pi.workspace.get();
  const root = workspace && workspace.path;
  if (!root || !fs.existsSync(root)) throw new Error("NO_WORKSPACE");
  const dir = nodePath.join(await getDataDir(), "snapshots", meta.id);
  if (fs.existsSync(dir)) return { id: meta.id, skipped: "exists" };

  const files = [];
  let total = 0;
  async function walk(rel) {
    const abs = nodePath.join(root, rel);
    let entries;
    try { entries = await fsp.readdir(abs, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name) && !ent.name.startsWith(".")) await walk(nodePath.join(rel, ent.name));
        continue;
      }
      if (!ent.isFile() || ent.isSymbolicLink()) continue;
      let st;
      try { st = await fsp.stat(nodePath.join(abs, ent.name)); } catch { continue; }
      if (st.size > MAX_FILE_BYTES) continue;
      if (total + st.size > MAX_TOTAL_BYTES) continue;
      files.push({ rel: nodePath.join(rel, ent.name), bytes: st.size });
      total += st.size;
    }
  }
  await walk("");

  await fsp.mkdir(dir, { recursive: true });
  for (const file of files) {
    const src = nodePath.join(root, file.rel);
    const dst = nodePath.join(dir, file.rel);
    try {
      await fsp.mkdir(nodePath.dirname(dst), { recursive: true });
      await fsp.copyFile(src, dst);
    } catch { /* unreadable file: skip, stays out of manifest */ }
  }
  const kept = files.filter((file) => fs.existsSync(nodePath.join(dir, file.rel)));
  const manifest = {
    id: meta.id,
    kind: meta.kind || "auto",
    createdAt: Date.now(),
    workspacePath: root,
    sessionId: meta.sessionId || null,
    turnId: meta.turnId || null,
    messageId: meta.messageId || null,
    files: kept,
    totalBytes: kept.reduce((sum, file) => sum + file.bytes, 0),
  };
  await fsp.writeFile(nodePath.join(dir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  await pruneSnapshots();
  return { id: meta.id, fileCount: kept.length, totalBytes: manifest.totalBytes };
}

async function listSnapshots() {
  const base = nodePath.join(await getDataDir(), "snapshots");
  let names;
  try { names = await fsp.readdir(base); } catch { return []; }
  const out = [];
  for (const name of names) {
    try {
      const raw = await fsp.readFile(nodePath.join(base, name, "manifest.json"), "utf8");
      const manifest = JSON.parse(raw);
      out.push({
        id: manifest.id || name,
        createdAt: manifest.createdAt || 0,
        kind: manifest.kind || "auto",
        fileCount: Array.isArray(manifest.files) ? manifest.files.length : 0,
        totalBytes: manifest.totalBytes || 0,
        messageId: manifest.messageId || null,
      });
    } catch { /* corrupt snapshot dir: ignore */ }
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

async function pruneSnapshots() {
  const base = nodePath.join(await getDataDir(), "snapshots");
  let names;
  try { names = await fsp.readdir(base); } catch { return; }
  if (names.length <= MAX_SNAPSHOTS) return;
  const withTime = [];
  for (const name of names) {
    try {
      const st = await fsp.stat(nodePath.join(base, name));
      withTime.push({ name, mtime: st.mtimeMs });
    } catch { /* ignore */ }
  }
  withTime.sort((a, b) => b.mtime - a.mtime);
  for (const entry of withTime.slice(MAX_SNAPSHOTS)) {
    try { await fsp.rm(nodePath.join(base, entry.name), { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

async function deleteSnapshot(id) {
  if (!/^[\w.-]{1,128}$/.test(String(id || ""))) throw new Error("BAD_ID");
  const base = nodePath.join(await getDataDir(), "snapshots");
  const dir = safeJoin(base, String(id));
  if (!dir) throw new Error("BAD_ID");
  await fsp.rm(dir, { recursive: true, force: true });
}

/* ---------------- restore ---------------- */

async function restoreSnapshot(snapId, touchedPaths) {
  const base = nodePath.join(await getDataDir(), "snapshots");
  const dir = safeJoin(base, String(snapId || ""));
  if (!dir || !fs.existsSync(dir)) throw new Error("NO_SNAPSHOT");
  const manifest = JSON.parse(await fsp.readFile(nodePath.join(dir, "manifest.json"), "utf8"));
  const root = manifest.workspacePath;
  const current = await pi.workspace.get();
  if (!current || !current.path || nodePath.resolve(current.path) !== nodePath.resolve(root)) {
    throw new Error("WORKSPACE_CHANGED");
  }
  const restored = [];
  const failed = [];
  const seen = new Set();
  for (const file of manifest.files || []) {
    const dst = safeJoin(root, file.rel);
    if (!dst) { failed.push(file.rel); continue; }
    seen.add(nodePath.normalize(file.rel));
    try {
      await fsp.mkdir(nodePath.dirname(dst), { recursive: true });
      await fsp.copyFile(nodePath.join(dir, file.rel), dst);
      restored.push(file.rel);
    } catch { failed.push(file.rel); }
  }
  // Files the turn touched that did NOT exist at snapshot time were created by
  // the agent — remove them so the workspace matches the pre-turn state.
  const deleted = [];
  for (const rel of touchedPaths || []) {
    const normalized = nodePath.normalize(String(rel || ""));
    if (!normalized || seen.has(normalized)) continue;
    const abs = safeJoin(root, normalized);
    if (!abs) continue;
    try {
      if (fs.existsSync(abs)) { await fsp.unlink(abs); deleted.push(normalized); }
    } catch { /* ignore */ }
  }
  return { restored: restored.length, failed, deleted };
}

/* ---------------- turn extraction ---------------- */

function messageText(message) {
  const content = message && (message.content ?? message.text);
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === "string" ? part : part && (part.text || "")))
      .join(" ");
  }
  return "";
}

function collectPaths(message, into) {
  let json;
  try { json = JSON.stringify(message); } catch { return; }
  if (!json) return;
  const pattern = /"(?:file_?[Pp]ath|path)"\s*:\s*"((?:[^"\\]|\\.)+?)"/g;
  let match;
  while ((match = pattern.exec(json)) !== null) {
    let value = match[1];
    try { value = JSON.parse(`"${value}"`); } catch { /* keep raw */ }
    if (!value || value.length > 400) continue;
    if (/^[a-zA-Z]:[\\/]|^\/\/|^https?:/.test(value)) continue;
    if (value.split(/[\\/]/).includes("..")) continue;
    into.add(nodePath.normalize(value));
  }
}

async function buildState() {
  const session = await pi.session.getActive();
  const sessionId = session && (session.id ?? session.sessionId);
  if (!sessionId) return { session: null, turns: [], snapshots: [], settings: await readSettings() };
  let res;
  let loadError = null;
  // Host answers `{ items, nextCursor }` (see official pi.official-enhancements);
  // keep array/{messages} fallbacks so older/newer shapes still parse.
  try { res = await pi.session.listMessages({ sessionId, limit: 500 }); }
  catch (error) { loadError = (error && (error.message || String(error))) || ""; res = null; }
  const messages = Array.isArray(res) ? res
    : (res && Array.isArray(res.items) ? res.items
      : (res && Array.isArray(res.messages) ? res.messages : []));
  const turns = [];
  let current = null;
  for (const message of messages) {
    const role = (message && (message.role ?? (message.message && message.message.role))) || "";
    const id = (message && (message.id ?? message.sessionMessageId ?? message.messageId)) || null;
    if (role === "user") {
      current = {
        userMessageId: id,
        index: turns.length + 1,
        preview: messageText(message).slice(0, MAX_PREVIEW_CHARS),
        paths: new Set(),
      };
      turns.push(current);
    } else if (current) {
      collectPaths(message, current.paths);
    }
  }
  const snapshots = await listSnapshots();
  const byMessageId = new Map(snapshots.map((snap) => [snap.messageId, snap]));
  for (const turn of turns) {
    turn.snapshot = turn.userMessageId ? byMessageId.get(turn.userMessageId) || null : null;
  }
  return {
    session: { id: sessionId, title: (session && (session.title ?? session.name)) || "" },
    loadError,
    messageCount: messages.length,
    turns: turns.map((turn) => ({
      userMessageId: turn.userMessageId,
      index: turn.index,
      preview: turn.preview,
      snapshot: turn.snapshot,
      files: [...turn.paths],
    })),
    snapshots,
    settings: await readSettings(),
  };
}

/* ---------------- rewind ---------------- */

async function runRewind(payload) {
  const messageId = payload && payload.messageId;
  if (!messageId) throw new Error("BAD_PARAMS");
  const restoreFiles = Boolean(payload && payload.restoreFiles);
  const state = await buildState();
  if (!state.session) throw new Error("NO_SESSION");
  const turn = state.turns.find((candidate) => candidate.userMessageId === messageId);
  if (!turn) throw new Error("TURN_NOT_FOUND");

  let fileResult = null;
  if (restoreFiles) {
    if (!turn.snapshot) fileResult = { error: "NO_SNAPSHOT" };
    else {
      try { fileResult = await restoreSnapshot(turn.snapshot.id, turn.files); }
      catch (error) { fileResult = { error: String((error && error.message) || error) }; }
    }
  }
  let truncateResult = null;
  let truncateError = null;
  try {
    truncateResult = await pi.session.truncateFrom({ sessionId: state.session.id, fromMessageId: messageId });
  } catch (error) {
    truncateError = String((error && error.message) || error);
  }
  return { fileResult, truncateError, truncateResult };
}

/* ---------------- auto snapshot ---------------- */

function enqueueSnapshot(meta) {
  snapshotQueue = snapshotQueue.then(async () => {
    try { await snapshotWorkspace(meta); } catch { /* best effort */ }
  });
  return snapshotQueue;
}

async function onUserMessagePersisted(payload) {
  if (!running) return;
  const settings = await readSettings();
  if (!settings.autoSnapshot) return;
  const messageId = payload && payload.messageId;
  if (!messageId) return;
  await enqueueSnapshot({
    id: String(messageId),
    kind: "auto",
    sessionId: (payload && payload.sessionId) || null,
    turnId: (payload && payload.turnId) || null,
    messageId,
  });
}

function onTurnEnded() { /* reserved: could mark snapshots complete */ }

/* ---------------- panel channels ---------------- */

async function onPanelInvoke(channel, payload) {
  switch (channel) {
    case "rewind.state":
      return buildState();
    case "rewind.run":
      return runRewind(payload || {});
    case "rewind.snapshotNow": {
      const result = await snapshotWorkspace({
        id: `manual-${Date.now()}`,
        kind: "manual",
        sessionId: (payload && payload.sessionId) || null,
      });
      return { result };
    }
    case "rewind.deleteSnapshot":
      await deleteSnapshot(payload && payload.id);
      return { ok: true };
    case "rewind.settings": {
      if (payload && typeof payload.autoSnapshot === "boolean") await writeSettings({ autoSnapshot: payload.autoSnapshot });
      return { settings: await readSettings() };
    }
    default:
      throw new Error(`UNKNOWN_CHANNEL:${channel}`);
  }
}

/* ---------------- lifecycle ---------------- */

async function onLoad(pluginApi) {
  // The host child runtime calls onLoad() with no argument and injects the API
  // as a global `pi`; some entries receive it as a parameter. Support both.
  pi = pluginApi || pi || (typeof globalThis !== "undefined" ? globalThis.pi : null);
  if (!pi) throw new Error("NO_PLUGIN_API");
  running = true;
  try {
    if (typeof pi.commands?.register === "function") {
      await pi.commands.register({
        id: "sessionRewind.open",
        title: "Session Rewind: Open Panel",
        keywords: ["rewind", "rollback", "回退", "撤销", "快照"],
        category: "Session",
        run: async () => { await pi.ui.openPanel(); },
      });
    }
  } catch { /* command contribution optional: the panel opens from the plugin row */ }
  try { pi.events.on("session:userMessagePersisted", onUserMessagePersisted); } catch { /* optional */ }
  try { pi.events.on("session:turnEnded", onTurnEnded); } catch { /* optional */ }
}

async function onUnload() {
  running = false;
  try { pi.events.off("session:userMessagePersisted", onUserMessagePersisted); } catch { /* best effort */ }
  try { pi.events.off("session:turnEnded", onTurnEnded); } catch { /* best effort */ }
  try { await pi.commands?.unregister?.("sessionRewind.open"); } catch { /* best effort */ }
}

module.exports = { onLoad, onUnload, onPanelInvoke };