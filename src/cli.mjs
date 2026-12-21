import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import { notifyAllLimited, runAutoSession } from "./auto.mjs";
import {
  addNewAccount,
  detectActiveProfile,
  findCodexBin,
  listProfileNames,
  liveAuthPath,
  markCooldown,
  parseAuthMeta,
  removeProfile,
  saveCurrent,
  switchTo,
  syncThreadHistoryOwner,
  withStoreLock,
} from "./store.mjs";
import { runTui } from "./tui.mjs";
import {
  collectSnapshots,
  formatStatusCell,
  formatWindowCell,
  pad,
  pickBestAccount,
  scoreAccount,
  windowResetStr,
} from "./usage.mjs";

const RATE_LIMIT_RE =
  /rate[\s_-]?limit|usage[\s_-]?limit|too many requests|\b429\b|quota exceeded|limit reached|credit.*exhaust|out of credits|credit limit|add credits|credits? depleted|request a limit increase/i;
const ENCRYPTED_CONTENT_RE = /invalid_encrypted_content/i;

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
  codex-acct next [--resume|--fork] [--offline]
                                  Switch to next healthiest account (optionally resume/fork)
  codex-acct auto [--resume] [--no-prompt] [--poll <sec>] [--force] [-- codex args...]
                                  Fully-auto interactive session (alias: run): picks best
                                  account at start, monitors limits live, auto-switches & resumes
  codex-acct exec [args...]       Run 'codex exec' with auto rate-limit failover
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

function launchCodex(args) {
  const codexBin = findCodexBin();
  if (!codexBin) {
    throw new Error("'codex' binary not found in PATH.");
  }
  const res = spawnSync(codexBin, args, { stdio: "inherit" });
  return res.status ?? 1;
}

function runCodexExecOnce(codexBin, execArgs) {
  return new Promise((resolve) => {
    const child = spawn(codexBin, ["exec", ...execArgs], {
      stdio: ["inherit", "pipe", "pipe"],
    });
    const chunks = [];
    const onData = (buf, stream) => {
      stream.write(buf);
      chunks.push(buf.toString("utf8"));
      if (chunks.length > 200) chunks.shift();
    };
    child.stdout.on("data", (buf) => onData(buf, process.stdout));
    child.stderr.on("data", (buf) => onData(buf, process.stderr));
    child.on("close", (code) => {
      resolve({ code: code ?? 1, tail: chunks.join("") });
    });
  });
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

  while (true) {
    let active = detectActiveProfile();
    if (!active || tried.has(active)) {
      const snaps = await collectSnapshots({ fetchRemote: true });
      const nxt = pickBestAccount(snaps, tried);
      if (!nxt || scoreAccount(nxt)[0] >= 4) {
        notifyAllLimited(snaps);
        return 1;
      }
      await withStoreLock(() => switchTo(nxt.name));
      active = nxt.name;
    }

    tried.add(active);
    const live = liveAuthPath();
    if (fs.existsSync(live)) {
      syncThreadHistoryOwner(parseAuthMeta(live));
    }
    const { code, tail } = await runCodexExecOnce(codexBin, currentArgs);
    if (code === 0) return 0;

    if (ENCRYPTED_CONTENT_RE.test(tail)) {
      console.error(
        "\n[codex-acct] Cross-account resume hit invalid_encrypted_content. Start a fresh thread or use 'codex fork --last'.",
      );
      return code;
    }

    if (!RATE_LIMIT_RE.test(tail)) {
      return code;
    }

    await withStoreLock(() => markCooldown(active));
    const snaps = await collectSnapshots({ fetchRemote: true });
    const nxt = pickBestAccount(snaps, tried);
    if (!nxt || scoreAccount(nxt)[0] >= 4) {
      notifyAllLimited(
        snaps,
        `'${active}' hit its limit and no healthy fallback account is available.`,
      );
      return code;
    }

    console.error(
      `\n[codex-acct] Limit hit on '${active}'. Switching to '${nxt.name}' and resuming...`,
    );
    await withStoreLock(() => switchTo(nxt.name));
    currentArgs = ["resume", "--last", "Continue from where you stopped."];
  }
}

function whoLabel(meta) {
  return meta.email || (meta.accountId ? meta.accountId.slice(0, 8) : "oauth");
}

export async function main(argv) {
  const args = [...argv];
  if (args.includes("-h") || args.includes("--help")) {
    printHelp();
    return 0;
  }

  const cmd = args[0] && !args[0].startsWith("-") ? args.shift() : "tui";

  try {
    if (cmd === "tui") {
      const offline = args.includes("--offline");
      if (!process.stdin.isTTY || !process.stdout.isTTY) {
        const snaps = await collectSnapshots({ fetchRemote: !offline });
        printStatusTable(snaps, false);
        return 0;
      }
      const launchArgs = await runTui({ fetchRemote: !offline });
      if (launchArgs !== null) {
        const resumeOnStart =
          launchArgs[0] === "resume" && launchArgs[1] === "--last";
        return await runAutoSession({
          initialArgs: resumeOnStart ? launchArgs.slice(2) : launchArgs,
          resumeOnStart,
          keepCurrentOnStart: true,
        });
      }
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
      const offline = args.includes("--offline");
      const doResume = args.includes("--resume");
      const doFork = args.includes("--fork");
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
      const meta = await withStoreLock(() => switchTo(nxt.name));
      console.log(
        `Switched active Codex account to '${nxt.name}' (${whoLabel(meta)}).`,
      );
      if (doResume) return launchCodex(["resume", "--last"]);
      if (doFork) return launchCodex(["fork", "--last"]);
      return 0;
    }

    if (cmd === "auto" || cmd === "run") {
      const sepIdx = args.indexOf("--");
      const ownArgs = sepIdx >= 0 ? args.slice(0, sepIdx) : args;
      const passArgs = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];

      let resumeOnStart = false;
      let noPrompt = false;
      let forceStart = false;
      let pollIntervalSec = 20;
      const extra = [];

      for (let i = 0; i < ownArgs.length; i++) {
        const tok = ownArgs[i];
        if (tok === "--resume") {
          resumeOnStart = true;
        } else if (tok === "--no-prompt") {
          noPrompt = true;
        } else if (tok === "--force") {
          forceStart = true;
        } else if (tok === "--poll" && i + 1 < ownArgs.length) {
          const parsed = Number(ownArgs[++i]);
          if (Number.isNaN(parsed) || parsed < 0) {
            throw new Error("--poll must be a non-negative number of seconds.");
          }
          pollIntervalSec = parsed;
        } else {
          extra.push(tok);
        }
      }

      return await runAutoSession({
        initialArgs: [...extra, ...passArgs],
        resumeOnStart,
        forceStart,
        continuePrompt: noPrompt ? "" : "Continue from where you stopped.",
        pollIntervalSec,
      });
    }

    if (cmd === "exec") {
      const extra = args[0] === "--" ? args.slice(1) : args;
      return await runExecWithFailover(extra);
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
