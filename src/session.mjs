import fs from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { codexHome } from "./store.mjs";

const UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

// A trusted Codex SessionStart hook. Each attempt has its own private directory.
// Only create empty marker files. Never read or copy the conversation itself.
export function recordSessionStart() {
  const dir = process.env.CODEX_ACCT_SESSION_DIR;
  if (!dir) return;
  const event = JSON.parse(fs.readFileSync(0, "utf8"));
  if (event.hook_event_name !== "SessionStart") return;
  const id = event.session_id;
  const marker =
    typeof id === "string" && UUID.test(id) ? id.toLowerCase() : "invalid";
  try {
    fs.writeFileSync(path.join(dir, marker), "", { flag: "wx", mode: 0o600 });
  } catch (err) {
    // Repeated events for this thread and late events after cleanup are harmless.
    if (err.code !== "EEXIST" && err.code !== "ENOENT") throw err;
  }
}

export function explicitSessionId(args) {
  return args[0] === "resume" && UUID.test(args[1])
    ? args[1].toLowerCase()
    : null;
}

export function interactiveSessionId(dir, args) {
  const ids = new Set(fs.readdirSync(dir));
  // A user can explicitly resume a known thread without installing a hook.
  // Fork arguments identify the parent, never the newly created thread.
  const explicit = explicitSessionId(args);
  if (explicit) ids.add(explicit);
  const [id] = ids;
  return ids.size === 1 && UUID.test(id) ? id : null;
}

function isDescendant(pid, ancestor) {
  for (let depth = 0; pid > 1 && depth < 32; depth++) {
    if (pid === ancestor) return true;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      // The command name can contain spaces and brackets.
      pid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
    } catch {
      return false;
    }
  }
  return false;
}

// Codex holds a file lock for each thread that it has open.
function threadLocks() {
  const dir = path.join(codexHome(), "thread-writer-locks");
  const held = [];
  try {
    const owners = new Map();
    for (const line of fs.readFileSync("/proc/locks", "utf8").split("\n")) {
      const match =
        /^\d+: FLOCK\s+\S+\s+WRITE\s+(\d+)\s+[0-9a-f]+:[0-9a-f]+:(\d+) /.exec(
          line,
        );
      if (match) owners.set(Number(match[2]), Number(match[1]));
    }
    for (const name of fs.readdirSync(dir)) {
      const id = name.replace(/\.lock$/, "");
      if (!UUID.test(id)) continue;
      const st = fs.statSync(path.join(dir, name), { throwIfNoEntry: false });
      const pid = st && owners.get(st.ino);
      if (pid) held.push({ id, pid });
    }
  } catch {
    // Not Linux, or this Codex version has no thread locks.
  }
  return held;
}

function findRollout(id, deep) {
  const root = path.join(codexHome(), "sessions");
  const dirs = [];
  if (deep) {
    dirs.push(root, path.join(codexHome(), "archived_sessions"));
  } else {
    // A version 7 UUID starts with its creation time. Folders use local dates.
    const created = parseInt(id.replace("-", "").slice(0, 12), 16);
    for (const offset of [0, -1, 1]) {
      const day = new Date(created + offset * 86_400_000);
      if (Number.isNaN(day.getTime())) continue;
      const parts = day.toISOString().slice(0, 10).split("-");
      dirs.push(path.join(root, ...parts));
    }
  }
  // Node 20.0 ignores readdirSync's recursive option. Visit subdirectories
  // explicitly so the fallback search also finds older chats on that release.
  for (const dir of dirs) {
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (deep && entry.isDirectory()) dirs.push(path.join(dir, entry.name));
      if (entry.isFile() && entry.name.includes(id)) {
        return path.join(dir, entry.name);
      }
    }
  }
  return null;
}

// Read only the first line. It has thread metadata, not conversation text.
function isSubagent(file) {
  const fd = fs.openSync(file, "r");
  try {
    const chunks = [];
    for (let size = 0; size < 4_194_304;) {
      const buf = Buffer.alloc(65_536);
      const count = fs.readSync(fd, buf);
      const end = buf.subarray(0, count).indexOf(10);
      chunks.push(buf.subarray(0, end < 0 ? count : end));
      if (end >= 0 || !count) break;
      size += count;
    }
    const { payload } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    return Boolean(payload.parent_thread_id || payload.source?.subagent);
  } finally {
    fs.closeSync(fd);
  }
}

