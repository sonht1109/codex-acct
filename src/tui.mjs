import readline from "node:readline";
import { daemonIsRunning, switchTo, withStoreLock } from "./store.mjs";
import {
  collectSnapshots,
  formatDuration,
  formatStatusCell,
  formatWindowCell,
  pad,
  pickBestAccount,
  truncate,
} from "./usage.mjs";

const ANSI = {
  altOn: "\x1b[?1049h",
  altOff: "\x1b[?1049l",
  hideCursor: "\x1b[?25l",
  showCursor: "\x1b[?25h",
  clear: "\x1b[2J\x1b[H",
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  dim: "\x1b[2m",
  reverse: "\x1b[7m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  red: "\x1b[31m",
  cyan: "\x1b[36m",
};

function rowColor(snap, statusText) {
  if (
    statusText.includes("LIMIT") ||
    statusText.includes("CAP") ||
    statusText.includes("EXPIRED") ||
    statusText.includes("COOLDOWN") ||
    statusText.includes("error")
  ) {
    return ANSI.red;
  }
  const p = snap.usage?.primary?.usedPercent ?? 0;
  const s = snap.usage?.secondary?.usedPercent ?? 0;
  if (p >= 85 || s >= 85) return ANSI.red;
  if (p >= 60 || s >= 60) return ANSI.yellow;
  if (snap.active) return ANSI.green;
  return "";
}

function nowClock() {
  return new Date().toTimeString().slice(0, 8);
}

export async function runTui({ fetchRemote = true } = {}) {
  let snaps = await collectSnapshots({ fetchRemote });
  let selected = Math.max(
    0,
    snaps.findIndex((s) => s.active),
  );
  let daemonUp = daemonIsRunning();
  let updatedAt = nowClock();
  let message = "Ready.";
  let busy = false;

  const render = () => {
    const cols = Math.max(60, process.stdout.columns || 100);
    const rows = Math.max(12, process.stdout.rows || 24);
    const lines = [];

    const title = ` codex-acct  |  accounts: ${snaps.length}  |  daemon: ${daemonUp ? "running" : "stopped"}  |  updated: ${updatedAt} `;
    lines.push(`${ANSI.reverse}${ANSI.bold}${pad(title, cols)}${ANSI.reset}`);
    lines.push("");

    const hdr = `  ${pad("NAME", 14)} ${pad("EMAIL / ID", 24)} ${pad("PLAN", 11)} ${pad("PRIMARY", 22)} ${pad("SECONDARY", 22)} STATUS`;
    lines.push(`${ANSI.bold}${truncate(hdr, cols)}${ANSI.reset}`);
    lines.push(`${ANSI.dim}${"─".repeat(Math.min(cols, 114))}${ANSI.reset}`);

    const maxTableRows = Math.max(1, rows - 10);
    if (snaps.length === 0) {
      lines.push("  No saved accounts. Press 'q' and run: codex-acct save acct1");
    } else {
      selected = Math.max(0, Math.min(selected, snaps.length - 1));
      const start = Math.max(0, selected - maxTableRows + 1);
      const visible = snaps.slice(start, start + maxTableRows);

      visible.forEach((snap, offset) => {
        const idx = start + offset;
        const mark = snap.active ? "*" : " ";
        const ident = snap.meta.email || (snap.meta.accountId ? snap.meta.accountId.slice(0, 12) : "-");
        const plan = snap.usage?.planType || snap.meta.planClaim || "-";
        const pCell = formatWindowCell(snap.usage?.primary, 6);
        const sCell = formatWindowCell(snap.usage?.secondary, 6);
        const stCell = formatStatusCell(snap);
        const rawLine = `${mark} ${pad(snap.name, 14)} ${pad(ident, 24)} ${pad(plan, 11)} ${pad(pCell, 22)} ${pad(sCell, 22)} ${stCell}`;

        const color = rowColor(snap, stCell);
        const selStyle = idx === selected ? ANSI.reverse : "";
        const bold = snap.active ? ANSI.bold : "";
        lines.push(`${selStyle}${bold}${color}${pad(rawLine, cols)}${ANSI.reset}`);
      });
    }

    while (lines.length < rows - 5) {
      lines.push("");
    }

    // Detail bar for currently selected account.
    lines.push(`${ANSI.dim}${"─".repeat(Math.min(cols, 114))}${ANSI.reset}`);
    if (snaps.length > 0) {
      const cur = snaps[selected];
      const expStr =
        cur.meta.accessExp !== null
          ? cur.meta.expired
            ? "expired"
            : `in ${formatDuration(cur.meta.accessExp - Math.floor(Date.now() / 1000))}`
          : "-";
      const acctShort = cur.meta.accountId || "-";
      const detail = ` Selected: ${cur.name}  |  account_id: ${acctShort}  |  token exp: ${expStr}  |  last_refresh: ${cur.meta.lastRefresh || "-"}`;
      lines.push(`${ANSI.dim}${truncate(detail, cols)}${ANSI.reset}`);
    } else {
      lines.push("");
    }

    lines.push(`${ANSI.cyan}${truncate(` ${message}`, cols)}${ANSI.reset}`);
    const keys =
      " [↑/↓ j/k] Move  [Enter/s] Switch  [a] Auto-best  [c] Launch  [R] Resume --last  [r] Refresh  [q] Quit ";
    lines.push(`${ANSI.reverse}${pad(keys, cols)}${ANSI.reset}`);

    process.stdout.write(ANSI.clear + lines.slice(0, rows).join("\n"));
  };

  return await new Promise((resolve) => {
    const stdin = process.stdin;
    readline.emitKeypressEvents(stdin);
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    process.stdout.write(ANSI.altOn + ANSI.hideCursor);

    const cleanup = () => {
      stdin.off("keypress", onKey);
      process.stdout.off("resize", render);
      if (stdin.isTTY) stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write(ANSI.showCursor + ANSI.altOff);
    };

    const finish = (launchArgs = null) => {
      cleanup();
      resolve(launchArgs);
    };

    const onKey = async (_ch, key = {}) => {
      if (busy) return;
      if (key.ctrl && key.name === "c") return finish(null);
      if (key.name === "q" || key.name === "escape") return finish(null);

      if ((key.name === "up" || key.name === "k") && snaps.length > 0) {
        selected = (selected - 1 + snaps.length) % snaps.length;
        render();
        return;
      }
      if ((key.name === "down" || key.name === "j") && snaps.length > 0) {
        selected = (selected + 1) % snaps.length;
        render();
        return;
      }
      if (key.name === "r") {
        busy = true;
        message = "Refreshing usage...";
        render();
        try {
          snaps = await collectSnapshots({ fetchRemote: true });
          daemonUp = daemonIsRunning();
          updatedAt = nowClock();
          message = "Refreshed.";
        } catch (err) {
          message = `Refresh failed: ${err.message}`;
        } finally {
          busy = false;
          render();
        }
        return;
      }
      if ((key.name === "return" || key.name === "s") && snaps.length > 0) {
        const target = snaps[selected].name;
        busy = true;
        message = `Switching to '${target}'...`;
        render();
        try {
          await withStoreLock(() => switchTo(target));
          snaps = await collectSnapshots({ fetchRemote });
          daemonUp = daemonIsRunning();
          updatedAt = nowClock();
          message = `Switched to '${target}'.`;
        } catch (err) {
          message = `Switch failed: ${err.message}`;
        } finally {
          busy = false;
          render();
        }
        return;
      }
      if (key.name === "a" && snaps.length > 0) {
        const best = pickBestAccount(snaps);
        if (!best) return;
        busy = true;
        message = `Auto-selecting '${best.name}'...`;
        render();
        try {
          await withStoreLock(() => switchTo(best.name));
          snaps = await collectSnapshots({ fetchRemote });
          selected = Math.max(
            0,
            snaps.findIndex((s) => s.name === best.name),
          );
          daemonUp = daemonIsRunning();
          updatedAt = nowClock();
          message = `Auto-selected '${best.name}'.`;
        } catch (err) {
          message = `Auto-switch failed: ${err.message}`;
        } finally {
          busy = false;
          render();
        }
        return;
      }
      if ((key.sequence === "c" || key.sequence === "R") && snaps.length > 0) {
        const cur = snaps[selected];
        busy = true;
        try {
          if (!cur.active) {
            message = `Switching to '${cur.name}'...`;
            render();
            await withStoreLock(() => switchTo(cur.name));
          }
          finish(key.sequence === "R" ? ["resume", "--last"] : []);
        } catch (err) {
          busy = false;
          message = `Switch failed: ${err.message}`;
          render();
        }
      }
    };

    stdin.on("keypress", onKey);
    process.stdout.on("resize", render);
    render();
  });
}
