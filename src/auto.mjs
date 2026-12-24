import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  currentFailover,
  failoverBlockers,
  proposeFailover,
  runFailover,
} from "./failover.mjs";
import {
  createThreadFinder,
  explicitSessionId,
  interactiveSessionId,
  isLocalSession,
  recoveryOptions,
  waitForThreadRelease,
} from "./session.mjs";
import { hasPtySupport } from "./pty.mjs";
import { hookHealth } from "./doctor.mjs";
import { createMonitor } from "./monitor.mjs";
import { onStopSignal } from "./signals.mjs";
import { saveTerminal } from "./terminal.mjs";
import {
  activeForLaunch,
  checkActiveProfile,
  findCodexBin,
  isPidAlive,
  sameAccountIdentity,
  liveAuthPath,
  liveSessions,
  markCooldown,
  parseAuthMeta,
  sessionCount,
  setSessionMode,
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
  keepActiveProfile,
  pickBestAccount,
  scoreAccount,
  usageResetSeconds,
} from "./usage.mjs";

// Matches broad limit mentions in terminal output to trigger immediate API verification.
const TRIGGER_LIMIT_RE =
  /you'?ve hit your usage limit|usage[\s_-]?limit|rate[\s_-]?limit|too many requests|\b429\b|quota exceeded|limit reached|overage limit|credit.*exhaust|out of credits|workspace[^\n]*credit limit|credit limit|add credits|credits? depleted|workspace_member_credits_depleted|request a limit increase/i;

// Matches explicit Codex limit banners only. This text never authorizes a switch.
// It only shows which chat needs the continuation prompt.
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
async function verifyActiveLimited(attempt, urgent) {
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
  // Chat text can quote a limit banner. Without quota data, keep the login.
  return { limited: false, confirmedByApi: false, name: attempt.name };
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
    if (stopping) return;
    stopping = true;
    if (signal("SIGTERM")) killTimer = setTimeout(forceStop, 3500);
    else forceStop();
  }

  return {
    stop,
    exit: exit.finally(() => clearTimeout(killTimer)),
    get stopping() {
      return stopping;
    },
  };
}

// A killed wrapper cannot remove its terminal log. The next one does it.
function removeDeadRuns() {
  const root = os.tmpdir();
  for (const name of fs.readdirSync(root)) {
    const pid = /^codex-acct-run-(\d+)-/.exec(name)?.[1];
    if (!pid || isPidAlive(Number(pid))) continue;
    try {
      fs.rmSync(path.join(root, name), { recursive: true, force: true });
    } catch {
      // Old logs must not block a new session.
    }
  }
}

async function spawnInteractiveAttempt(codexBin, codexArgs, options) {
  const interrupt = { exitCode: 0, stop() {} };
  const removeHandlers = onStopSignal((_name, exitCode) => {
    interrupt.exitCode ||= exitCode;
    interrupt.stop();
  });
  let tmpDir;
  try {
    tmpDir = fs.mkdtempSync(
      path.join(os.tmpdir(), `codex-acct-run-${process.pid}-`),
    );
    const res = await runAttempt(
      codexBin,
      codexArgs,
      options,
      tmpDir,
      interrupt,
    );
    return interrupt.exitCode ? { interrupted: interrupt.exitCode } : res;
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
    removeHandlers();
  }
}

