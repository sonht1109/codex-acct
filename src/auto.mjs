import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  explicitSessionId,
  interactiveSessionId,
  isLocalSession,
  recoveryOptions,
} from "./session.mjs";
import { hasPtySupport } from "./pty.mjs";
import { hookHealth } from "./doctor.mjs";
import { createMonitor } from "./monitor.mjs";
import {
  activeForLaunch,
  checkActiveProfile,
  findCodexBin,
  sameAccountIdentity,
  liveAuthPath,
  markCooldown,
  parseAuthMeta,
  sessionCount,
  withSession,
  switchTo,
  withStoreLock,
} from "./store.mjs";
import {
  collectSnapshots,
  earliestResetInfo,
  formatDuration,
  formatStatusCell,
  isUsageLimited,
  pickBestAccount,
  scoreAccount,
  usageResetSeconds,
} from "./usage.mjs";

// Matches broad limit mentions in terminal output to trigger immediate API verification.
const TRIGGER_LIMIT_RE =
  /you'?ve hit your usage limit|usage[\s_-]?limit|rate[\s_-]?limit|too many requests|\b429\b|quota exceeded|limit reached|overage limit|credit.*exhaust|out of credits|workspace[^\n]*credit limit|credit limit|add credits|credits? depleted|workspace_member_credits_depleted|request a limit increase/i;

// Matches explicit Codex limit banners only (used if usage API is unreachable).
const STRICT_BANNER_RE =
  /you'?ve hit your usage limit|usage limit reached|overage limit reached|credits? exhausted|out of credits|credit limit|add credits|credits? depleted|request a limit increase/i;

const ENCRYPTED_CONTENT_RE = /invalid_encrypted_content/i;
const ANSI_ESCAPE_RE =
  /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g;

export function stripAnsi(text) {
  return text.replace(ANSI_ESCAPE_RE, "");
}

