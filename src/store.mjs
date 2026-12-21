import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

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

export function validateName(name) {
  if (!name || !/^[A-Za-z0-9_][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new Error(
      "Account name must use letters, digits, '.', '_', or '-' (max 64 chars).",
    );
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

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

export async function withStoreLock(fn) {
  ensureStore();
  const lockPath = path.join(storeDir(), ".lock");

  let acquired = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockPath, "wx", 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, ts: Date.now() }));
      fs.closeSync(fd);
      acquired = true;
      break;
    } catch (err) {
      if (!err || err.code !== "EEXIST") throw err;
      const existing = readJsonSafe(lockPath);
      if (existing && isPidAlive(existing.pid)) {
        throw new Error(
          `Another codex-acct process (pid ${existing.pid}) holds the lock.`,
        );
      }
      // Remove stale lock from a dead process.
      try {
        fs.unlinkSync(lockPath);
      } catch {
        // Ignore race.
      }
    }
  }
  if (!acquired) {
    throw new Error("Could not acquire codex-acct lock. Try again.");
  }

  try {
    return await fn();
  } finally {
    try {
      fs.unlinkSync(lockPath);
    } catch {
      // Ignore cleanup error.
    }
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
        d.isDirectory() && fs.existsSync(path.join(pdir, d.name, "auth.json")),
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
  if (!a || !b) return false;
  const aEmail = a.email || "";
  const bEmail = b.email || "";
  const aAccount = a.accountId || "";
  const bAccount = b.accountId || "";
  const aUser = a.userId || "";
  const bUser = b.userId || "";
  // Different emails are different logins, even in one shared workspace account.
  if (aEmail && bEmail && aEmail !== bEmail) return false;
  if (aAccount && bAccount && aAccount !== bAccount) return false;
  if (aUser && bUser && aUser !== bUser) return false;
  return Boolean(
    (aEmail && bEmail && aEmail === bEmail) ||
    (aAccount && bAccount && aAccount === bAccount) ||
    (aUser && bUser && aUser === bUser),
  );
}

export function findProfileByMeta(meta) {
  if (!meta) return null;
  for (const name of listProfileNames()) {
    if (sameAccountIdentity(meta, parseAuthMeta(profileAuthPath(name))))
      return name;
  }
  return null;
}

export function detectActiveProfile() {
  const live = liveAuthPath();
  const recorded = getRecordedActive();
  const names = listProfileNames();
  if (!fs.existsSync(live)) {
    return recorded && names.includes(recorded) ? recorded : null;
  }
  const liveMeta = parseAuthMeta(live);

  if (recorded && names.includes(recorded)) {
    if (
      sameAccountIdentity(liveMeta, parseAuthMeta(profileAuthPath(recorded)))
    ) {
      return recorded;
    }
  }

  for (const name of names) {
    const pm = parseAuthMeta(profileAuthPath(name));
    if (pm.email && liveMeta.email && pm.email === liveMeta.email) return name;
  }

  for (const name of names) {
    const pm = parseAuthMeta(profileAuthPath(name));
    if (sameAccountIdentity(liveMeta, pm)) return name;
  }

  return recorded && names.includes(recorded) ? recorded : null;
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

export function syncLiveBack(expectedActive) {
  const live = liveAuthPath();
  if (!fs.existsSync(live)) return null;
  const liveMeta = parseAuthMeta(live);

  const matchesProfile = (name) => {
    if (!name || !fs.existsSync(profileAuthPath(name))) return false;
    return sameAccountIdentity(liveMeta, parseAuthMeta(profileAuthPath(name)));
  };

  const preferred = expectedActive || detectActiveProfile();
  if (matchesProfile(preferred)) {
    atomicCopySecret(live, profileAuthPath(preferred));
    return preferred;
  }

  for (const name of listProfileNames()) {
    if (name.startsWith("_unsaved_")) continue;
    if (matchesProfile(name)) {
      atomicCopySecret(live, profileAuthPath(name));
      return name;
    }
  }

  // Keep untracked login so rotated OAuth tokens are never lost.
  const backupName = `_unsaved_${Math.floor(Date.now() / 1000)}`;
  const backupDir = path.join(profilesDir(), backupName);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  fs.chmodSync(backupDir, 0o700);
  atomicCopySecret(live, path.join(backupDir, "auth.json"));
  return backupName;
}

export function saveCurrent(name) {
  validateName(name);
  const live = liveAuthPath();
  if (!fs.existsSync(live)) {
    throw new Error(
      `No active login found at ${live}. Run 'codex login' first.`,
    );
  }
  const pdir = path.join(profilesDir(), name);
  fs.mkdirSync(pdir, { recursive: true, mode: 0o700 });
  fs.chmodSync(pdir, 0o700);
  const dest = path.join(pdir, "auth.json");
  atomicCopySecret(live, dest);
  setRecordedActive(name);
  clearCooldown(name);
  return parseAuthMeta(dest);
}

const MAX_SESSION_META_LINE_BYTES = 4 * 1024 * 1024;

function collectRolloutFiles(rootDir) {
  const out = [];
  if (!fs.existsSync(rootDir)) return out;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
        out.push(fullPath);
      }
    }
  }
  return out;
}

