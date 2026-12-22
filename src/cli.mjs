import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { notifyAllLimited, runAutoSession, stripAnsi } from "./auto.mjs";
import {
  execSessionId,
  explicitSessionId,
  isLocalSession,
  recordSessionStart,
  recoveryOptions,
} from "./session.mjs";
import { printDoctor } from "./doctor.mjs";
import { sessionStatus } from "./monitor.mjs";
import {
  activeForLaunch,
  addNewAccount,
  checkActiveProfile,
  detectActiveProfile,
  findCodexBin,
  listProfileNames,
  markCooldown,
  removeProfile,
  renameProfile,
  saveCurrent,
  switchTo,
  withSession,
  withStoreLock,
} from "./store.mjs";
import { runTui } from "./tui.mjs";
import {
  collectSnapshots,
  fetchUsage,
  formatDuration,
  formatStatusCell,
  formatWindowCell,
  isUsageLimited,
  pad,
  pickBestAccount,
  scoreAccount,
  usageResetSeconds,
  windowResetStr,
} from "./usage.mjs";

const RATE_LIMIT_RE =
  /rate[\s_-]?limit|usage[\s_-]?limit|too many requests|\b429\b|quota exceeded|limit reached|credit.*exhaust|out of credits|credit limit|add credits|credits? depleted|request a limit increase/i;
const ENCRYPTED_CONTENT_RE = /invalid_encrypted_content/i;

// After --, the arguments are a prompt or belong to Codex.
function wantsHelp(args) {
  const end = args.indexOf("--");
  return (end < 0 ? args : args.slice(0, end)).some(
    (arg) => arg === "-h" || arg === "--help",
  );
}

function printHelp() {
  console.log(`codex-acct - Lightweight Codex CLI multi-account switcher and TUI

Usage:
  codex-acct                      Open interactive status & switcher TUI
  codex-acct tui [--offline]      Open TUI (skip live quota fetch with --offline)
  codex-acct status [--offline] [--json]
                                  Print account limits table (aliases: list, ls)
  codex-acct save <name>          Save current ~/.codex/auth.json as <name>
  codex-acct add <name> [args...] Stash current login, run 'codex login', save as <name>
  codex-acct use <name>           Switch active account (daemon-safe, alias: switch)
  codex-acct next [--resume [UUID] | --fork] [--offline]
                                  Switch to next healthiest account (optionally resume/fork)
  codex-acct auto [--resume [UUID]] [--no-prompt] [--poll <sec>] [--force] [-- codex args...]
                                  Monitor limits and recover the exact thread (alias: run).
                                  Systems other than Linux need the SessionStart hook.
  --resume [UUID]                 Resume a specific chat or the latest in this directory.
  codex-acct auto -- resume       Choose a chat from the Codex history picker.
  codex-acct session-start        Record the current UUID for auto (Codex hook only)
  codex-acct doctor [--json]      Check local setup and account state without switching
  codex-acct sessions [--json]    List active wrappers and monitor roles for this home
  codex-acct exec [args...]       Run 'codex exec' with auto rate-limit failover
  codex-acct rename <old> <new>   Rename a saved profile (alias: mv)
  codex-acct rm <name>            Delete a saved profile`);
}

