import { spawnSync } from "node:child_process";

// The launch flags (-q -e -f -c) require the util-linux implementation.
export function hasPtySupport() {
  if (process.platform !== "linux") return false;
  const probe = spawnSync("script", ["--version"], {
    encoding: "utf8",
    timeout: 2000,
  });
  return probe.status === 0 && /\butil-linux\b/.test(probe.stdout);
}