function readFirstLine(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(65536);
    while (total < MAX_SESSION_META_LINE_BYTES) {
      const n = fs.readSync(fd, buf, 0, buf.length, total);
      if (n <= 0) return null;
      const nlOffset = buf.indexOf(0x0a, 0);
      if (nlOffset >= 0 && nlOffset < n) {
        chunks.push(Buffer.from(buf.subarray(0, nlOffset)));
        total += nlOffset;
        const lineBuf = Buffer.concat(chunks, total);
        const trimCr =
          lineBuf.length > 0 && lineBuf[lineBuf.length - 1] === 0x0d ? 1 : 0;
        const byteLen = lineBuf.length - trimCr;
        if (byteLen <= 0) return null;
        return {
          text: lineBuf.subarray(0, byteLen).toString("utf8"),
          byteLen,
        };
      }
      chunks.push(Buffer.from(buf.subarray(0, n)));
      total += n;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

function syncRolloutSessionMeta(filePath, targetMeta) {
  const first = readFirstLine(filePath);
  if (!first) return;

  let obj;
  try {
    obj = JSON.parse(first.text);
  } catch {
    return;
  }
  if (
    !obj ||
    obj.type !== "session_meta" ||
    !obj.payload ||
    typeof obj.payload !== "object"
  ) {
    return;
  }

  const payload = obj.payload;
  const hasAccountScoped =
    "account_scoped" in payload && payload.account_scoped !== false;
  const acctDiffers = Boolean(
    targetMeta.accountId &&
    "creator_account_id" in payload &&
    payload.creator_account_id !== targetMeta.accountId,
  );
  const userDiffers = Boolean(
    targetMeta.userId &&
    "creator_user_id" in payload &&
    payload.creator_user_id !== targetMeta.userId,
  );
  if (!hasAccountScoped && !acctDiffers && !userDiffers) return;

  // Keep the first line at the exact same byte length so SQLite rollout offsets stay valid.
  const buildCandidate = (updateCreators) => {
    const nextPayload = { ...payload };
    delete nextPayload.account_scoped;
    if (updateCreators) {
      if (targetMeta.accountId && "creator_account_id" in nextPayload) {
        nextPayload.creator_account_id = targetMeta.accountId;
      }
      if (targetMeta.userId && "creator_user_id" in nextPayload) {
        nextPayload.creator_user_id = targetMeta.userId;
      }
    }
    return JSON.stringify({ ...obj, payload: nextPayload });
  };

  let chosen = buildCandidate(true);
  let diff = first.byteLen - Buffer.byteLength(chosen, "utf8");
  if (diff < 0 && hasAccountScoped) {
    chosen = buildCandidate(false);
    diff = first.byteLen - Buffer.byteLength(chosen, "utf8");
  }
  if (diff < 0) return;

  const outBuf = Buffer.from(chosen + " ".repeat(diff), "utf8");
  if (outBuf.length !== first.byteLen) return;

  let fd;
  try {
    fd = fs.openSync(filePath, "r+");
    fs.writeSync(fd, outBuf, 0, outBuf.length, 0);
  } catch {
    // Soft failure: skip locked or unwritable rollout files.
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error.
      }
    }
  }
}

