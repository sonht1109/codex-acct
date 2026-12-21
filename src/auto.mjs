import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  detectActiveProfile,
  findCodexBin,
  findProfileByMeta,
  liveAuthPath,
  markCooldown,
  parseAuthMeta,
  profileAuthPath,
  switchTo,
  syncThreadHistoryOwner,
  withStoreLock,
} from "./store.mjs";
import {
  collectSnapshots,
  earliestResetInfo,
  fetchUsage,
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

function findScriptBin() {
  const res = spawnSync("which", ["script"], { encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() || null : null;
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

// Codex reads ~/.codex/auth.json while it runs, so a mid-session account switch
// changes the account it uses. Resolve that account for limit checks.
function resolveEffectiveAccount(attempt) {
  const live = liveAuthPath();
  if (fs.existsSync(live)) {
    const meta = parseAuthMeta(live);
    if (meta.accessToken) {
      return { name: findProfileByMeta(meta) || attempt.name, meta };
    }
  }
  if (attempt.name && fs.existsSync(profileAuthPath(attempt.name))) {
    return {
      name: attempt.name,
      meta: parseAuthMeta(profileAuthPath(attempt.name)),
    };
  }
  return { name: attempt.name, meta: attempt.meta };
}

async function verifyActiveLimited(attempt, recentCleanText) {
  const effective = resolveEffectiveAccount(attempt);
  if (effective.meta.accessToken) {
    const usage = await fetchUsage(effective.meta);
    if (usage.ok) {
      return {
        limited: isUsageLimited(usage),
        resetSec: usageResetSeconds(usage),
        confirmedByApi: true,
        name: effective.name,
      };
    }
  }
  // If usage API is unreachable, switch only on explicit Codex limit banners.
  return {
    limited: STRICT_BANNER_RE.test(recentCleanText),
    resetSec: 1800,
    confirmedByApi: false,
    name: effective.name,
  };
}

function stopChildGracefully(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(killTimer);
      resolve();
    };
    child.once("close", done);
    try {
      child.kill("SIGTERM");
    } catch {
      done();
      return;
    }
    const killTimer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore already exited child.
      }
    }, 3500);
  });
}

function spawnInteractiveAttempt(
  codexBin,
  codexArgs,
  { pollIntervalMs, usePtyWrapper, attempt },
) {
  const scriptBin = usePtyWrapper ? findScriptBin() : null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "codex-acct-run-"));
  fs.chmodSync(tmpDir, 0o700);
  const logPath = path.join(tmpDir, "session.log");
  fs.writeFileSync(logPath, "", { mode: 0o600 });

  let child;
  if (scriptBin) {
    const cmdStr = [codexBin, ...codexArgs].map(shellQuote).join(" ");
    child = spawn(scriptBin, ["-q", "-e", "-f", "-c", cmdStr, logPath], {
      stdio: "inherit",
    });
  } else {
    child = spawn(codexBin, codexArgs, { stdio: "inherit" });
  }

  let logOffset = 0;
  let recentText = "";
  let verifying = false;
  let limitTriggered = null;
  let encryptedContentHit = false;
  let closed = false;

  const triggerVerify = async (sourceText) => {
    if (verifying || limitTriggered || closed) return;
    verifying = true;
    try {
      const verdict = await verifyActiveLimited(attempt, sourceText);
      if (verdict.limited && !closed) {
        limitTriggered = verdict;
        await stopChildGracefully(child);
      }
    } finally {
      verifying = false;
    }
  };

  const logTimer = scriptBin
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
          void triggerVerify(recentText);
        }
      }, 400)
    : null;

  const pollTimer =
    pollIntervalMs > 0
      ? setInterval(() => {
          if (closed || limitTriggered) return;
          void triggerVerify(recentText);
        }, pollIntervalMs)
      : null;

  return new Promise((resolve) => {
    child.on("close", async (code) => {
      closed = true;
      if (logTimer) clearInterval(logTimer);
      if (pollTimer) clearInterval(pollTimer);

      if (scriptBin) {
        const { text } = readNewLogChunk(logPath, logOffset);
        if (text) {
          recentText = (recentText + text).slice(-8192);
          if (ENCRYPTED_CONTENT_RE.test(text)) encryptedContentHit = true;
        }
      }

      // Catch limits that occurred right before Codex exited.
      if (
        !limitTriggered &&
        ((code ?? 0) !== 0 || TRIGGER_LIMIT_RE.test(recentText))
      ) {
        const verdict = await verifyActiveLimited(attempt, recentText);
        if (verdict.limited) {
          limitTriggered = verdict;
        }
      }

      try {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      } catch {
        // Ignore temp cleanup errors.
      }

      resolve({
        code: code ?? 1,
        limitTriggered,
        encryptedContentHit,
      });
    });
  });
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