// Finds the chat that is open now in a child process, without a hook.
// Returns null when there is no lock data, { id } for one chat, { fresh } when
// no chat is saved yet, and {} when the result is not certain.
export function createThreadFinder() {
  const kinds = new Map();
  const searched = new Set();
  return (rootPid) => {
    const locks = threadLocks().filter(({ pid }) => isDescendant(pid, rootPid));
    if (!locks.length) return null;
    const chats = [];
    try {
      for (const { id } of locks) {
        if (!kinds.has(id)) {
          let file = findRollout(id, false);
          if (!file && !searched.has(id)) {
            file = findRollout(id, true);
            searched.add(id);
          }
          if (!file) continue; // Codex saves a thread at its first message.
          kinds.set(id, isSubagent(file) ? "subagent" : "chat");
        }
        if (kinds.get(id) === "chat") chats.push(id);
      }
    } catch {
      return {};
    }
    if (chats.length > 1) return {};
    return chats.length ? { id: chats[0].toLowerCase() } : { fresh: true };
  };
}

// Codex can stay alive for a short time after its PTY wrapper exits. A resume
// fails while the old process still holds the thread.
export async function waitForThreadRelease(id, timeoutMs = 4000) {
  const holder = () => threadLocks().find((lock) => lock.id === id)?.pid;
  const deadline = Date.now() + timeoutMs;
  while (holder()) {
    if (Date.now() > deadline) return false;
    await delay(100);
  }
  return true;
}

export function isLocalSession(args) {
  return !args.some((arg) =>
    /^(?:--cloud|--ephemeral|--remote(?:=.*)?)$/.test(arg),
  );
}

// Only inspect Codex's startup output. Later model/tool output can quote
// session headers, and a long task may have evicted the header from its tail.
export function execSessionId(header, json) {
  if (json) {
    const first = header.trimStart().split("\n", 1)[0];
    try {
      const event = JSON.parse(first);
      if (
        event.type === "thread.started" &&
        typeof event.thread_id === "string" &&
        UUID.test(event.thread_id)
      ) {
        return event.thread_id;
      }
    } catch {
      // No complete startup event.
    }
    return null;
  }

  const lines = header.split(/\r?\n/);
  const start = lines.findIndex((line) => /^OpenAI Codex\b/.test(line));
  if (start < 0 || lines[start + 1] !== "--------") return null;
  let id = null;
  for (const line of lines.slice(start + 2)) {
    if (line === "--------") return id;
    const match = /^session id:\s*(\S+)\s*$/i.exec(line);
    if (match) {
      if (id || !UUID.test(match[1])) return null;
      id = match[1];
    }
  }
  return null;
}

// Carry launch settings, never the previous prompt, images, thread selectors,
// or one-time actions such as creating a worktree. Keep option order intact.
const valueOptions = new Set([
  "-C",
  "--cd",
  "-m",
  "--model",
  "-p",
  "--profile",
  "-c",
  "--config",
  "-a",
  "--ask-for-approval",
  "-s",
  "--sandbox",
  "--add-dir",
  "--enable",
  "--disable",
  "--local-provider",
  "--color",
  "-o",
  "--output-last-message",
  "--output-schema",
  "--thread-source",
]);
const switches = new Set([
  "--json",
  "--strict-config",
  "--oss",
  "--search",
  "--no-alt-screen",
  "--no-daemon",
  "--skip-git-repo-check",
  "--ignore-user-config",
  "--ignore-rules",
  "--approve-for-me",
  "--subagents",
  "--no-subagents",
]);

export function recoveryOptions(args) {
  const result = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") break;
    const key = arg.split("=", 1)[0];
    if (arg === "-i" || arg === "--image") {
      i++;
    } else if (valueOptions.has(key)) {
      result.push(arg);
      if (key === arg) {
        if (++i >= args.length) throw new Error(`Missing value for ${key}.`);
        result.push(args[i]);
      }
    } else if (switches.has(arg) || /^-[Ccmpaso].+/.test(arg)) {
      result.push(arg);
    } else if (
      arg.startsWith("-") &&
      arg !== "-" &&
      !["--all", "--last", "--include-non-interactive"].includes(arg) &&
      !arg.startsWith("--image=") &&
      !/^-i.+/.test(arg)
    ) {
      throw new Error(
        "This launch has options that cannot be safely replayed. Resume manually.",
      );
    }
  }
  return result;
}
