import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { onStopSignal } from "./signals.mjs";

export function codexHome() {
  const raw = process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  return raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw;
}

export function liveAuthPath() {
  return path.join(codexHome(), "auth.json");
}

export function storeDir() {
  const raw =
    process.env.CODEX_ACCT_STORE || path.join(os.homedir(), ".codex-accounts");
  return raw.startsWith("~") ? path.join(os.homedir(), raw.slice(1)) : raw;
}

export function profilesDir() {
  return path.join(storeDir(), "profiles");
}

export function activeFile() {
  return path.join(storeDir(), "active");
}

export function stateFile() {
  return path.join(storeDir(), "state.json");
}

export function profileAuthPath(name) {
  return path.join(profilesDir(), name, "auth.json");
}

export function validateName(name, { allowBackup = false } = {}) {
  if (!name || !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new Error(
      "Account name must use letters, digits, '.', '_', or '-' (max 64 chars).",
    );
  }
  if (!allowBackup && name.startsWith("_unsaved_")) {
    throw new Error("The _unsaved_ prefix is reserved for backups.");
  }
  return name;
}

export function ensureStore() {
  const sdir = storeDir();
  const pdir = profilesDir();
  fs.mkdirSync(sdir, { recursive: true, mode: 0o700 });
  fs.chmodSync(sdir, 0o700);
  fs.mkdirSync(pdir, { recursive: true, mode: 0o700 });
  fs.chmodSync(pdir, 0o700);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

// The directory name publishes its owner atomically. A stale marker can be
// removed without accidentally removing a new owner's lock.
function registerOwner(root, kind, tag = "") {
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(root, `${kind}-${process.pid}-${tag}`));
  return () => fs.rmdirSync(dir);
}

function otherOwner(root, kind) {
  if (!fs.existsSync(root)) return null;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const [type, owner] = entry.name.split("-");
    if (!entry.isDirectory() || type !== kind || !/^\d+$/.test(owner)) continue;
    const pid = Number(owner);
    if (pid === process.pid) continue;
    if (isPidAlive(pid)) return pid;
    try {
      fs.rmdirSync(path.join(root, entry.name));
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
  }
  return null;
}

export function homeLocks() {
  return path.join(codexHome(), ".codex-acct-locks");
}

// Unlike otherOwner, diagnostics never remove stale markers. Keep the
// run-PID- prefix understood by wrappers already using this home.
export function liveSessions() {
  const root = homeLocks();
  if (!fs.existsSync(root)) return [];
  const sessions = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const match = /^run-(\d+)-(?:(poll|off|ready|parked)-)?/.exec(entry.name);
    if (!entry.isDirectory() || !match) continue;
    const pid = Number(match[1]);
    if (!isPidAlive(pid)) continue;
    const stat = fs.statSync(path.join(root, entry.name), {
      throwIfNoEntry: false,
    });
    if (!stat) continue; // Wrapper closed during inspection.
    const elapsedSec = Math.max(
      0,
      Math.floor((Date.now() - stat.mtimeMs) / 1000),
    );
    sessions.push({ pid, elapsedSec, mode: match[2] });
  }
  return sessions;
}

export function sessionCount() {
  return liveSessions().length;
}

export async function withStoreLock(fn) {
  ensureStore();
  // Different stores may use one live login, and vice versa.
  return withWriterLock([homeLocks(), path.join(storeDir(), "locks")], () => {
    recoverStash();
    return fn();
  });
}

function stashPath() {
  return path.join(homeLocks(), "stash-auth.json");
}

// addNewAccount holds the writer lock while its stash exists. A stash found
// under a new lock is from a process that was killed during the login.
function recoverStash() {
  const stash = stashPath();
  if (!fs.existsSync(stash)) return;
  if (!fs.existsSync(liveAuthPath())) {
    atomicCopySecret(stash, liveAuthPath());
    console.error("[codex-acct] Restored the login from an interrupted 'add'.");
  }
  fs.unlinkSync(stash);
}

