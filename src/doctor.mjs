import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { monitorStatus } from "./monitor.mjs";
import {
  codexHome,
  detectActiveProfile,
  findCodexBin,
  listProfileNames,
  liveAuthPath,
  parseAuthMeta,
  profileAuthPath,
  profilesDir,
  sessionCount,
  storeDir,
} from "./store.mjs";

function result(status, message) {
  return { status, message };
}

function hookCommand(command) {
  if (typeof command !== "string") return null;
  const match = /^((?:[^\s]*\/)?codex-acct)\s+session-start$/.exec(
    command.trim(),
  );
  return match?.[1];
}

function hookConfigured(dir) {
  const json = path.join(dir, "hooks.json");
  if (fs.existsSync(json)) {
    const groups = JSON.parse(fs.readFileSync(json, "utf8")).hooks
      ?.SessionStart;
    for (const group of groups ?? []) {
      for (const hook of group.hooks ?? []) {
        const bin = hook.type === "command" && hookCommand(hook.command);
        if (bin) return bin;
      }
    }
  }
  const toml = path.join(dir, "config.toml");
  if (!fs.existsSync(toml)) return false;
  // Recognize the documented inline array-of-tables form without executing
  // shell commands or claiming that Codex has approved this hook.
  let inHook = false;
  for (const line of fs.readFileSync(toml, "utf8").split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      inHook = /^\s*\[\[hooks\.SessionStart\.hooks\]\]/.test(line);
    } else if (inHook) {
      const match = /^\s*command\s*=\s*["']([^"']+)["']/.exec(line);
      if (match && hookCommand(match[1])) return hookCommand(match[1]);
    }
  }
  return false;
}

export function hookHealth(args = []) {
  let cwd = process.cwd();
  for (let i = 0; i < args.length && args[i] !== "--"; i++) {
    if (["--cd", "-C"].includes(args[i])) cwd = args[++i] || cwd;
    else if (args[i].startsWith("--cd=")) cwd = args[i].slice(5);
    else if (args[i].startsWith("-C")) cwd = args[i].slice(2);
  }
  try {
    const dirs = [codexHome(), path.join(path.resolve(cwd), ".codex")];
    for (const dir of dirs) {
      const bin = hookConfigured(dir);
      if (!bin) continue;
      const candidates = path.isAbsolute(bin)
        ? [bin]
        : (process.env.PATH || "")
            .split(path.delimiter)
            .map((folder) => path.join(folder, bin));
      const runnable = candidates.some((file) => {
        try {
          fs.accessSync(file, fs.constants.X_OK);
          return fs.statSync(file).isFile();
        } catch {
          return false;
        }
      });
      if (!runnable)
        return result(
          "warn",
          "SessionStart configured but codex-acct is not executable on this PATH.",
        );
      return result(
        "ok",
        "SessionStart command configured. Check trust in /hooks. Execution unverified.",
      );
    }
    return result(
      "warn",
      "SessionStart command not found in user or working directory config. Check /hooks.",
    );
  } catch {
    return result(
      "warn",
      "Could not read the SessionStart configuration. Check /hooks.",
    );
  }
}

function backupPaths() {
  const files = [];
  for (const dir of [profilesDir(), path.join(storeDir(), "backups")]) {
    if (!fs.existsSync(dir)) continue;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory() && e.name.startsWith("_unsaved_")) {
        files.push(path.join(dir, e.name, "auth.json"));
      }
    }
  }
  return files;
}

function permissions() {
  const paths = [
    storeDir(),
    profilesDir(),
    liveAuthPath(),
    ...listProfileNames().map(profileAuthPath),
    ...backupPaths(),
  ];
  let unsafe = 0;
  for (const file of paths) {
    if (!fs.existsSync(file)) continue;
    const st = fs.lstatSync(file);
    if (
      st.isSymbolicLink() ||
      st.mode & 0o077 ||
      (process.getuid && st.uid !== process.getuid())
    )
      unsafe++;
  }
  return unsafe
    ? result(
        "warn",
        `${unsafe} paths need ownership or private permission checks.`,
      )
    : result("ok", "Existing login files and store roots are private.");
}

