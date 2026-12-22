import fs from "node:fs";
import {
  detectActiveProfile,
  getCooldownSec,
  listProfileNames,
  liveAuthPath,
  loadState,
  parseAuthMeta,
  profileAuthPath,
} from "./store.mjs";

export const USAGE_URL =
  process.env.CODEX_ACCT_USAGE_URL ||
  "https://chatgpt.com/backend-api/wham/usage";
const REQUEST_TIMEOUT_MS = 6000;

export function isUsageLimited(usage) {
  if (!usage || !usage.ok) return false;
  if (
    usage.allowed === false ||
    usage.limitReached === true ||
    usage.overageLimitReached === true ||
    usage.rateLimitReachedType
  ) {
    return true;
  }
  if (usage.primary?.usedPercent !== null && usage.primary?.usedPercent >= 100)
    return true;
  if (
    usage.secondary?.usedPercent !== null &&
    usage.secondary?.usedPercent >= 100
  )
    return true;
  return false;
}

export function usageResetSeconds(usage) {
  if (!usage || !usage.ok) return 1800;
  const now = Math.floor(Date.now() / 1000);
  const all = [];
  const full = [];
  for (const win of [usage.primary, usage.secondary]) {
    if (!win) continue;
    let seconds = 0;
    if (win.resetAt && win.resetAt > now) seconds = win.resetAt - now;
    else if (win.resetAfterSeconds > 0) seconds = win.resetAfterSeconds;
    if (!seconds) continue;
    all.push(seconds);
    if (win.usedPercent >= 100) full.push(seconds);
  }
  // Quota returns only after the last full window resets.
  if (full.length > 0) return Math.max(...full);
  return all.length > 0 ? Math.min(...all) : 1800;
}

export function earliestResetInfo(snaps) {
  let best = null;
  for (const s of snaps) {
    let sec = null;
    if (s.usage?.ok && isUsageLimited(s.usage)) {
      sec = usageResetSeconds(s.usage);
    } else if (s.cooldownSec > 0) {
      sec = s.cooldownSec;
    }
    if (sec !== null && (!best || sec < best.seconds)) {
      best = { name: s.name, seconds: sec };
    }
  }
  return best;
}

function parseWindow(raw) {
  if (!raw || typeof raw !== "object") return null;
  return {
    usedPercent:
      Number.isFinite(raw.used_percent) && raw.used_percent >= 0
        ? raw.used_percent
        : null,
    limitWindowSeconds:
      typeof raw.limit_window_seconds === "number"
        ? Math.floor(raw.limit_window_seconds)
        : null,
    resetAfterSeconds:
      typeof raw.reset_after_seconds === "number"
        ? Math.floor(raw.reset_after_seconds)
        : null,
    resetAt: typeof raw.reset_at === "number" ? Math.floor(raw.reset_at) : null,
  };
}

export async function fetchUsage(meta, timeoutMs = REQUEST_TIMEOUT_MS) {
  if (!meta.accessToken) {
    return { ok: false, error: "No OAuth access token" };
  }
  const headers = {
    Authorization: `Bearer ${meta.accessToken}`,
    Accept: "application/json",
    "User-Agent": "codex-cli",
  };
  if (meta.accountId) {
    headers["ChatGPT-Account-Id"] = meta.accountId;
  }

  const signal = AbortSignal.timeout(timeoutMs);
  let res;
  try {
    res = await fetch(USAGE_URL, {
      method: "GET",
      headers,
      signal,
    });
  } catch (err) {
    const label =
      signal.aborted || err?.name === "TimeoutError" ? "Timeout" : "Net error";
    return { ok: false, error: label };
  }

  if (!res.ok) {
    if (res.status === 401 || res.status === 403) {
      return {
        ok: false,
        httpStatus: res.status,
        error: "Token expired (refresh needed)",
      };
    }
    return { ok: false, httpStatus: res.status, error: `HTTP ${res.status}` };
  }

  let body;
  try {
    body = await res.json();
  } catch {
    return {
      ok: false,
      error: signal.aborted ? "Timeout" : "Invalid JSON response",
    };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return { ok: false, error: "Quota unknown (invalid usage response)" };
  }

  const rl =
    body.rate_limit && typeof body.rate_limit === "object"
      ? body.rate_limit
      : {};
  const cr =
    body.credits && typeof body.credits === "object" ? body.credits : {};
  const reachedRaw = body.rate_limit_reached_type;
  const reachedType =
    typeof reachedRaw === "string"
      ? reachedRaw
      : reachedRaw &&
          typeof reachedRaw === "object" &&
          typeof reachedRaw.type === "string"
        ? reachedRaw.type
        : "";

  const usage = {
    ok: true,
    planType: String(body.plan_type || meta.planClaim || ""),
    allowed: typeof rl.allowed === "boolean" ? rl.allowed : null,
    limitReached:
      typeof rl.limit_reached === "boolean" ? rl.limit_reached : null,
    primary: parseWindow(rl.primary_window),
    secondary: parseWindow(rl.secondary_window),
    hasCredits: typeof cr.has_credits === "boolean" ? cr.has_credits : null,
    unlimited: typeof cr.unlimited === "boolean" ? cr.unlimited : null,
    overageLimitReached:
      typeof cr.overage_limit_reached === "boolean"
        ? cr.overage_limit_reached
        : null,
    balance: cr.balance ?? null,
    rateLimitReachedType: reachedType.trim(),
    fetchedAt: Date.now(),
  };
  // A successful HTTP response can contain only metadata or an error object.
  // Accept partial quota responses, including a window with zero usage.
  if (
    usage.allowed === null &&
    usage.limitReached === null &&
    usage.primary?.usedPercent == null &&
    usage.secondary?.usedPercent == null &&
    !usage.unlimited &&
    !usage.overageLimitReached &&
    !usage.rateLimitReachedType
  ) {
    return { ok: false, error: "Quota unknown (missing usage data)" };
  }
  return usage;
}