export async function runAutoSession({
  initialArgs = [],
  resumeOnStart = false,
  keepCurrentOnStart = false,
  forceStart = false,
  continuePrompt = "Continue from where you stopped.",
  pollIntervalSec = 20,
} = {}) {
  const codexBin = findCodexBin();
  if (!codexBin) {
    throw new Error("'codex' binary not found in PATH.");
  }

  const snaps = await collectSnapshots({ fetchRemote: true });
  if (snaps.length === 0) {
    throw new Error("No saved accounts. Run 'codex-acct save <name>' first.");
  }

  if (!keepCurrentOnStart) {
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
        const meta = await withStoreLock(() => switchTo(best.name));
        console.error(
          `[codex-acct] Auto-selected '${best.name}' (${whoLabel(meta)}).`,
        );
      }
    }
  }

  const live = liveAuthPath();
  if (fs.existsSync(live)) {
    syncThreadHistoryOwner(parseAuthMeta(live));
  }

  const tried = new Set();
  let currentArgs = resumeOnStart
    ? ["resume", "--last", ...initialArgs]
    : [...initialArgs];
  let forkRetried = false;
  const pollIntervalMs = Math.max(0, Math.floor(pollIntervalSec * 1000));
  const usePtyWrapper =
    Boolean(process.stdin.isTTY && process.stdout.isTTY) ||
    process.env.CODEX_ACCT_FORCE_PTY === "1";

  while (true) {
    let active = detectActiveProfile();
    if (!active) {
      const freshSnaps = await collectSnapshots({ fetchRemote: true });
      const nxt = pickBestAccount(freshSnaps, tried);
      if (!nxt) {
        notifyAllLimited(freshSnaps, "No available account left.");
        return 0;
      }
      await withStoreLock(() => switchTo(nxt.name));
      active = nxt.name;
    }

    const liveAuth = liveAuthPath();
    const attempt = {
      name: active,
      meta: parseAuthMeta(
        fs.existsSync(liveAuth) ? liveAuth : profileAuthPath(active),
      ),
    };
    const res = await spawnInteractiveAttempt(codexBin, currentArgs, {
      pollIntervalMs,
      usePtyWrapper,
      attempt,
    });

    if (res.encryptedContentHit && !forkRetried) {
      forkRetried = true;
      console.error(
        "\n[codex-acct] Cross-account resume hit invalid_encrypted_content. Retrying with 'codex fork --last'...",
      );
      currentArgs = ["fork", "--last"];
      continue;
    }

    if (!res.limitTriggered) {
      return res.code;
    }

    const limitName = res.limitTriggered.name || attempt.name;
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

    const meta = await withStoreLock(() => switchTo(nxt.name));
    console.error(
      `\n[codex-acct] '${limitName}' hit limit -> switched to '${nxt.name}' (${whoLabel(meta)}). Resuming session...\n`,
    );
    forkRetried = false;
    currentArgs = continuePrompt
      ? ["resume", "--last", continuePrompt]
      : ["resume", "--last"];
  }
}