function shellQuote(arg) {
  return `'${String(arg).replace(/'/g, `'\\''`)}'`;
}

function whoLabel(meta) {
  return meta.email || (meta.accountId ? meta.accountId.slice(0, 8) : "oauth");
}

function readNewLogChunk(logPath, offset) {
  try {
    const st = fs.statSync(logPath);
    if (st.size <= offset) return { text: "", nextOffset: offset };
    const len = st.size - offset;
    const buf = Buffer.alloc(len);
    const fd = fs.openSync(logPath, "r");
    try {
      fs.readSync(fd, buf, 0, len, offset);
    } finally {
      fs.closeSync(fd);
    }
    return { text: stripAnsi(buf.toString("utf8")), nextOffset: st.size };
  } catch {
    return { text: "", nextOffset: offset };
  }
}

// Another program can still change the login outside the wrapper's locks.
async function verifyActiveLimited(attempt, recentCleanText, urgent) {
  const meta = parseAuthMeta(liveAuthPath());
  if (!sameAccountIdentity(meta, attempt.meta)) {
    return { changed: true };
  }
  if (meta.accessToken) {
    const usage = await attempt.monitor.read(meta, urgent);
    if (!sameAccountIdentity(parseAuthMeta(liveAuthPath()), attempt.meta)) {
      return { changed: true };
    }
    if (usage.ok) {
      return {
        limited: isUsageLimited(usage),
        resetSec: usageResetSeconds(usage),
        confirmedByApi: true,
        name: attempt.name,
      };
    }
  }
  // If usage API is unreachable, switch only on explicit Codex limit banners.
  return {
    limited: STRICT_BANNER_RE.test(recentCleanText),
    resetSec: 1800,
    confirmedByApi: false,
    name: attempt.name,
  };
}

// A failed shutdown must never be interpreted as a successful stop and
// trigger an account switch. Node can throw, emit "error", or return false.
function superviseChild(child) {
  let killTimer;
  let stopping = false;
  let failure;
  let rejectExit;
  const exit = new Promise((resolve, reject) => {
    rejectExit = reject;
    child.once("close", (code) => (failure ? reject(failure) : resolve(code)));
    child.on("error", (err) => {
      if (stopping) failure ??= err;
      else reject(err);
    });
  });

  function signal(name) {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    try {
      if (child.kill(name)) return true;
      failure ??= new Error(
        `Could not send ${name} to child PID ${child.pid}.`,
      );
    } catch (err) {
      failure ??= err;
    }
    return false;
  }

  function forceStop() {
    if (!signal("SIGKILL")) rejectExit(failure);
  }

  function stop() {
    stopping = true;
    if (signal("SIGTERM")) killTimer = setTimeout(forceStop, 3500);
    else forceStop();
  }

  return { stop, exit: exit.finally(() => clearTimeout(killTimer)) };
}

async function spawnInteractiveAttempt(codexBin, codexArgs, options) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-acct-run-"));
  try {
    return await runAttempt(codexBin, codexArgs, options, tmpDir);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

async function runAttempt(
  codexBin,
  codexArgs,
  { pollIntervalMs, usePtyWrapper, attempt },
  tmpDir,
) {
  fs.chmodSync(tmpDir, 0o700);
  const logPath = path.join(tmpDir, "session.log");
  fs.writeFileSync(logPath, "", { mode: 0o600 });
  const sessionDir = path.join(tmpDir, "threads");
  fs.mkdirSync(sessionDir, { mode: 0o700 });
  // A shared daemon inherits the environment of its first launcher, which
  // could deliver hook events for a different terminal to this attempt.
  const local = isLocalSession(codexArgs);
  const args =
    local && !codexArgs.includes("--no-daemon")
      ? ["--no-daemon", ...codexArgs]
      : codexArgs;
  const options = {
    stdio: "inherit",
    env: { ...process.env, CODEX_ACCT_SESSION_DIR: local ? sessionDir : "" },
  };

  let child;
  if (usePtyWrapper) {
    const cmdStr = [codexBin, ...args].map(shellQuote).join(" ");
    child = spawn("script", ["-q", "-e", "-f", "-c", cmdStr, logPath], options);
  } else {
    child = spawn(codexBin, args, options);
  }

  const supervised = superviseChild(child);
  let logOffset = 0;
  let recentText = "";
  let verifying = false;
  let limitTriggered = null;
  let encryptedContentHit = false;
  let closed = false;
  let warned = false;
  let monitorError = false;

  const triggerVerify = async (sourceText, urgent = false) => {
    if (verifying || limitTriggered || closed) return;
    verifying = true;
    try {
      const verdict = await verifyActiveLimited(attempt, sourceText, urgent);
      if (closed) return;
      monitorError = false;
      // A quota reading is shared. It is not permission to interrupt all
      // the terminals using this login.
      if (verdict.limited && (warned || sessionCount() > 1)) {
        if (!warned) {
          console.error(
            "\n[codex-acct] Shared account limit reached. Other wrapped sessions are active. Leaving the login and running work unchanged.",
          );
          warned = true;
        }
        return;
      }
      if (verdict.confirmedByApi && !verdict.limited) warned = false;
      if (verdict.changed || verdict.limited) {
        limitTriggered = verdict;
        supervised.stop();
      }
    } catch (err) {
      if (!monitorError && !closed) {
        console.error(`[codex-acct] Usage monitor unavailable: ${err.message}`);
        monitorError = true;
      }
    } finally {
      verifying = false;
    }
  };

  const logTimer = usePtyWrapper
    ? setInterval(() => {
        if (closed || limitTriggered) return;
        const { text, nextOffset } = readNewLogChunk(logPath, logOffset);
        logOffset = nextOffset;
        if (!text) return;
        recentText = (recentText + text).slice(-8192);
        if (ENCRYPTED_CONTENT_RE.test(text)) {
          encryptedContentHit = true;
        }
        if (TRIGGER_LIMIT_RE.test(text)) {
          void triggerVerify(recentText, true);
        }
      }, 400)
    : null;

  const pollTimer =
    pollIntervalMs > 0
      ? setInterval(
          () => {
            if (closed || limitTriggered) return;
            void triggerVerify(recentText);
          },
          Math.min(pollIntervalMs, 400),
        )
      : null;

  let code;
  try {
    code = await supervised.exit;
  } finally {
    closed = true;
    clearInterval(logTimer);
    clearInterval(pollTimer);
  }

  if (usePtyWrapper) {
    const { text } = readNewLogChunk(logPath, logOffset);
    if (text) {
      recentText = (recentText + text).slice(-8192);
      if (ENCRYPTED_CONTENT_RE.test(text)) encryptedContentHit = true;
    }
  }
  // Catch limits that occurred right before Codex exited.
  if (
    !limitTriggered &&
    !warned &&
    ((code ?? 0) !== 0 || TRIGGER_LIMIT_RE.test(recentText))
  ) {
    const verdict = await verifyActiveLimited(attempt, recentText, true).catch(
      () => ({ limited: false }),
    );
    if (verdict.changed || (verdict.limited && sessionCount() === 1)) {
      limitTriggered = verdict;
    }
  }
  let sessionId = null;
  try {
    if (local && limitTriggered) {
      sessionId = interactiveSessionId(sessionDir, codexArgs);
    }
  } catch {
    // Missing attempt metadata must never select a different thread.
  }
  return {
    code: code ?? 1,
    sessionId,
    limitTriggered,
    encryptedContentHit,
  };
}

export function notifyAllLimited(
  snaps,
  reason = "All saved Codex accounts have hit their limit.",
) {
  const earliest = earliestResetInfo(snaps);
  const lines = [
    `\n[codex-acct] STOPPED: ${reason}`,
    ...snaps.map((s) => `  - ${s.name}: ${formatStatusCell(s)}`),
  ];
  if (earliest) {
    lines.push(
      `  Earliest reset: '${earliest.name}' in ~${formatDuration(earliest.seconds)}`,
    );
  }
  const msg = lines.join("\n");
  if (process.stderr.isTTY) {
    process.stderr.write("\x07");
  }
  console.error(msg);

  // Best-effort desktop notification when running outside headless/test environments.
  if (process.env.DISPLAY && process.env.CODEX_ACCT_NO_NOTIFY !== "1") {
    const body = earliest
      ? `${reason} Earliest reset: ${earliest.name} in ~${formatDuration(earliest.seconds)}.`
      : reason;
    spawnSync("notify-send", ["codex-acct", body], { stdio: "ignore" });
  }
}

export function runAutoSession(options = {}) {
  const pollIntervalMs = Math.floor((options.pollIntervalSec ?? 20) * 1000);
  return withSession(async () => {
    const monitor = createMonitor(pollIntervalMs);
    try {
      return await runInteractive({ ...options, pollIntervalMs, monitor });
    } finally {
      await monitor.close();
    }
  }, pollIntervalMs > 0);
}

async function runInteractive({
  initialArgs = [],
  resumeOnStart = false,
  selectedProfile = null,
  forceStart = false,
  continuePrompt = "Continue from where you stopped.",
  pollIntervalMs,
  monitor,
} = {}) {
  const codexBin = findCodexBin();
  if (!codexBin) {
    throw new Error("'codex' binary not found in PATH.");
  }

  if (selectedProfile) {
    await withStoreLock(() => switchTo(selectedProfile));
  }
  let active = activeForLaunch();
  const snaps = await collectSnapshots({
    fetchRemote: true,
    readActive: monitor.read,
  });
  checkActiveProfile(active);
  if (snaps.length === 0) {
    throw new Error("No saved accounts. Run 'codex-acct save <name>' first.");
  }

  if (!selectedProfile) {
    const current = snaps.find((s) => s.active);
    const currentHealthy = current && scoreAccount(current)[0] < 3;

    // Stay sticky on the active account until it hits its limit or expires.
    if (!currentHealthy) {
      const best = pickBestAccount(snaps);
      if (!best) {
        throw new Error("No available account found.");
      }
      if (scoreAccount(best)[0] >= 4 && !forceStart) {
        notifyAllLimited(snaps);
        return 0;
      }
      if (!best.active) {
        const meta = await withStoreLock(() => switchTo(best.name, active));
        active = best.name;
        console.error(
          `[codex-acct] Auto-selected '${best.name}' (${whoLabel(meta)}).`,
        );
      }
    }
  }

  const tried = new Set();
  let currentArgs = resumeOnStart
    ? ["resume", "--last", ...initialArgs]
    : [...initialArgs];
  const usePtyWrapper =
    ((process.stdin.isTTY && process.stdout.isTTY) ||
      process.env.CODEX_ACCT_FORCE_PTY === "1") &&
    hasPtySupport();
  if (!usePtyWrapper && !pollIntervalMs) {
    console.error(
      "[codex-acct] PTY monitoring unavailable and polling disabled (--poll 0). Live quota checks are off.",
    );
  }

  if (isLocalSession(currentArgs) && !explicitSessionId(currentArgs)) {
    const hook = hookHealth(initialArgs);
    if (hook.status !== "ok") {
      console.error(
        `[codex-acct] ${hook.message} Automatic interactive recovery may be unavailable.`,
      );
    }
  }

  if (!active) throw new Error("No active Codex profile.");
  while (true) {
    checkActiveProfile(active);
    const attempt = {
      name: active,
      meta: parseAuthMeta(liveAuthPath()),
      monitor,
    };
    const res = await spawnInteractiveAttempt(codexBin, currentArgs, {
      pollIntervalMs,
      usePtyWrapper,
      attempt,
    });

    if (res.encryptedContentHit && (res.code !== 0 || res.limitTriggered)) {
      console.error(
        "\n[codex-acct] Codex reported invalid_encrypted_content. Reopen the original account or start a new thread with a handoff you approve.",
      );
      return res.code || 1;
    }

    if (!res.limitTriggered) {
      return res.code;
    }

    checkActiveProfile(active);
    if (res.limitTriggered.changed) {
      throw new Error(
        "The live login changed during the session. Recovery stopped.",
      );
    }
    const limitName = active;
    tried.add(limitName);
    await withStoreLock(() =>
      markCooldown(limitName, res.limitTriggered.resetSec || 1800),
    );

    const freshSnaps = await collectSnapshots({ fetchRemote: true });
    const nxt = pickBestAccount(freshSnaps, tried);
    if (!nxt || scoreAccount(nxt)[0] >= 4) {
      notifyAllLimited(
        freshSnaps,
        `'${limitName}' hit its limit and no healthy fallback account is available.`,
      );
      return 0;
    }

    if (!res.sessionId) {
      console.error(
        "\n[codex-acct] Could not identify a single local session. Stopped before switching. Check the SessionStart hook or select the conversation manually.",
      );
      return res.code || 1;
    }

    const options = recoveryOptions(initialArgs);
    const meta = await withStoreLock(() => switchTo(nxt.name, active));
    active = nxt.name;
    console.error(
      `\n[codex-acct] '${limitName}' hit limit -> switched to '${nxt.name}' (${whoLabel(meta)}). Resuming session...\n`,
    );
    currentArgs = ["resume", res.sessionId, ...options];
    if (continuePrompt) currentArgs.push(continuePrompt);
  }
}
