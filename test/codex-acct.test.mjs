import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { pickBestAccount } from "../src/usage.mjs";

const BIN = path.resolve(import.meta.dirname, "../bin/codex-acct.mjs");

function makeJwt(payload) {
  const hdr = Buffer.from(JSON.stringify({ alg: "RS256" })).toString(
    "base64url",
  );
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  return `${hdr}.${body}.sig`;
}

function makeAuthJson(
  email,
  accountId,
  refreshToken,
  plan = "enterprise",
  userId = "",
) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const uid = userId || `user-${accountId}`;
  const idToken = makeJwt({
    email,
    "https://api.openai.com/auth": {
      chatgpt_account_id: accountId,
      chatgpt_user_id: uid,
      chatgpt_plan_type: plan,
    },
  });
  const accessToken = makeJwt({ exp, email });
  return JSON.stringify({
    auth_mode: "chatgpt",
    tokens: {
      access_token: accessToken,
      refresh_token: refreshToken,
      id_token: idToken,
      account_id: accountId,
    },
    last_refresh: "2026-12-21T00:00:00Z",
  });
}

function makeEnv() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "codex-acct-test-"));
  const codexDir = path.join(root, "codex_home");
  const storeDir = path.join(root, "acct_store");
  fs.mkdirSync(codexDir, { mode: 0o700 });
  const env = {
    ...process.env,
    CODEX_HOME: codexDir,
    CODEX_ACCT_STORE: storeDir,
    CODEX_ACCT_SKIP_DAEMON: "1",
  };
  return { root, codexDir, storeDir, env };
}

function runCli(args, env) {
  return spawnSync(process.execPath, [BIN, ...args], { env, encoding: "utf8" });
}