export async function withWriterLock(roots, fn) {
  // Two terminals can register at the same time. Back off only on contention,
  // never retry a callback which might already have changed state.
  for (let attempt = 0; ; attempt++) {
    const releases = [];
    let pid;
    try {
      for (const dir of roots) {
        releases.push(registerOwner(dir, "writer"));
        pid = otherOwner(dir, "writer");
        if (pid) break;
      }
      if (!pid) return await fn();
    } finally {
      for (const release of releases.reverse()) release();
    }
    if (attempt >= 20) {
      throw new Error(
        `Another codex-acct process (pid ${pid}) holds the lock.`,
      );
    }
    await delay(10 + Math.random() * 30);
  }
}

let ownSession = null;
let modeQueue = Promise.resolve();

export async function withSession(fn, polling = false) {
  const mode = polling ? "poll" : "off";
  const dir = await withStoreLock(() => {
    const root = homeLocks();
    return fs.mkdtempSync(path.join(root, `run-${process.pid}-${mode}-`));
  });
  ownSession = { dir, mode };
  try {
    return await fn();
  } finally {
    await modeQueue;
    fs.rmdirSync(ownSession.dir);
    ownSession = null;
  }
}

// "ready" sessions can stop and resume their chat. "parked" sessions have no
// Codex child. The lock prevents a directory scan from missing a rename.
export function setSessionMode(mode) {
  const change = modeQueue.then(async () => {
    if (!ownSession || ownSession.mode === mode) return;
    await withStoreLock(() => {
      const dir = path.join(
        homeLocks(),
        `run-${process.pid}-${mode}-${randomUUID().slice(0, 8)}`,
      );
      fs.renameSync(ownSession.dir, dir);
      ownSession = { dir, mode };
    });
  });
  modeQueue = change.catch(() => {});
  return change;
}

// Called under the writer lock before touching the daemon or login.
function requireIdleHome(allowParked = false) {
  const pid = allowParked
    ? liveSessions().find((s) => s.pid !== process.pid && s.mode !== "parked")
        ?.pid
    : otherOwner(homeLocks(), "run");
  if (pid) {
    throw new Error(
      `Another codex-acct session (pid ${pid}) is using this Codex home. Run 'codex-acct sessions' to see active wrappers. Close them before changing accounts.`,
    );
  }
}

export function atomicWriteBytes(destPath, data, mode = 0o600) {
  const dir = path.dirname(destPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  );
  let fd;
  try {
    fd = fs.openSync(tmpPath, "wx", mode);
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.chmodSync(tmpPath, mode);
    fs.renameSync(tmpPath, destPath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore.
      }
    }
    try {
      fs.unlinkSync(tmpPath);
    } catch {
      // Ignore.
    }
    throw err;
  }
}

export function atomicCopySecret(srcPath, destPath) {
  const buf = fs.readFileSync(srcPath);
  atomicWriteBytes(destPath, buf, 0o600);
}