export function syncThreadHistoryOwner(targetMeta) {
  if (process.env.CODEX_ACCT_NO_SYNC_THREADS === "1") return;
  if (!targetMeta || (!targetMeta.accountId && !targetMeta.userId)) return;

  const home = codexHome();
  if (!fs.existsSync(home)) return;

  const dbFiles = fs
    .readdirSync(home)
    .filter((f) => /^state_\d+\.sqlite$/.test(f))
    .map((f) => path.join(home, f));

  for (const dbPath of dbFiles) {
    let db;
    try {
      db = new DatabaseSync(dbPath);
      db.exec("PRAGMA busy_timeout = 1000;");
      const cols = new Set(
        db
          .prepare("PRAGMA table_info(threads)")
          .all()
          .map((row) => row.name),
      );
      const sets = [];
      const wheres = [];
      const setParams = [];
      const whereParams = [];
      if (cols.has("creator_account_id") && targetMeta.accountId) {
        sets.push("creator_account_id = ?");
        setParams.push(targetMeta.accountId);
        wheres.push("creator_account_id IS NOT ?");
        whereParams.push(targetMeta.accountId);
      }
      if (cols.has("creator_user_id") && targetMeta.userId) {
        sets.push("creator_user_id = ?");
        setParams.push(targetMeta.userId);
        wheres.push("creator_user_id IS NOT ?");
        whereParams.push(targetMeta.userId);
      }
      if (sets.length > 0) {
        db.prepare(
          `UPDATE threads SET ${sets.join(", ")} WHERE ${wheres.join(" OR ")}`,
        ).run(...setParams, ...whereParams);
      }
    } catch {
      // Soft failure: never block account switching if state DB schema differs.
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close error.
        }
      }
    }
  }

  for (const dirName of ["sessions", "archived_sessions"]) {
    for (const filePath of collectRolloutFiles(path.join(home, dirName))) {
      syncRolloutSessionMeta(filePath, targetMeta);
    }
  }
}

export function switchTo(targetName) {
  validateName(targetName);
  const targetPath = profileAuthPath(targetName);
  if (!fs.existsSync(targetPath)) {
    throw new Error(`Profile '${targetName}' does not exist.`);
  }

  const targetMeta = parseAuthMeta(targetPath);
  const wasRunning = daemonIsRunning();
  if (wasRunning) daemonCmd("stop");
  try {
    const current = detectActiveProfile();
    if (current !== targetName && fs.existsSync(liveAuthPath())) {
      syncLiveBack(current);
    }
    atomicCopySecret(targetPath, liveAuthPath());
    syncThreadHistoryOwner(targetMeta);
    setRecordedActive(targetName);
    clearCooldown(targetName);
  } finally {
    if (wasRunning) daemonCmd("start");
  }
  return targetMeta;
}

export function addNewAccount(name, extraLoginArgs = []) {
  validateName(name);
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
  const wasRunning = daemonIsRunning();
  let stashPath = null;

  if (wasRunning) daemonCmd("stop");
  try {
    if (fs.existsSync(live)) {
      const current = detectActiveProfile();
      syncLiveBack(current);
      stashPath = path.join(
        storeDir(),
        `.stash-auth-${process.pid}-${Date.now()}`,
      );
      atomicCopySecret(live, stashPath);
      fs.unlinkSync(live);
    }

    const res = spawnSync(codexBin, ["login", ...extraLoginArgs], {
      stdio: "inherit",
    });
    if (res.status !== 0 || !fs.existsSync(live)) {
      throw new Error("Login did not complete. Restored previous account.");
    }

    const pdir = path.join(profilesDir(), name);
    fs.mkdirSync(pdir, { recursive: true, mode: 0o700 });
    fs.chmodSync(pdir, 0o700);
    const dest = path.join(pdir, "auth.json");
    atomicCopySecret(live, dest);
    const meta = parseAuthMeta(dest);
    syncThreadHistoryOwner(meta);
    setRecordedActive(name);
    clearCooldown(name);
    return meta;
  } catch (err) {
    if (stashPath && fs.existsSync(stashPath)) {
      atomicCopySecret(stashPath, live);
    }
    throw err;
  } finally {
    if (stashPath && fs.existsSync(stashPath)) {
      try {
        fs.unlinkSync(stashPath);
      } catch {
        // Ignore.
      }
    }
    if (wasRunning) daemonCmd("start");
  }
}

export function removeProfile(name) {
  validateName(name);
  const pdir = path.join(profilesDir(), name);
  if (!fs.existsSync(pdir)) {
    throw new Error(`Profile '${name}' does not exist.`);
  }
  fs.rmSync(pdir, { recursive: true, force: true });
  clearCooldown(name);
  if (getRecordedActive() === name && fs.existsSync(activeFile())) {
    fs.unlinkSync(activeFile());
  }
}
