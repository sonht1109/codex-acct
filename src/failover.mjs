import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  activeForLaunch,
  atomicWriteBytes,
  checkActiveProfile,
  homeLocks,
  isPidAlive,
  liveSessions,
  markCooldown,
  readJsonSafe,
  setSessionMode,
  switchTo,
  withStoreLock,
} from "./store.mjs";

const PARK_TIMEOUT_MS = 20_000; // Longer than a forced child shutdown.
const FOLLOW_TIMEOUT_MS = 60_000;

function requestPath() {
  return path.join(homeLocks(), "failover.json");
}

// A request ends when its leader deletes the file or dies.
export function currentFailover() {
  const request = readJsonSafe(requestPath());
  return request?.version === 1 && isPidAlive(request.pid) ? request : null;
}

function othersNotIn(modes) {
  return liveSessions()
    .filter(({ pid, mode }) => pid !== process.pid && !modes.includes(mode))
    .map(({ pid }) => pid)
    .sort((a, b) => a - b);
}

// These sessions cannot stop and resume safely, so they block a switch.
export function failoverBlockers() {
  return othersNotIn(["ready", "parked"]);
}

// The store lock also guards session registration. A session that starts
// later sees the request before it launches Codex.
export function proposeFailover(from, to, resetSec) {
  return withStoreLock(() => {
    const existing = currentFailover();
    if (existing) return existing.from === from ? existing : null;
    if (failoverBlockers().length) return null;
    checkActiveProfile(from);
    const request = {
      version: 1,
      id: randomUUID(),
      pid: process.pid,
      from,
      to,
      resetSec,
    };
    atomicWriteBytes(requestPath(), Buffer.from(JSON.stringify(request)));
    return request;
  });
}

async function lead(request) {
  const deadline = Date.now() + PARK_TIMEOUT_MS;
  try {
    while (true) {
      const done =
        !othersNotIn(["parked"]).length &&
        (await withStoreLock(() => {
          if (othersNotIn(["parked"]).length) return false;
          switchTo(request.to, request.from, { allowParked: true });
          markCooldown(request.from, request.resetSec || 1800);
          return true;
        }));
      if (done) return;
      if (Date.now() > deadline) {
        throw new Error(
          `Session PID ${othersNotIn(["parked"]).join(", ")} did not stop in time.`,
        );
      }
      await delay(100);
    }
  } finally {
    if (readJsonSafe(requestPath())?.id === request.id) {
      fs.rmSync(requestPath(), { force: true });
    }
  }
}

async function follow(request) {
  const deadline = Date.now() + FOLLOW_TIMEOUT_MS;
  while (currentFailover()?.id === request.id && Date.now() < deadline) {
    await delay(100);
  }
}

async function setModeWithRetry(mode) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await setSessionMode(mode);
    } catch (err) {
      if (attempt >= 4) throw err;
    }
  }
}

// Call only after the Codex child has stopped. Returns the live profile.
// It is still the old profile if the switch failed.
export async function runFailover(request) {
  try {
    await setModeWithRetry("parked");
    if (request.pid === process.pid) await lead(request);
    else await follow(request);
  } catch (err) {
    console.error(`[codex-acct] Account switch failed: ${err.message}`);
  } finally {
    await setModeWithRetry("poll");
  }
  return activeForLaunch();
}
