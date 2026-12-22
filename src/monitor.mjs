import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  atomicWriteBytes,
  codexHome,
  isPidAlive,
  liveAuthPath,
  parseAuthMeta,
  readJsonSafe,
  sameAccountIdentity,
  withWriterLock,
} from "./store.mjs";
import { fetchUsage, USAGE_URL } from "./usage.mjs";

// Scope coordination to the shared home, even if terminals have different
// profile stores. Never use a credential or an account name as a cache key.
function directory() {
  return path.join(codexHome(), ".codex-acct-monitor");
}

function cachePath(meta) {
  const key = createHash("sha256")
    .update(
      JSON.stringify([USAGE_URL, meta.accountId, meta.userId, meta.email]),
    )
    .digest("hex");
  return path.join(directory(), `${key}.json`);
}

const GRACE_MS = 10_000; // Longer than the six-second usage request timeout.
const UNKNOWN = { ok: false, error: "Usage unavailable" };

function current(state, now) {
  return (
    state?.version === 1 &&
    Number.isFinite(state.expiresAt) &&
    state.expiresAt > now &&
    state.startedAt <= now &&
    isPidAlive(state.pid)
  );
}

// Only copy numeric and boolean quota fields. No arbitrary API response
// strings, profile metadata, URLs, conversation IDs or authentication data.
function quota(usage) {
  if (!usage.ok) return UNKNOWN;
  return {
    ok: true,
    allowed: usage.allowed,
    limitReached: usage.limitReached,
    rateLimitReachedType: Boolean(usage.rateLimitReachedType),
    overageLimitReached: usage.overageLimitReached,
    unlimited: usage.unlimited,
    primary: usage.primary,
    secondary: usage.secondary,
  };
}

export function monitorStatus() {
  const meta = parseAuthMeta(liveAuthPath());
  if (!meta.accountId) return null;
  const state = readJsonSafe(cachePath(meta));
  if (!current(state, Date.now())) return null;
  return {
    pid: state.pid,
    intervalMs: state.intervalMs,
    checkedAt: state.checkedAt,
  };
}

// The first caller claims a short lease. The network round trip never holds
// a file lock. A late response cannot overwrite a replacement leader's data.
export function createMonitor(intervalMs) {
  const owner = randomUUID();
  let ownedFile;
  let closed = false;
  const locked = (fn) => withWriterLock([directory()], fn);
  const write = (file, state) =>
    atomicWriteBytes(file, Buffer.from(JSON.stringify(state)));

  async function release() {
    if (!ownedFile) return;
    const file = ownedFile;
    ownedFile = null;
    await locked(() => {
      if (readJsonSafe(file)?.owner === owner) fs.unlinkSync(file);
    });
  }

  async function close() {
    closed = true;
    await release();
  }

  async function read(meta, urgent = false) {
    if (!intervalMs) return fetchUsage(meta);
    const file = cachePath(meta);
    if (ownedFile && ownedFile !== file) await release();
    const requestAt = Date.now();
    const deadline = requestAt + GRACE_MS;
    while (!closed && Date.now() < deadline) {
      const state = readJsonSafe(file);
      const now = Date.now();
      if (current(state, now)) {
        if (
          !state.busy &&
          !state.refresh &&
          now < state.nextAt &&
          (!urgent || state.checkedAt >= requestAt - 200)
        ) {
          return state.usage ?? UNKNOWN;
        }
        if (
          state.busy ||
          (state.owner !== owner && (state.refresh || !urgent))
        ) {
          await delay(75);
          continue;
        }
      }

      const ticket = await locked(() => {
        if (closed) return;
        const latest = readJsonSafe(file);
        const start = Date.now();
        if (current(latest, start)) {
          if (latest.busy || latest.checkedAt > now) return;
          if (latest.owner !== owner) {
            if (urgent && !latest.refresh)
              write(file, { ...latest, refresh: true });
            return;
          }
        }
        const claim = {
          version: 1,
          owner,
          pid: process.pid,
          intervalMs,
          startedAt: start,
          expiresAt: start + GRACE_MS,
          busy: true,
        };
        write(file, claim);
        ownedFile = file;
        return claim;
      });
      if (!ticket) {
        await delay(75);
        continue;
      }

      const usage = quota(await fetchUsage(meta));
      return locked(() => {
        if (closed || readJsonSafe(file)?.owner !== owner) return UNKNOWN;
        if (!sameAccountIdentity(meta, parseAuthMeta(liveAuthPath()))) {
          fs.unlinkSync(file);
          return UNKNOWN;
        }
        const checkedAt = Date.now();
        const nextAt = checkedAt + intervalMs;
        write(file, {
          ...ticket,
          busy: false,
          checkedAt,
          nextAt,
          expiresAt: nextAt + GRACE_MS,
          usage,
        });
        return usage;
      });
    }
    return UNKNOWN;
  }

  return { read, close };
}