export function printStatusTable(snaps, asJson = false) {
  if (asJson) {
    const out = snaps.map((s) => ({
      name: s.name,
      active: s.active,
      email: s.meta.email,
      accountId: s.meta.accountId,
      plan: s.usage?.planType || s.meta.planClaim || "",
      expired: s.meta.expired,
      cooldownSec: s.cooldownSec,
      status: formatStatusCell(s),
      primaryUsedPct: s.usage?.primary?.usedPercent ?? null,
      primaryReset: windowResetStr(s.usage?.primary),
      secondaryUsedPct: s.usage?.secondary?.usedPercent ?? null,
      secondaryReset: windowResetStr(s.usage?.secondary),
      unlimited: s.usage?.unlimited ?? null,
      balance: s.usage?.balance ?? null,
    }));
    console.log(JSON.stringify(out, null, 2));
    return;
  }

  if (snaps.length === 0) {
    console.log("No saved accounts. Run: codex-acct save acct1");
    return;
  }

  const hdr = `  ${pad("NAME", 14)} ${pad("EMAIL / ID", 26)} ${pad("PLAN", 11)} ${pad("PRIMARY", 22)} ${pad("SECONDARY", 22)} STATUS`;
  console.log(hdr);
  console.log("-".repeat(hdr.length + 6));
  for (const s of snaps) {
    const mark = s.active ? "*" : " ";
    const ident =
      s.meta.email || (s.meta.accountId ? s.meta.accountId.slice(0, 12) : "-");
    const plan = s.usage?.planType || s.meta.planClaim || "-";
    const pCell = formatWindowCell(s.usage?.primary);
    const sCell = formatWindowCell(s.usage?.secondary);
    const stCell = formatStatusCell(s);
    console.log(
      `${mark} ${pad(s.name, 14)} ${pad(ident, 26)} ${pad(plan, 11)} ${pad(pCell, 22)} ${pad(sCell, 22)} ${stCell}`,
    );
  }
}

function printSessions(json) {
  const sessions = sessionStatus();
  if (json) console.log(JSON.stringify(sessions, null, 2));
  else if (!sessions.length)
    console.log("No active wrappers in this Codex home.");
  else {
    console.log("WRAPPER PID  ELAPSED   MONITOR    BLOCKS SWITCH");
    for (const { pid, elapsedSec, role, blocksSwitch } of sessions) {
      console.log(
        `${pad(pid, 11)}  ${pad(formatDuration(elapsedSec), 8)}  ${pad(role, 9)}  ${blocksSwitch ? "yes" : "no"}`,
      );
    }
  }
  return 0;
}

// Consume only wrapper arguments. Leave everything after auto's -- untouched.
function takeResumeArgs(args) {
  const isResume = (arg) => arg === "--resume" || arg.startsWith("--resume=");
  const index = args.findIndex(isResume);
  if (index < 0) return [];
  const [flag] = args.splice(index, 1);
  if (args.some(isResume)) {
    throw new Error("Specify --resume only once.");
  }
  let value = flag.slice("--resume=".length);
  if (flag === "--resume") {
    if (args[index] === undefined || args[index].startsWith("-")) {
      return ["resume", "--last"];
    }
    [value] = args.splice(index, 1);
  }
  const id = explicitSessionId(["resume", value]);
  if (!id) {
    throw new Error("--resume expects a UUID. Put any prompt after --.");
  }
  return ["resume", id];
}

function launchCodex(args) {
  const codexBin = findCodexBin();
  if (!codexBin) {
    throw new Error("'codex' binary not found in PATH.");
  }
  const res = spawnSync(codexBin, args, { stdio: "inherit" });
  return res.status ?? 1;
}

async function runCodexExecOnce(codexBin, execArgs) {
  const child = spawn(codexBin, ["exec", ...execArgs], {
    stdio: ["inherit", "pipe", "pipe"],
  });
  const chunks = [];
  const json = execArgs.includes("--json");
  const headerStream = json ? process.stdout : process.stderr;
  let header = "";
  const onData = (buf, stream) => {
    stream.write(buf);
    if (stream === headerStream && header.length < 16384) {
      header += buf.subarray(0, 16384 - header.length).toString("utf8");
    }
    chunks.push(buf.toString("utf8"));
    if (chunks.length > 200) chunks.shift();
  };
  child.stdout.on("data", (buf) => onData(buf, process.stdout));
  child.stderr.on("data", (buf) => onData(buf, process.stderr));
  // events.once rejects on child errors, including an asynchronous spawn failure.
  const [code] = await once(child, "close");
  return {
    code: code ?? 1,
    tail: chunks.join(""),
    sessionId: execSessionId(stripAnsi(header), json),
  };
}