async function runAttempt(
  codexBin,
  codexArgs,
  { pollIntervalMs, usePtyWrapper, attempt },
  tmpDir,
  interrupt,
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

  const restoreTerminal = saveTerminal(logPath);
  let child;
  if (usePtyWrapper) {
    const cmdStr = [codexBin, ...args].map(shellQuote).join(" ");
    child = spawn("script", ["-q", "-e", "-f", "-c", cmdStr, logPath], options);
  } else {
    child = spawn(codexBin, args, options);
  }

  const supervised = superviseChild(child);
  interrupt.stop = supervised.stop;
  let logOffset = 0;
  let recentText = "";
  let verifying = false;
  let limitTriggered = null;
  let encryptedContentHit = false;
  let closed = false;
  let warning = "";
  let monitorError = false;
  const findThread = createThreadFinder();
  let thread = {};

  // Keep the last known chat, because the locks disappear when Codex exits.
  function trackThread() {
    if (!local || closed) return;
    const found = findThread(child.pid);
    if (found) {
      thread = found;
      return;
    }
    if (thread.id) return;
    try {
      thread = { id: interactiveSessionId(sessionDir, codexArgs) };
    } catch {
      // Missing attempt metadata must never select a different thread.
    }
  }

  const canResume = () =>
    attempt.canReplay && Boolean(thread.id || thread.fresh);

  function warnOnce(message) {
    if (message && message !== warning) {
      console.error(`\n[codex-acct] ${message}`);
    }
    warning = message;
  }

  function join(request) {
    if (closed || limitTriggered) return;
    trackThread();
    // The leader must follow its own request, or the others wait for nothing.
    if (!canResume() && request.pid !== process.pid) return;
    limitTriggered = { limited: true, request };
    supervised.stop();
  }

  // One login serves all terminals. Stop them only when each one can resume
  // and another account has quota.
  async function coordinate(verdict) {
    trackThread();
    const blocked = failoverBlockers();
    if (!canResume() || blocked.length) {
      warnOnce(
        "Shared account limit reached. Cannot switch yet. " +
          (blocked.length
            ? `Close or restart these codex-acct sessions: PID ${blocked.join(", ")}.`
            : "The chat in this terminal cannot be resumed automatically."),
      );
      return;
    }
    // The lowest PID leads, so the terminals do not all query each account.
    const leader = Math.min(...liveSessions().map(({ pid }) => pid));
    if (process.pid !== leader || Date.now() < attempt.hold.until) return;
    const snaps = await collectSnapshots({ fetchRemote: true });
    const next = pickBestAccount(snaps, new Set([attempt.name]));
    if (!next?.usage?.ok || scoreAccount(next)[0] >= 4) {
      attempt.hold.until = Date.now() + 60_000;
      warnOnce(
        "Shared account limit reached. No other account has verified quota.",
      );
      return;
    }
    if (closed) return;
    const request = await proposeFailover(
      attempt.name,
      next.name,
      verdict.resetSec,
    );
    if (request) join(request);
  }

  const triggerVerify = async (urgent = false) => {
    if (verifying || limitTriggered || closed) return;
    verifying = true;
    try {
      const verdict = await verifyActiveLimited(attempt, urgent);
      if (closed || limitTriggered) return;
      monitorError = false;
      if (verdict.limited && sessionCount() > 1) {
        await coordinate(verdict);
        return;
      }
      if (verdict.confirmedByApi && !verdict.limited) warnOnce("");
      if (verdict.changed || verdict.limited) {
        trackThread();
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
          void triggerVerify(true);
        }
      }, 400)
    : null;

  const pollTimer =
    pollIntervalMs > 0
      ? setInterval(
          () => {
            if (closed || limitTriggered) return;
            const request = currentFailover();
            if (request?.from === attempt.name) {
              join(request);
              return;
            }
            void triggerVerify();
          },
          Math.min(pollIntervalMs, 400),
        )
      : null;

  const threadTimer = setInterval(() => {
    if (closed || limitTriggered) return;
    trackThread();
    if (pollIntervalMs > 0) {
      // A lock conflict is harmless. The next tick tries again.
      setSessionMode(canResume() ? "ready" : "poll").catch(() => {});
    }
  }, 1000);

  let code;
  try {
    code = await supervised.exit;
  } finally {
    closed = true;
    clearInterval(threadTimer);
    clearInterval(logTimer);
    clearInterval(pollTimer);
    // After a normal exit, Codex has already restored the terminal.
    if (supervised.stopping || code !== 0) {
      await restoreTerminal({ clear: supervised.stopping });
    }
  }
  if (interrupt.exitCode) return null;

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
    !warning &&
    ((code ?? 0) !== 0 || TRIGGER_LIMIT_RE.test(recentText))
  ) {
    const verdict = await verifyActiveLimited(attempt, true).catch(() => ({
      limited: false,
    }));
    if (verdict.changed || (verdict.limited && sessionCount() === 1)) {
      limitTriggered = verdict;
    }
  }
  if (local && limitTriggered && !thread.id && !thread.fresh) {
    try {
      thread = { id: interactiveSessionId(sessionDir, codexArgs) };
    } catch {
      // Missing attempt metadata must never select a different thread.
    }
  }
  if (limitTriggered && thread.id && !(await waitForThreadRelease(thread.id))) {
    console.error(
      "[codex-acct] The stopped Codex process still holds this chat. The resume can fail.",
    );
  }
  return {
    code: code ?? 1,
    sessionId: thread.id ?? null,
    fresh: Boolean(thread.fresh),
    bannerSeen: STRICT_BANNER_RE.test(recentText),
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
  removeDeadRuns();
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
    if (!keepActiveProfile(current)) {
      const best = pickBestAccount(snaps);
      if (!best) {
        throw new Error("No available account found.");
      }
      if (scoreAccount(best)[0] >= 4 && !forceStart) {
        notifyAllLimited(snaps);
        return 0;
      }
      if (!best.active) {
        if (!best.usage?.ok) {
          throw new Error(
            "Could not verify quota for another profile. Login unchanged.",
          );
        }
        const request =
          sessionCount() > 1 && pollIntervalMs > 0
            ? await proposeFailover(
                active,
                best.name,
                usageResetSeconds(current?.usage),
              )
            : null;
        if (request) {
          active = await runFailover(request);
          if (active !== request.to) {
            throw new Error("Could not switch the shared login. Try again.");
          }
        } else {
          await withStoreLock(() => switchTo(best.name, active));
          active = best.name;
        }
        const meta = parseAuthMeta(liveAuthPath());
        console.error(
          `[codex-acct] Auto-selected '${active}' (${whoLabel(meta)}).`,
        );
      }
    }
  }

  let canReplay = true;
  try {
    recoveryOptions(initialArgs);
  } catch {
    canReplay = false;
  }
  const hold = { until: 0 };
  let currentArgs = [...initialArgs];
  const usePtyWrapper =
    ((process.stdin.isTTY && process.stdout.isTTY) ||
      process.env.CODEX_ACCT_FORCE_PTY === "1") &&
    hasPtySupport();
  if (!usePtyWrapper && !pollIntervalMs) {
    console.error(
      "[codex-acct] PTY monitoring unavailable and polling disabled (--poll 0). Live quota checks are off.",
    );
  }

  if (
    isLocalSession(currentArgs) &&
    !explicitSessionId(currentArgs) &&
    !fs.existsSync("/proc/locks")
  ) {
    const hook = hookHealth(initialArgs);
    if (hook.status !== "ok") {
      console.error(
        `[codex-acct] ${hook.message} Automatic interactive recovery may be unavailable.`,
      );
    }
  }

  if (!active) throw new Error("No active Codex profile.");
  while (true) {
    const pending = pollIntervalMs > 0 && currentFailover();
    if (pending) active = await runFailover(pending);
    checkActiveProfile(active);
    const attempt = {
      name: active,
      canReplay,
      hold,
      meta: parseAuthMeta(liveAuthPath()),
      monitor,
    };
    const res = await spawnInteractiveAttempt(codexBin, currentArgs, {
      pollIntervalMs,
      usePtyWrapper,
      attempt,
    });

    if (res.interrupted) return res.interrupted;
    const request = res.limitTriggered?.request;
    if (request) {
      active = await runFailover(request);
      const switched = active !== request.from;
      if (switched) {
        console.error(
          `\n[codex-acct] '${request.from}' hit limit -> switched to '${active}' in all terminals. Resuming session...\n`,
        );
      } else {
        hold.until = Date.now() + 300_000;
        console.error(
          `\n[codex-acct] Login unchanged. Reopening the session on '${active}'.\n`,
        );
      }
      if (res.sessionId) {
        currentArgs = [
          "resume",
          res.sessionId,
          ...recoveryOptions(initialArgs),
        ];
        // An idle chat has no work to continue.
        if (switched && res.bannerSeen && continuePrompt) {
          currentArgs.push(continuePrompt);
        }
      }
      continue;
    }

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
    await withStoreLock(() =>
      markCooldown(limitName, res.limitTriggered.resetSec || 1800),
    );

    const freshSnaps = await collectSnapshots({ fetchRemote: true });
    const nxt = pickBestAccount(freshSnaps, new Set([limitName]));
    if (!nxt || scoreAccount(nxt)[0] >= 4) {
      notifyAllLimited(
        freshSnaps,
        `'${limitName}' hit its limit and no healthy fallback account is available.`,
      );
      return 0;
    }

    if (!res.sessionId && !res.fresh) {
      console.error(
        "\n[codex-acct] Could not identify a single local session. Stopped before switching. Check the SessionStart hook or select the conversation manually.",
      );
      return res.code || 1;
    }

    if (!nxt.usage?.ok) {
      console.error(
        "[codex-acct] Could not verify fallback quota. Login unchanged.",
      );
      return res.code || 1;
    }
    const options = recoveryOptions(initialArgs);
    const meta = await withStoreLock(() => switchTo(nxt.name, active));
    active = nxt.name;
    console.error(
      `\n[codex-acct] '${limitName}' hit limit -> switched to '${nxt.name}' (${whoLabel(meta)}). Resuming session...\n`,
    );
    if (res.sessionId) {
      currentArgs = ["resume", res.sessionId, ...options];
      if (continuePrompt) currentArgs.push(continuePrompt);
    }
  }
}
