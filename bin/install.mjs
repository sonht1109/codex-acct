import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { hookConfigured, readHooks, SESSION_COMMAND } from "../src/hooks.mjs";
import { atomicWriteBytes, codexHome } from "../src/store.mjs";

function installBin() {
  const source = fileURLToPath(new URL("./codex-acct.mjs", import.meta.url));
  const dir = path.join(os.homedir(), ".local", "bin");
  const link = path.join(dir, "codex-acct");
  fs.mkdirSync(dir, { recursive: true });
  const existing = fs.lstatSync(link, { throwIfNoEntry: false });
  if (existing) {
    if (!existing.isSymbolicLink()) {
      throw new Error(`Refusing to replace a non-symlink at ${link}.`);
    }
    if (path.resolve(dir, fs.readlinkSync(link)) === source) return;
    fs.unlinkSync(link);
  }
  fs.symlinkSync(source, link);
}

function install() {
  const home = codexHome();
  const config = readHooks(home);
  const existing = hookConfigured(home, config);
  installBin();
  console.log(
    "Installed ~/.local/bin/codex-acct. Ensure ~/.local/bin is on PATH.",
  );

  if (existing) {
    console.log(
      "SessionStart hook already registered. Configuration unchanged.",
    );
  } else {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    const file = path.join(home, "hooks.json");
    const target = fs.existsSync(file) ? fs.realpathSync(file) : file;
    config.hooks ??= {};
    config.hooks.SessionStart ??= [];
    // A separate group avoids inheriting another hook's event matcher.
    config.hooks.SessionStart.push({
      hooks: [{ type: "command", command: SESSION_COMMAND }],
    });
    atomicWriteBytes(
      target,
      Buffer.from(JSON.stringify(config, null, 2) + "\n"),
    );
    console.log(`Registered SessionStart in ${file}.`);
  }
  console.log(
    `In Codex, open /hooks, review and trust "${SESSION_COMMAND}" if needed, then start a new session.`,
  );
}

try {
  install();
} catch (err) {
  console.error(`Installation failed: ${err.message}`);
  process.exitCode = 1;
}