async function runExecWithFailover(execArgs) {
  const codexBin = findCodexBin();
  if (!codexBin) {
    throw new Error("'codex' binary not found in PATH.");
  }
  const names = listProfileNames();
  if (names.length === 0) {
    throw new Error("No saved accounts. Run 'codex-acct save <name>' first.");
  }

  const tried = new Set();
  let currentArgs = [...execArgs];
  let threadId = null;
  let active = activeForLaunch();

  while (true) {
    if (!active) {
      const snaps = await collectSnapshots({ fetchRemote: true });
      const nxt = pickBestAccount(snaps, tried);
      if (!nxt || scoreAccount(nxt)[0] >= 4) {
        notifyAllLimited(snaps);
        return 1;
      }
      if (!nxt.usage?.ok) {
        throw new Error(
          "Could not verify quota. Select a saved profile with 'codex-acct use'.",
        );
      }
      await withStoreLock(() => switchTo(nxt.name, active));
      active = nxt.name;
    }

    checkActiveProfile(active);
    tried.add(active);
    const { code, tail, sessionId } = await runCodexExecOnce(
      codexBin,
      currentArgs,
    );
    if (code === 0) return 0;

    if (ENCRYPTED_CONTENT_RE.test(tail)) {
      console.error(
        "\n[codex-acct] Codex reported invalid_encrypted_content. Reopen the original account or start a new thread with a handoff you approve.",
      );
      return code;
    }

    if (!RATE_LIMIT_RE.test(tail)) {
      return code;
    }

    // A prompt, tool output or test failure can mention rate limits. Only a
    // fresh quota check can authorize a cooldown and retry under another login.
    checkActiveProfile(active);
    const snaps = await collectSnapshots({ readActive: fetchUsage });
    const usage = snaps.find((s) => s.active)?.usage;
    if (!isUsageLimited(usage)) return code;
    await withStoreLock(() => {
      checkActiveProfile(active);
      markCooldown(active, usageResetSeconds(usage));
    });
    const nxt = pickBestAccount(snaps, tried);
    if (!nxt || scoreAccount(nxt)[0] >= 4) {
      notifyAllLimited(
        snaps,
        `'${active}' hit its limit and no healthy fallback account is available.`,
      );
      return code;
    }
    if (!nxt.usage?.ok) {
      console.error(
        "[codex-acct] Could not verify fallback quota. Login unchanged.",
      );
      return code;
    }

    if (
      !sessionId ||
      (threadId && sessionId !== threadId) ||
      !isLocalSession(execArgs)
    ) {
      console.error(
        "\n[codex-acct] Could not confirm a persistent local session. Stopped before switching. Select the conversation manually.",
      );
      return code;
    }
    threadId = sessionId;
    const options = recoveryOptions(execArgs);
    await withStoreLock(() => switchTo(nxt.name, active));
    console.error(
      `\n[codex-acct] Limit hit on '${active}'. Switched to '${nxt.name}' and resuming...`,
    );
    active = nxt.name;
    currentArgs = [
      ...options,
      "resume",
      threadId,
      "Continue from where you stopped.",
    ];
  }
}

function whoLabel(meta) {
  return meta.email || (meta.accountId ? meta.accountId.slice(0, 8) : "oauth");
}