function runCliAsync(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BIN, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += d.toString("utf8")));
    child.stderr.on("data", (d) => (stderr += d.toString("utf8")));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("save, switch, token sync-back, and secret file permissions", () => {
  const { root, codexDir, storeDir, env } = makeEnv();
  try {
    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a-v1"));
    assert.equal(runCli(["save", "seat1"], env).status, 0);

    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b-v1"));
    assert.equal(runCli(["save", "seat2"], env).status, 0);

    // Simulate Codex rotating seat2's refresh token in place.
    fs.writeFileSync(
      live,
      makeAuthJson("b@biz.com", "acct-222", "rt-b-v2-rotated"),
    );

    // Create a mock state_5.sqlite and rollout JSONL files with seat2-owned thread metadata.
    const dbPath = path.join(codexDir, "state_5.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(
      "CREATE TABLE threads (id TEXT PRIMARY KEY, creator_account_id TEXT, creator_user_id TEXT);",
    );
    db.prepare(
      "INSERT INTO threads (id, creator_account_id, creator_user_id) VALUES (?, ?, ?)",
    ).run("t-1", "acct-222", "user-acct-222");
    db.close();

    const rolloutDir = path.join(codexDir, "sessions", "2026", "12", "21");
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = path.join(rolloutDir, "rollout-t-1.jsonl");
    const tailLine = JSON.stringify({
      type: "event_msg",
      payload: { type: "task_started" },
    });
    const origLine1 = JSON.stringify({
      type: "session_meta",
      payload: {
        id: "t-1",
        account_scoped: true,
        creator_account_id: "acct-222",
        creator_user_id: "user-acct-222",
      },
    });
    fs.writeFileSync(rolloutPath, `${origLine1}\n${tailLine}\n`);
    const origSize = fs.statSync(rolloutPath).size;
    const origTailOffset = Buffer.byteLength(origLine1, "utf8") + 1;

    const archivedDir = path.join(codexDir, "archived_sessions");
    fs.mkdirSync(archivedDir, { recursive: true });
    const archivedPath = path.join(archivedDir, "rollout-t-2.jsonl");
    const archLine1 = JSON.stringify({
      type: "session_meta",
      payload: {
        id: "t-2",
        account_scoped: true,
        creator_account_id: "acct-222",
        creator_user_id: "user-acct-222",
      },
    });
    fs.writeFileSync(archivedPath, `${archLine1}\n${tailLine}\n`);

    const sw = runCli(["use", "seat1"], env);
    assert.equal(sw.status, 0, sw.stderr);

    const checkDb = new DatabaseSync(dbPath);
    const row = checkDb
      .prepare(
        "SELECT creator_account_id, creator_user_id FROM threads WHERE id = 't-1'",
      )
      .get();
    checkDb.close();
    assert.equal(row.creator_account_id, "acct-111");
    assert.equal(row.creator_user_id, "user-acct-111");

    const updatedBuf = fs.readFileSync(rolloutPath);
    assert.equal(updatedBuf.length, origSize);
    assert.equal(
      updatedBuf.subarray(origTailOffset).toString("utf8"),
      `${tailLine}\n`,
    );
    const updatedMeta = JSON.parse(
      updatedBuf.subarray(0, origTailOffset - 1).toString("utf8"),
    );
    assert.equal("account_scoped" in updatedMeta.payload, false);
    assert.equal(updatedMeta.payload.creator_account_id, "acct-111");
    assert.equal(updatedMeta.payload.creator_user_id, "user-acct-111");

    const updatedArch = JSON.parse(
      fs.readFileSync(archivedPath, "utf8").split("\n")[0],
    );
    assert.equal("account_scoped" in updatedArch.payload, false);
    assert.equal(updatedArch.payload.creator_user_id, "user-acct-111");

    // Verify fallback when a target userId is much longer than the original line budget.
    const longPath = path.join(rolloutDir, "rollout-long.jsonl");
    const longOrigLine1 = JSON.stringify({
      type: "session_meta",
      payload: {
        id: "t-long",
        account_scoped: true,
        creator_account_id: "acct-1",
        creator_user_id: "u1",
      },
    });
    fs.writeFileSync(longPath, `${longOrigLine1}\n${tailLine}\n`);
    const longOrigSize = fs.statSync(longPath).size;
    fs.writeFileSync(
      live,
      makeAuthJson(
        "long@biz.com",
        "acct-long-id-1234567890",
        "rt-long",
        "enterprise",
        "user-very-long-identifier-exceeding-account-scoped-budget-1234567890",
      ),
    );
    assert.equal(runCli(["save", "seat3"], env).status, 0);
    assert.equal(runCli(["use", "seat3"], env).status, 0);
    const longBuf = fs.readFileSync(longPath);
    assert.equal(longBuf.length, longOrigSize);
    const longMeta = JSON.parse(longBuf.toString("utf8").split("\n")[0]);
    assert.equal("account_scoped" in longMeta.payload, false);
    assert.equal(runCli(["use", "seat1"], env).status, 0);
    assert.equal(runCli(["rm", "seat3"], env).status, 0);

    const savedSeat2 = JSON.parse(
      fs.readFileSync(
        path.join(storeDir, "profiles", "seat2", "auth.json"),
        "utf8",
      ),
    );
    assert.equal(savedSeat2.tokens.refresh_token, "rt-b-v2-rotated");

    const liveNow = JSON.parse(fs.readFileSync(live, "utf8"));
    assert.equal(liveNow.tokens.refresh_token, "rt-a-v1");

    assert.equal(fs.statSync(live).mode & 0o777, 0o600);
    assert.equal(fs.statSync(storeDir).mode & 0o777, 0o700);

    // Untracked live auth gets backed up as _unsaved_* and can be removed with rm.
    fs.writeFileSync(live, makeAuthJson("c@biz.com", "acct-333", "rt-c"));
    assert.equal(runCli(["use", "seat2"], env).status, 0);
    const unsaved = fs
      .readdirSync(path.join(storeDir, "profiles"))
      .find((n) => n.startsWith("_unsaved_"));
    assert.ok(unsaved);
    assert.equal(runCli(["rm", unsaved], env).status, 0);
    assert.ok(!fs.existsSync(path.join(storeDir, "profiles", unsaved)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("add rolls back on login failure and saves on success", () => {
  const { root, codexDir, storeDir, env } = makeEnv();
  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = path.join(fakeBin, "codex");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
if (process.env.FAIL_LOGIN === "1") process.exit(1);
fs.writeFileSync(path.join(process.env.CODEX_HOME, "auth.json"), process.env.NEW_AUTH);
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a-orig"));
    assert.equal(runCli(["save", "seat1"], env).status, 0);

    const rolloutDir = path.join(codexDir, "sessions", "2026", "12", "21");
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = path.join(rolloutDir, "rollout-add.jsonl");
    fs.writeFileSync(
      rolloutPath,
      `${JSON.stringify({
        type: "session_meta",
        payload: {
          id: "t-add",
          account_scoped: true,
          creator_account_id: "acct-111",
          creator_user_id: "user-acct-111",
        },
      })}\n{"type":"event_msg"}\n`,
    );

    const failRes = runCli(["add", "seat2"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      FAIL_LOGIN: "1",
    });
    assert.notEqual(failRes.status, 0);
    assert.equal(
      JSON.parse(fs.readFileSync(live, "utf8")).tokens.refresh_token,
      "rt-a-orig",
    );

    const okRes = runCli(["add", "seat2"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      FAIL_LOGIN: "0",
      NEW_AUTH: makeAuthJson("b@biz.com", "acct-222", "rt-b-new"),
    });
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(
      JSON.parse(fs.readFileSync(live, "utf8")).tokens.refresh_token,
      "rt-b-new",
    );
    assert.ok(
      fs.existsSync(path.join(storeDir, "profiles", "seat2", "auth.json")),
    );
    const syncedAdd = JSON.parse(
      fs.readFileSync(rolloutPath, "utf8").split("\n")[0],
    );
    assert.equal("account_scoped" in syncedAdd.payload, false);
    assert.equal(syncedAdd.payload.creator_user_id, "user-acct-222");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("scoring picks healthiest account and status json hides tokens", () => {
  const { root, codexDir, env } = makeEnv();
  try {
    const best = pickBestAccount([
      {
        name: "seat1",
        active: true,
        cooldownSec: 0,
        usage: { ok: true, allowed: false, limitReached: true },
      },
      {
        name: "seat2",
        active: false,
        cooldownSec: 0,
        usage: {
          ok: true,
          allowed: true,
          limitReached: false,
          primary: { usedPercent: 82 },
        },
      },
      {
        name: "seat3",
        active: false,
        cooldownSec: 0,
        usage: {
          ok: true,
          allowed: true,
          limitReached: false,
          primary: { usedPercent: 14 },
        },
      },
      {
        name: "seat4",
        active: false,
        cooldownSec: 0,
        usage: {
          ok: true,
          allowed: true,
          limitReached: false,
          rateLimitReachedType: "workspace_member_credits_depleted",
          primary: { usedPercent: 5 },
        },
      },
    ]);
    assert.equal(best.name, "seat3");

    fs.writeFileSync(
      path.join(codexDir, "auth.json"),
      makeAuthJson("a@biz.com", "acct-111", "rt-secret"),
    );
    runCli(["save", "seat1"], env);

    const st = runCli(["status", "--offline", "--json"], env);
    assert.equal(st.status, 0, st.stderr);
    const parsed = JSON.parse(st.stdout);
    assert.equal(parsed[0].name, "seat1");
    assert.equal(parsed[0].plan, "enterprise");
    assert.ok(!st.stdout.includes("rt-secret"));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("exec auto-fails over on rate limit and resumes", () => {
  const { root, codexDir, env } = makeEnv();
  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = path.join(fakeBin, "codex");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
const acct = auth.tokens.account_id;
if (acct === "acct-111") {
  console.error("Error: 429 rate limit reached");
  process.exit(1);
}
console.log("SUCCESS", acct, process.argv.slice(2).join(" "));
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);
    runCli(["use", "seat1"], env);

    const res = runCli(["exec", "hello"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /SUCCESS acct-222 exec resume --last/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

function startMockUsageServer(usageByAccount) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const acctId = req.headers["chatgpt-account-id"] || "";
      const selected =
        typeof usageByAccount === "function"
          ? usageByAccount(req)
          : usageByAccount[acctId];
      const payload = selected || {
        plan_type: "enterprise",
        rate_limit: {
          allowed: true,
          limit_reached: false,
          primary_window: { used_percent: 10 },
        },
        credits: {
          has_credits: true,
          unlimited: false,
          overage_limit_reached: false,
        },
      };
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify(payload));
    });
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}/usage` });
    });
  });
}

test("auto interactive session fails over mid-session when usage API confirms limit", async () => {
  const { root, codexDir, env } = makeEnv();
  let seat1Limited = false;
  const usageByAccount = {
    get "acct-111"() {
      return {
        plan_type: "enterprise",
        rate_limit: {
          allowed: !seat1Limited,
          limit_reached: seat1Limited,
          primary_window: {
            used_percent: seat1Limited ? 100 : 10,
            reset_after_seconds: 900,
          },
        },
        rate_limit_reached_type: seat1Limited
          ? { type: "workspace_member_credits_depleted", details: null }
          : null,
        credits: {
          has_credits: true,
          unlimited: false,
          overage_limit_reached: false,
        },
      };
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 25, reset_after_seconds: 3600 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  };

  const { server, url } = await startMockUsageServer(usageByAccount);
  const flagFile = path.join(root, "seat1_hit");
  // Flip seat1 to limited as soon as fake codex writes the marker file.
  const flipTimer = setInterval(() => {
    if (fs.existsSync(flagFile)) seat1Limited = true;
  }, 50);

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = path.join(fakeBin, "codex");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
const acct = auth.tokens.account_id;
if (acct === "acct-111") {
  fs.writeFileSync(process.env.FLAG_FILE, "1");
  setTimeout(() => {
    console.log("Your workspace is out of credits. Ask your workspace owner to refill in order to continue.");
    console.log("Usage limit reached");
    console.log("Request a limit increase from your owner to continue using codex. Request increase?");
  }, 150);
  // Stay alive at the interactive prompt until watcher gracefully terminates us.
  setTimeout(() => process.exit(0), 10000);
} else {
  console.log("RESUMED_OK", acct, process.argv.slice(2).join(" "));
  process.exit(0);
}
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);
    runCli(["use", "seat1"], env);

    const res = await runCliAsync(["auto", "--poll", "1"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      CODEX_ACCT_USAGE_URL: url,
      CODEX_ACCT_FORCE_PTY: "1",
      FLAG_FILE: flagFile,
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(
      res.stdout,
      /RESUMED_OK acct-222 resume --last Continue from where you stopped\./,
    );
    assert.match(res.stderr, /'seat1' hit limit -> switched to 'seat2'/);
  } finally {
    clearInterval(flipTimer);
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto stops cleanly when the last usable seat hits its limit mid-session", async () => {
  const { root, codexDir, env } = makeEnv();
  let seat1Limited = false;
  const usageByAccount = {
    get "acct-111"() {
      return {
        plan_type: "enterprise",
        rate_limit: {
          allowed: !seat1Limited,
          limit_reached: seat1Limited,
          primary_window: {
            used_percent: seat1Limited ? 100 : 10,
            reset_after_seconds: 900,
          },
        },
        credits: {
          has_credits: true,
          unlimited: false,
          overage_limit_reached: false,
        },
      };
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 3600 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  };
  const { server, url } = await startMockUsageServer(usageByAccount);
  const flagFile = path.join(root, "seat1_hit");
  const flipTimer = setInterval(() => {
    if (fs.existsSync(flagFile)) seat1Limited = true;
  }, 50);

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = path.join(fakeBin, "codex");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
fs.writeFileSync(process.env.FLAG_FILE, "1");
setTimeout(() => console.log("You've hit your usage limit. Try again later."), 150);
setTimeout(() => process.exit(0), 10000);
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);
    runCli(["use", "seat1"], env);

    const res = await runCliAsync(["auto", "--poll", "1"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      CODEX_ACCT_USAGE_URL: url,
      CODEX_ACCT_FORCE_PTY: "1",
      CODEX_ACCT_NO_NOTIFY: "1",
      FLAG_FILE: flagFile,
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.doesNotMatch(res.stderr, /Error:/);
    assert.match(
      res.stderr,
      /'seat1' hit its limit and no healthy fallback account is available/,
    );
    assert.match(res.stderr, /Earliest reset: 'seat1' in ~/);
  } finally {
    clearInterval(flipTimer);
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto follows a mid-session live login switch and fails over to the healthy seat", async () => {
  const { root, codexDir, env } = makeEnv();
  const flagFile = path.join(root, "seat2_running");
  let seat1Limited = false;
  let switched = false;

  const emailFromRequest = (req) => {
    const token = String(req.headers.authorization || "").replace(
      /^Bearer\s+/i,
      "",
    );
    try {
      return (
        JSON.parse(
          Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
        ).email || ""
      );
    } catch {
      return "";
    }
  };

  const { server, url } = await startMockUsageServer((req) => {
    if (emailFromRequest(req) === "a@biz.com") {
      return {
        plan_type: "team",
        rate_limit: {
          allowed: !seat1Limited,
          limit_reached: seat1Limited,
          primary_window: {
            used_percent: seat1Limited ? 100 : 10,
            reset_after_seconds: 5400,
          },
        },
        credits: {
          has_credits: true,
          unlimited: false,
          overage_limit_reached: false,
        },
      };
    }
    return {
      plan_type: "team",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 8, reset_after_seconds: 16000 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    };
  });

  // Simulate another terminal switching to seat1 once the auto session runs on seat2.
  const switchTimer = setInterval(() => {
    if (switched || !fs.existsSync(flagFile)) return;
    switched = true;
    seat1Limited = true;
    runCli(["use", "seat1"], env);
  }, 50);

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = path.join(fakeBin, "codex");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
if (auth.tokens.refresh_token === "rt-b") {
  fs.writeFileSync(process.env.SWITCH_FLAG_FILE, "1");
  console.log("RUN", auth.tokens.refresh_token, process.argv.slice(2).join(" "));
  setTimeout(() => console.log("You've hit your usage limit. Try again later."), 600);
  setTimeout(() => {
    console.log("DONE_SEAT2");
    process.exit(0);
  }, 2500);
} else {
  console.log("WRONG_SEAT", auth.tokens.refresh_token);
  process.exit(1);
}
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    // Two logins of one workspace share account_id but are different profiles.
    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(
      live,
      makeAuthJson("a@biz.com", "acct-shared", "rt-a", "team", "user-a"),
    );
    runCli(["save", "seat1"], env);
    fs.writeFileSync(
      live,
      makeAuthJson("b@biz.com", "acct-shared", "rt-b", "team", "user-b"),
    );
    runCli(["save", "seat2"], env);

    const res = await runCliAsync(["auto", "--poll", "1"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      CODEX_ACCT_USAGE_URL: url,
      CODEX_ACCT_FORCE_PTY: "1",
      SWITCH_FLAG_FILE: flagFile,
    });
    assert.equal(
      fs.readFileSync(live, "utf8").includes('"refresh_token":"rt-b"'),
      true,
      "auto must switch back to the healthy seat2",
    );
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(
      res.stdout,
      /RUN rt-b resume --last Continue from where you stopped\./,
    );
    assert.match(res.stdout, /DONE_SEAT2/);
    assert.match(res.stderr, /'seat1' hit limit -> switched to 'seat2'/);
    assert.doesNotMatch(res.stderr, /'seat2' hit its limit/);
    assert.doesNotMatch(res.stderr, /STOPPED:/);
    const statePath = path.join(env.CODEX_ACCT_STORE, "state.json");
    const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
    assert.ok((state.cooldowns || {}).seat1 > 0);
    assert.equal("seat2" in (state.cooldowns || {}), false);
    const status = JSON.parse(
      runCli(["status", "--offline", "--json"], env).stdout,
    );
    assert.equal(status.find((s) => s.name === "seat1").active, false);
    assert.equal(status.find((s) => s.name === "seat2").active, true);
  } finally {
    clearInterval(switchTimer);
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto session ignores false-positive 'rate limit' text when account is healthy", async () => {
  const { root, codexDir, env } = makeEnv();
  const { server, url } = await startMockUsageServer({
    "acct-111": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 15 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 50 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  });

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = path.join(fakeBin, "codex");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
console.log("Discussing HTTP 429 rate limit handling in Express middleware...");
setTimeout(() => {
  console.log("DONE_CLEAN", auth.tokens.account_id);
  process.exit(0);
}, 700);
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);

    const res = await runCliAsync(["auto", "--poll", "0"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      CODEX_ACCT_USAGE_URL: url,
      CODEX_ACCT_FORCE_PTY: "1",
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /DONE_CLEAN acct-222/);
    assert.doesNotMatch(res.stderr, /hit limit -> switched/);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto stays sticky on active healthy account instead of switching to lower-usage seat", async () => {
  const { root, codexDir, env } = makeEnv();
  const { server, url } = await startMockUsageServer({
    "acct-111": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 45 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: true,
        limit_reached: false,
        primary_window: { used_percent: 0 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  });

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = path.join(fakeBin, "codex");
    fs.writeFileSync(
      fakeCodex,
      `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const auth = JSON.parse(fs.readFileSync(path.join(process.env.CODEX_HOME, "auth.json"), "utf8"));
console.log("RAN_ON", auth.tokens.account_id);
`,
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);
    runCli(["use", "seat1"], env);

    // Add an unsynced seat2 rollout file after switching to verify sticky auto syncs before launch.
    const rolloutDir = path.join(codexDir, "sessions", "2026", "12", "21");
    fs.mkdirSync(rolloutDir, { recursive: true });
    const rolloutPath = path.join(rolloutDir, "rollout-sticky.jsonl");
    fs.writeFileSync(
      rolloutPath,
      `${JSON.stringify({
        type: "session_meta",
        payload: {
          id: "t-sticky",
          account_scoped: true,
          creator_account_id: "acct-222",
          creator_user_id: "user-acct-222",
        },
      })}\n{"type":"event_msg"}\n`,
    );

    const res = await runCliAsync(
      ["auto", "--poll", "0", "--", "resume", "--all"],
      {
        ...env,
        PATH: `${fakeBin}:${env.PATH}`,
        CODEX_ACCT_USAGE_URL: url,
      },
    );
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.match(res.stdout, /RAN_ON acct-111/);
    assert.doesNotMatch(res.stderr, /Auto-selected 'seat2'/);
    const syncedSticky = JSON.parse(
      fs.readFileSync(rolloutPath, "utf8").split("\n")[0],
    );
    assert.equal("account_scoped" in syncedSticky.payload, false);
    assert.equal(syncedSticky.payload.creator_user_id, "user-acct-111");
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("auto stops cleanly and notifies earliest reset when all accounts are limited", async () => {
  const { root, codexDir, env } = makeEnv();
  const { server, url } = await startMockUsageServer({
    "acct-111": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 5400 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
    "acct-222": {
      plan_type: "enterprise",
      rate_limit: {
        allowed: false,
        limit_reached: true,
        primary_window: { used_percent: 100, reset_after_seconds: 1200 },
      },
      credits: {
        has_credits: true,
        unlimited: false,
        overage_limit_reached: false,
      },
    },
  });

  try {
    const fakeBin = path.join(root, "bin");
    fs.mkdirSync(fakeBin);
    const fakeCodex = path.join(fakeBin, "codex");
    fs.writeFileSync(
      fakeCodex,
      "#!/usr/bin/env node\nconsole.log('SHOULD_NOT_RUN');\n",
    );
    fs.chmodSync(fakeCodex, 0o755);

    const live = path.join(codexDir, "auth.json");
    fs.writeFileSync(live, makeAuthJson("a@biz.com", "acct-111", "rt-a"));
    runCli(["save", "seat1"], env);
    fs.writeFileSync(live, makeAuthJson("b@biz.com", "acct-222", "rt-b"));
    runCli(["save", "seat2"], env);

    const res = await runCliAsync(["auto"], {
      ...env,
      PATH: `${fakeBin}:${env.PATH}`,
      CODEX_ACCT_USAGE_URL: url,
      CODEX_ACCT_NO_NOTIFY: "1",
    });
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert.doesNotMatch(res.stdout, /SHOULD_NOT_RUN/);
    assert.doesNotMatch(res.stderr, /Error:/);
    assert.match(res.stderr, /STOPPED:/);
    assert.match(res.stderr, /Earliest reset: 'seat2' in ~20m/);
  } finally {
    server.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
