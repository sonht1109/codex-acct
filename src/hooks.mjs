import fs from "node:fs";
import path from "node:path";

export const SESSION_COMMAND = "codex-acct session-start";

function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// Never interpret a broken configuration as an empty one during installation.
export function readHooks(dir) {
  const file = path.join(dir, "hooks.json");
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return {};
  const raw = fs.readFileSync(file, "utf8");
  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in ${file}. Fix it and rerun the installer.`);
  }
  const groups = config?.hooks?.SessionStart;
  if (
    !isObject(config) ||
    ("hooks" in config && !isObject(config.hooks)) ||
    (groups !== undefined &&
      (!Array.isArray(groups) ||
        groups.some(
          (group) =>
            !Array.isArray(group?.hooks) || !group.hooks.every(isObject),
        )))
  ) {
    throw new Error(
      `Unexpected hooks.SessionStart structure in ${file}. File left unchanged.`,
    );
  }
  return config;
}

function hookCommand(command) {
  if (typeof command !== "string") return null;
  // Match a bare command or a quoted or unquoted executable path.
  const match = /^(?:"([^"]+)"|'([^']+)'|(\S+))\s+session-start$/.exec(
    command.trim(),
  );
  const bin = match && (match[1] || match[2] || match[3]);
  return bin && path.basename(bin) === "codex-acct" ? bin : null;
}

export function hookConfigured(dir, config = readHooks(dir)) {
  for (const group of config.hooks?.SessionStart ?? []) {
    for (const hook of group.hooks) {
      const bin = hook.type === "command" && hookCommand(hook.command);
      if (bin) return bin;
    }
  }
  const toml = path.join(dir, "config.toml");
  if (!fs.existsSync(toml)) return null;
  // Recognize the documented inline array-of-tables form. Leave TOML and
  // Codex's trust records entirely under the user's control.
  let inHook = false;
  for (const line of fs.readFileSync(toml, "utf8").split(/\r?\n/)) {
    if (/^\s*\[/.test(line)) {
      inHook = /^\s*\[\[hooks\.SessionStart\.hooks\]\]/.test(line);
    } else if (inHook) {
      const match = /^\s*command\s*=\s*(["'])(.*?)\1\s*(?:#.*)?$/.exec(line);
      const bin = match && hookCommand(match[2]);
      if (bin) return bin;
    }
  }
  return null;
}