function history() {
  const dir = codexHome();
  if (!fs.existsSync(dir)) return result("warn", "Codex home not created yet.");
  for (const name of ["sessions", "archived_sessions"]) {
    const folder = path.join(dir, name);
    if (!fs.existsSync(folder)) continue;
    if (!fs.statSync(folder).isDirectory())
      return result("error", `${name} is not a directory.`);
    fs.accessSync(folder, fs.constants.R_OK | fs.constants.X_OK);
  }
  // Only inspect file signatures. Never open a database through SQLite,
  // which could create sidecar files or initiate recovery.
  const dbs = fs
    .readdirSync(dir)
    .filter((name) => /^state_\d+\.sqlite$/.test(name));
  for (const name of dbs) {
    const file = path.join(dir, name);
    if (!fs.statSync(file).isFile())
      return result("warn", "Unexpected state database path.");
    const fd = fs.openSync(file, "r");
    try {
      const header = Buffer.alloc(16);
      fs.readSync(fd, header);
      if (header.toString() !== "SQLite format 3\0") {
        return result("warn", "Unrecognized state database header.");
      }
    } finally {
      fs.closeSync(fd);
    }
  }
  return result(
    "ok",
    `Checked existing history directories and ${dbs.length} SQLite headers only.`,
  );
}

export function printDoctor(json) {
  const checks = [];
  function check(name, inspect) {
    try {
      checks.push({ name, ...inspect() });
    } catch {
      checks.push({
        name,
        status: "error",
        message:
          "Could not inspect local state. Check access and file formats.",
      });
    }
  }
  check("node", () =>
    result(
      Number(process.versions.node.split(".")[0]) >= 20 ? "ok" : "error",
      process.version,
    ),
  );
  check("codex", () => {
    const bin = findCodexBin();
    if (!bin) return result("error", "Codex CLI missing from PATH.");
    const help = spawnSync(bin, ["--help"], {
      encoding: "utf8",
      timeout: 3000,
    });
    if (help.status !== 0)
      return result("error", "Codex CLI help unavailable.");
    return help.stdout.includes("--no-daemon")
      ? result("ok", "Codex CLI supports --no-daemon.")
      : result("warn", "Check Codex CLI support for --no-daemon.");
  });
  check("profiles", () => {
    const names = listProfileNames();
    if (!names.length) return result("warn", "No saved profiles.");
    const incomplete = names.filter((name) => {
      const meta = parseAuthMeta(profileAuthPath(name));
      return (
        !meta.accessToken || !meta.accountId || !(meta.userId || meta.email)
      );
    });
    return incomplete.length
      ? result(
          "error",
          `${incomplete.length} profiles have incomplete login data.`,
        )
      : result("ok", `${names.length} saved profiles.`);
  });
  check("permissions", permissions);
  check("active", () => {
    if (!fs.existsSync(liveAuthPath()))
      return result("warn", "No live Codex login.");
    return detectActiveProfile()
      ? result("ok", "Live identity matches a saved profile.")
      : result("warn", "Live identity does not match a unique saved profile.");
  });
  check("hook", hookHealth);
  check("pty", () => {
    if (process.platform !== "linux") {
      return result(
        "warn",
        "Interactive monitoring uses polling outside Linux.",
      );
    }
    const script = spawnSync("script", ["--version"], {
      encoding: "utf8",
      timeout: 2000,
    });
    return script.stdout?.includes("util-linux")
      ? result("ok", "util-linux script available.")
      : result(
          "warn",
          "No util-linux script. Interactive monitoring requires polling.",
        );
  });
  check("history", history);
  check("backups", () => {
    const count = backupPaths().length;
    return result(
      count ? "warn" : "ok",
      `${count} unregistered backups excluded from selection.`,
    );
  });
  check("sessions", () => {
    const count = sessionCount();
    return result(
      count ? "warn" : "ok",
      `${count} wrapped sessions using this Codex home.`,
    );
  });
  check("monitor", () => {
    const leader = monitorStatus();
    if (!leader) return result("ok", "No shared monitor for the active login.");
    const age = leader.checkedAt
      ? `Last check ${Math.floor((Date.now() - leader.checkedAt) / 1000)}s ago.`
      : "Checking usage.";
    return {
      ...result(
        "ok",
        `Leader PID ${leader.pid}, polling every ${leader.intervalMs / 1000}s. ${age}`,
      ),
      ...leader,
    };
  });
  const ok = !checks.some((check) => check.status === "error");
  if (json) console.log(JSON.stringify({ ok, checks }, null, 2));
  else
    for (const { name, status, message } of checks) {
      console.log(`[${status.toUpperCase()}] ${name}  ${message}`);
    }
  return ok ? 0 : 1;
}
