import fs from "node:fs";
import path from "node:path";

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