export async function main(argv) {
  const args = [...argv];
  if (args[0] !== "exec" && wantsHelp(args)) {
    printHelp();
    return 0;
  }

  const cmd = args[0] && !args[0].startsWith("-") ? args.shift() : "tui";

  try {
    if (cmd === "doctor") return printDoctor(args.includes("--json"));
    if (cmd === "sessions") return printSessions(args.includes("--json"));

    if (cmd === "session-start") {
      recordSessionStart();
      return 0;
    }

    if (cmd === "tui") {
      const offline = args.includes("--offline");
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        const snaps = await collectSnapshots({ fetchRemote: !offline });
        printStatusTable(snaps, false);
        return 0;
      }
      const launch = await runTui({ fetchRemote: !offline });
      if (launch !== null) return await runAutoSession(launch);
      return 0;
    }

    if (cmd === "status" || cmd === "list" || cmd === "ls") {
      const offline = args.includes("--offline");
      const asJson = args.includes("--json");
      const snaps = await collectSnapshots({ fetchRemote: !offline });
      printStatusTable(snaps, asJson);
      return 0;
    }

    if (cmd === "save") {
      const name = args[0];
      const meta = await withStoreLock(() => saveCurrent(name));
      console.log(`Saved current login as '${name}' (${whoLabel(meta)}).`);
      return 0;
    }

    if (cmd === "add") {
      const name = args[0];
      const extra = args.slice(1).filter((a) => a !== "--");
      console.log(`Starting 'codex login' for new profile '${name}'...`);
      const meta = await withStoreLock(() => addNewAccount(name, extra));
      console.log(`Added and activated profile '${name}' (${whoLabel(meta)}).`);
      return 0;
    }

    if (cmd === "use" || cmd === "switch") {
      const name = args[0];
      const meta = await withStoreLock(() => switchTo(name));
      console.log(
        `Switched active Codex account to '${name}' (${whoLabel(meta)}).`,
      );
      return 0;
    }

    if (cmd === "next") {
      const resumeArgs = takeResumeArgs(args);
      const offline = args.includes("--offline");
      const doFork = args.includes("--fork");
      if (resumeArgs.length && doFork) {
        throw new Error("Choose either --resume or --fork.");
      }
      const snaps = await collectSnapshots({ fetchRemote: !offline });
      if (snaps.length < 2) {
        throw new Error(
          "Need at least 2 saved accounts to switch to the next one.",
        );
      }
      const current = detectActiveProfile();
      const nxt = pickBestAccount(
        snaps,
        current ? new Set([current]) : new Set(),
      );
      if (!nxt) throw new Error("No alternate account found.");
      return await withSession(async () => {
        const meta = await withStoreLock(() => switchTo(nxt.name, current));
        console.log(
          `Switched active Codex account to '${nxt.name}' (${whoLabel(meta)}).`,
        );
        if (resumeArgs.length) return launchCodex(resumeArgs);
        if (doFork) return launchCodex(["fork", "--last"]);
        return 0;
      });
    }

    if (cmd === "auto" || cmd === "run") {
      const sepIdx = args.indexOf("--");
      const ownArgs = sepIdx >= 0 ? args.slice(0, sepIdx) : args;
      const passArgs = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];
      if (wantsHelp(passArgs)) return launchCodex(passArgs);

      const resumeArgs = takeResumeArgs(ownArgs);
      let noPrompt = false;
      let forceStart = false;
      let pollIntervalSec = 20;
      const extra = [];

      for (let i = 0; i < ownArgs.length; i++) {
        const tok = ownArgs[i];
        if (tok === "--no-prompt") {
          noPrompt = true;
        } else if (tok === "--force") {
          forceStart = true;
        } else if (tok === "--poll") {
          const parsed = Number(ownArgs[++i]);
          if (
            !Number.isFinite(parsed) ||
            parsed < 0 ||
            parsed > 2147483 ||
            (parsed > 0 && parsed < 0.001)
          ) {
            throw new Error(
              "--poll expects 0 or an interval of 0.001 to 2147483 seconds.",
            );
          }
          pollIntervalSec = parsed;
        } else {
          extra.push(tok);
        }
      }

      return await runAutoSession({
        initialArgs: [...resumeArgs, ...extra, ...passArgs],
        forceStart,
        continuePrompt: noPrompt ? "" : "Continue from where you stopped.",
        pollIntervalSec,
      });
    }

    if (cmd === "exec") {
      const extra = args[0] === "--" ? args.slice(1) : args;
      if (wantsHelp(args)) return launchCodex(["exec", ...extra]);
      return await withSession(() => runExecWithFailover(extra));
    }

    if (cmd === "rename" || cmd === "mv") {
      if (args.length !== 2) {
        throw new Error("Usage: codex-acct rename <old> <new>");
      }
      const [oldName, newName] = args;
      await withStoreLock(() => renameProfile(oldName, newName));
      console.log(`Renamed profile '${oldName}' to '${newName}'.`);
      return 0;
    }

    if (cmd === "rm") {
      const name = args[0];
      await withStoreLock(() => removeProfile(name));
      console.log(`Removed profile '${name}'.`);
      return 0;
    }

    console.error(`Unknown command: ${cmd}`);
    printHelp();
    return 2;
  } catch (err) {
    console.error(`Error: ${err.message}`);
    return 1;
  }
}