export function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function decodeJwtPayload(token) {
  if (typeof token !== "string") return {};
  const parts = token.split(".");
  if (parts.length < 2) return {};
  try {
    const raw = Buffer.from(parts[1], "base64url").toString("utf8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

export function parseAuthMeta(filePath) {
  const data = readJsonSafe(filePath);
  if (!data) {
    return {
      authMode: "unknown",
      accountId: "",
      userId: "",
      email: "",
      planClaim: "",
      accessToken: "",
      accessExp: null,
      lastRefresh: "",
      expired: false,
    };
  }
  const tokens =
    data.tokens && typeof data.tokens === "object" ? data.tokens : {};
  const accessToken =
    typeof tokens.access_token === "string" ? tokens.access_token : "";
  const idToken = typeof tokens.id_token === "string" ? tokens.id_token : "";
  let accountId =
    typeof tokens.account_id === "string" ? tokens.account_id : "";
  const authMode =
    typeof data.auth_mode === "string"
      ? data.auth_mode
      : data.OPENAI_API_KEY
        ? "api_key"
        : "unknown";
  const lastRefresh =
    typeof data.last_refresh === "string" ? data.last_refresh : "";

  const idClaims = decodeJwtPayload(idToken);
  const accessClaims = decodeJwtPayload(accessToken);
  const email = String(idClaims.email || accessClaims.email || "");

  const authNs =
    (idClaims["https://api.openai.com/auth"] &&
      typeof idClaims["https://api.openai.com/auth"] === "object" &&
      idClaims["https://api.openai.com/auth"]) ||
    (accessClaims["https://api.openai.com/auth"] &&
      typeof accessClaims["https://api.openai.com/auth"] === "object" &&
      accessClaims["https://api.openai.com/auth"]) ||
    {};

  if (!accountId && typeof authNs.chatgpt_account_id === "string") {
    accountId = authNs.chatgpt_account_id;
  }
  const userId = String(authNs.chatgpt_user_id || authNs.user_id || "");
  const planClaim =
    typeof authNs.chatgpt_plan_type === "string"
      ? authNs.chatgpt_plan_type
      : "";
  const accessExp =
    typeof accessClaims.exp === "number" ? Math.floor(accessClaims.exp) : null;
  const expired =
    accessExp !== null && accessExp <= Math.floor(Date.now() / 1000);

  return {
    authMode,
    accountId,
    userId,
    email,
    planClaim,
    accessToken,
    accessExp,
    lastRefresh,
    expired,
  };
}

export function listProfileNames() {
  const pdir = profilesDir();
  if (!fs.existsSync(pdir)) return [];
  return fs
    .readdirSync(pdir, { withFileTypes: true })
    .filter(
      (d) =>
        d.isDirectory() &&
        !d.name.startsWith("_unsaved_") &&
        fs.existsSync(path.join(pdir, d.name, "auth.json")),
    )
    .map((d) => d.name)
    .sort();
}

export function getRecordedActive() {
  const af = activeFile();
  if (!fs.existsSync(af)) return null;
  const name = fs.readFileSync(af, "utf8").trim();
  return name || null;
}

export function setRecordedActive(name) {
  atomicWriteBytes(activeFile(), Buffer.from(`${name}\n`, "utf8"), 0o600);
}

export function loadState() {
  const st = readJsonSafe(stateFile());
  if (!st || typeof st.cooldowns !== "object" || st.cooldowns === null) {
    return { cooldowns: {} };
  }
  return st;
}

export function saveState(state) {
  atomicWriteBytes(
    stateFile(),
    Buffer.from(JSON.stringify(state, null, 2), "utf8"),
    0o600,
  );
}

export function markCooldown(name, seconds = 1800) {
  const st = loadState();
  st.cooldowns[name] = Math.floor(Date.now() / 1000) + seconds;
  saveState(st);
}

export function clearCooldown(name) {
  const st = loadState();
  if (name in st.cooldowns) {
    delete st.cooldowns[name];
    saveState(st);
  }
}

export function getCooldownSec(name, state = null) {
  const st = state || loadState();
  const until = st.cooldowns?.[name];
  if (typeof until !== "number") return 0;
  const rem = Math.floor(until - Date.now() / 1000);
  return rem > 0 ? rem : 0;
}

export function sameAccountIdentity(a, b) {
  if (!a?.accountId || a.accountId !== b?.accountId) return false;
  if (a.email && b.email && a.email !== b.email) return false;
  // Match both the workspace and the member. Legacy records without member
  // IDs need a matching email within the same workspace.
  if (a.userId || b.userId) return Boolean(a.userId && a.userId === b.userId);
  return Boolean(a.email && a.email === b.email);
}

export function findProfileByMeta(meta) {
  const matches = listProfileNames().filter((name) =>
    sameAccountIdentity(meta, parseAuthMeta(profileAuthPath(name))),
  );
  if (matches.length === 1) return matches[0];
  const recorded = getRecordedActive();
  return matches.includes(recorded) ? recorded : null;
}

export function detectActiveProfile() {
  const live = liveAuthPath();
  const meta = parseAuthMeta(live);
  return meta.accessToken ? findProfileByMeta(meta) : null;
}

export function checkActiveProfile(expected) {
  if (activeForLaunch() !== expected) {
    throw new Error(
      "The active login changed. Stopped without switching accounts.",
    );
  }
}

export function activeForLaunch() {
  const name = detectActiveProfile();
  if (!name && fs.existsSync(liveAuthPath())) {
    throw new Error(
      "Unrecognized live login. Save it or explicitly select a saved profile first.",
    );
  }
  return name;
}

export function findCodexBin() {
  const res = spawnSync("which", ["codex"], { encoding: "utf8" });
  if (res.status === 0) {
    const bin = res.stdout.trim();
    if (bin) return bin;
  }
  return null;
}

export function daemonIsRunning() {
  if (process.env.CODEX_ACCT_SKIP_DAEMON === "1") return false;
  const res = spawnSync("pgrep", ["-f", "codex app-server.*--managed-daemon"], {
    stdio: "ignore",
  });
  return res.status === 0;
}

export function daemonCmd(action) {
  if (process.env.CODEX_ACCT_SKIP_DAEMON === "1") return true;
  const codexBin = findCodexBin();
  if (!codexBin) return false;
  const res = spawnSync(codexBin, ["app-server", "daemon", action], {
    stdio: "ignore",
  });
  return res.status === 0;
}

function syncLiveBack() {
  const live = liveAuthPath();
  const current = detectActiveProfile();
  if (current) {
    atomicCopySecret(live, profileAuthPath(current));
    return;
  }

  const root = path.join(storeDir(), "backups");
  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  const dir = fs.mkdtempSync(path.join(root, `_unsaved_${Date.now()}-`));
  atomicCopySecret(live, path.join(dir, "auth.json"));
}

function checkedLogin(file) {
  const meta = parseAuthMeta(file);
  if (!meta.accessToken || !meta.accountId || (!meta.userId && !meta.email)) {
    throw new Error(
      "Cannot identify this Codex login. Sign in again before saving or switching.",
    );
  }
  return meta;
}

export function saveCurrent(name) {
  validateName(name);
  const live = liveAuthPath();
  if (!fs.existsSync(live)) {
    throw new Error(
      `No active login found at ${live}. Run 'codex login' first.`,
    );
  }
  const meta = checkedLogin(live);
  const existing = profileAuthPath(name);
  if (
    fs.existsSync(existing) &&
    !sameAccountIdentity(meta, parseAuthMeta(existing))
  ) {
    throw new Error(
      `Profile '${name}' belongs to a different login. Pick another name.`,
    );
  }
  requireIdleHome();
  const pdir = path.join(profilesDir(), name);
  fs.mkdirSync(pdir, { recursive: true, mode: 0o700 });
  fs.chmodSync(pdir, 0o700);
  const dest = path.join(pdir, "auth.json");
  atomicCopySecret(live, dest);
  setRecordedActive(name);
  clearCooldown(name);
  return parseAuthMeta(dest);
}

export function switchTo(targetName, expected, { allowParked = false } = {}) {
  if (expected !== undefined) checkActiveProfile(expected);
  validateName(targetName);
  const targetPath = profileAuthPath(targetName);
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Profile '${targetName}' does not exist.`);
  }

  const targetMeta = checkedLogin(targetPath);
  const live = liveAuthPath();
  const active = parseAuthMeta(live);
  if (active.accessToken && sameAccountIdentity(active, targetMeta)) {
    if (detectActiveProfile() !== targetName) requireIdleHome(allowParked);
    // Codex may have rotated credentials. Never replace the live copy here.
    atomicCopySecret(live, targetPath);
    setRecordedActive(targetName);
    return active;
  }
  requireIdleHome(allowParked);
  const wasRunning = daemonIsRunning();
  if (wasRunning && !daemonCmd("stop")) {
    throw new Error("Could not stop the Codex daemon. Login unchanged.");
  }
  try {
    if (fs.existsSync(live)) syncLiveBack();
    atomicCopySecret(targetPath, live);
    setRecordedActive(targetName);
    clearCooldown(targetName);
  } finally {
    if (wasRunning) daemonCmd("start");
  }
  return targetMeta;
}

export async function addNewAccount(name, extraLoginArgs = []) {
  validateName(name);
  requireIdleHome();
  if (fs.existsSync(profileAuthPath(name))) {
    throw new Error(
      `Profile '${name}' already exists. Remove it first or pick another name.`,
    );
  }
  const codexBin = findCodexBin();
  if (!codexBin) {
    throw new Error("'codex' binary not found in PATH.");
  }

  const live = liveAuthPath();
  const stash = stashPath();
  const wasRunning = daemonIsRunning();

  if (wasRunning && !daemonCmd("stop")) {
    throw new Error("Could not stop the Codex daemon. Login unchanged.");
  }
  let child;
  let interrupted = false;
  const removeHandlers = onStopSignal((signal) => {
    interrupted = true;
    child?.kill(signal);
  });
  try {
    if (fs.existsSync(live)) {
      syncLiveBack();
      atomicCopySecret(live, stash);
      fs.unlinkSync(live);
    }

    child = spawn(codexBin, ["login", ...extraLoginArgs], {
      stdio: "inherit",
    });
    const [code] = await once(child, "close");
    if (code !== 0 || interrupted || !fs.existsSync(live)) {
      throw new Error("Login did not complete. Restored previous account.");
    }

    const meta = checkedLogin(live);
    const pdir = path.join(profilesDir(), name);
    fs.mkdirSync(pdir, { recursive: true, mode: 0o700 });
    fs.chmodSync(pdir, 0o700);
    const dest = path.join(pdir, "auth.json");
    atomicCopySecret(live, dest);
    setRecordedActive(name);
    clearCooldown(name);
    return meta;
  } catch (err) {
    if (fs.existsSync(stash)) atomicCopySecret(stash, live);
    throw err;
  } finally {
    // Keep the stash for the next run if the restore failed.
    if (fs.existsSync(live)) fs.rmSync(stash, { force: true });
    if (wasRunning) daemonCmd("start");
    removeHandlers();
  }
}

export function renameProfile(oldName, newName) {
  validateName(oldName);
  validateName(newName);
  // An open session keeps the old name in memory.
  requireIdleHome();
  const from = path.join(profilesDir(), oldName);
  const to = path.join(profilesDir(), newName);
  if (!fs.existsSync(path.join(from, "auth.json"))) {
    throw new Error(`Profile '${oldName}' does not exist.`);
  }
  if (fs.existsSync(to)) {
    throw new Error(`Profile '${newName}' already exists. Pick another name.`);
  }
  const state = loadState();
  fs.renameSync(from, to);
  try {
    if (oldName in state.cooldowns) {
      const { [oldName]: until, ...others } = state.cooldowns;
      saveState({ ...state, cooldowns: { ...others, [newName]: until } });
    }
    if (getRecordedActive() === oldName) setRecordedActive(newName);
  } catch (err) {
    fs.renameSync(to, from);
    saveState(state);
    throw err;
  }
}

export function removeProfile(name) {
  validateName(name, { allowBackup: true });
  requireIdleHome();
  let pdir = path.join(profilesDir(), name);
  if (name.startsWith("_unsaved_") && !fs.existsSync(pdir)) {
    pdir = path.join(storeDir(), "backups", name);
  }
  if (!fs.existsSync(pdir)) {
    throw new Error(`Profile '${name}' does not exist.`);
  }
  fs.rmSync(pdir, { recursive: true, force: true });
  clearCooldown(name);
  if (getRecordedActive() === name && fs.existsSync(activeFile())) {
    fs.unlinkSync(activeFile());
  }
}