// An unavailable quota reading alone is not a reason to change a live login.
export function keepActiveProfile(snap) {
  if (!snap || snap.cooldownSec > 0) return false;
  if (snap.usage?.ok) return !isUsageLimited(snap.usage);
  return !snap.meta.expired && ![401, 403].includes(snap.usage?.httpStatus);
}

export async function collectSnapshots({
  fetchRemote = true,
  readActive,
} = {}) {
  const names = listProfileNames();
  const active = detectActiveProfile();
  const state = loadState();
  const live = liveAuthPath();
  const liveExists = fs.existsSync(live);

  const items = names.map((name) => {
    const filePath =
      name === active && liveExists ? live : profileAuthPath(name);
    return {
      name,
      active: name === active,
      meta: parseAuthMeta(filePath),
      usage: null,
      cooldownSec: getCooldownSec(name, state),
    };
  });

  if (fetchRemote && items.length > 0) {
    // Skip alternative profiles when the current login can stay in place.
    // Status and TUI refreshes still query all profiles.
    const current = items.find((item) => item.active);
    if (current && readActive) {
      current.usage = await readActive(current.meta);
      if (keepActiveProfile(current)) return items;
    }
    await Promise.all(
      items.map(async (item) => {
        if (!item.usage) item.usage = await fetchUsage(item.meta);
      }),
    );
  }

  return items;
}

export function scoreAccount(snap) {
  if (snap.cooldownSec > 0) return [4, 100, 100, snap.cooldownSec];
  const u = snap.usage;
  if (!u) return [2, 50, 50, 0];
  if (!u.ok) return [3, 100, 100, 0];

  const blocked = isUsageLimited(u);
  if (blocked) return [4, 100, 100, 0];

  const pUsed = u.primary?.usedPercent ?? 0;
  const sUsed = u.secondary?.usedPercent ?? 0;
  const tier = u.unlimited ? 0 : 1;
  return [tier, pUsed, sUsed, 0];
}

function compareTuples(a, b) {
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return 0;
}

export function pickBestAccount(snaps, exclude = new Set()) {
  const candidates = snaps.filter((s) => !exclude.has(s.name));
  if (candidates.length === 0) return null;
  let best = candidates[0];
  let bestScore = scoreAccount(best);
  for (let i = 1; i < candidates.length; i++) {
    const curScore = scoreAccount(candidates[i]);
    if (compareTuples(curScore, bestScore) < 0) {
      best = candidates[i];
      bestScore = curScore;
    }
  }
  return best;
}

export function formatDuration(seconds) {
  if (seconds === null || seconds === undefined || seconds < 0) return "-";
  const sec = Math.floor(seconds);
  if (sec < 60) return `${sec}s`;
  const mins = Math.floor(sec / 60);
  if (mins < 60) return `${mins}m`;
  const hours = Math.floor(mins / 60);
  const remM = mins % 60;
  if (hours < 24) return `${hours}h${String(remM).padStart(2, "0")}m`;
  const days = Math.floor(hours / 24);
  const remH = hours % 24;
  return `${days}d${remH}h`;
}

export function windowResetStr(win) {
  if (!win) return "";
  if (win.resetAt) {
    return formatDuration(
      Math.max(0, win.resetAt - Math.floor(Date.now() / 1000)),
    );
  }
  if (win.resetAfterSeconds !== null && win.resetAfterSeconds !== undefined) {
    return formatDuration(win.resetAfterSeconds);
  }
  return "";
}

export function makeBar(percent, width = 8) {
  if (percent === null || percent === undefined) return " ".repeat(width);
  const clamped = Math.max(0, Math.min(100, percent));
  const filled = Math.round((clamped / 100) * width);
  return "█".repeat(filled) + "░".repeat(width - filled);
}

export function formatWindowCell(win, barWidth = 8) {
  if (!win || win.usedPercent === null || win.usedPercent === undefined)
    return "-";
  const rst = windowResetStr(win);
  const pct = String(Math.round(win.usedPercent)).padStart(3, " ");
  return `[${makeBar(win.usedPercent, barWidth)}] ${pct}%${rst ? ` (${rst})` : ""}`;
}

export function formatStatusCell(snap) {
  if (snap.cooldownSec > 0)
    return `COOLDOWN (${formatDuration(snap.cooldownSec)})`;
  const u = snap.usage;
  if (!u) return snap.meta.expired ? "EXPIRED" : "OK (offline)";
  if (!u.ok) return u.error;
  if (u.limitReached || u.allowed === false) return "LIMIT REACHED";
  if (u.overageLimitReached) return "OVERAGE CAP";
  if (isUsageLimited(u)) return "LIMIT REACHED";
  if (u.unlimited) return "OK (unlimited)";
  if (u.hasCredits && u.balance !== null && u.balance !== undefined)
    return `OK (bal:${u.balance})`;
  return "OK";
}

export function truncate(text, maxLen) {
  if (text.length <= maxLen) return text;
  if (maxLen <= 3) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 3) + "...";
}

export function pad(text, width) {
  return truncate(String(text), width).padEnd(width, " ");
}
