import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { setTimeout as delay } from "node:timers/promises";

// Codex cannot turn off its own terminal modes when it is killed.
const RESET_MODES = [
  "\x1b[?2026l", // synchronized output
  "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1015l", // mouse reports
  "\x1b[?1004l", // focus reports
  "\x1b[?1007l", // wheel sent as arrow keys
  "\x1b[?2004l", // bracketed paste
  "\x1b[?2031l", // color theme reports
  "\x1b7\x1b[r\x1b8", // scroll region, which also moves the cursor
  "\x1b[<1u\x1b[>4;0m", // extended keyboard reports
  "\x1b[?7h\x1b[?25h\x1b[0m", // line wrap, cursor, colors
].join("");
const CLEAR_BELOW = "\r\x1b[J";

// On the main screen, 1049l can move the cursor to an old position.
const ENTER_ALT = "\x1b[?1049h";
const LEAVE_ALT = "\x1b[?1049l";
const LEAVE_ALT_IF_USED = `\x1b7${LEAVE_ALT}\x1b8`;

const STATUS_QUERY = "\x1b[5n";
const STATUS_REPLY = "\x1b[0n";
const REPLY_TIMEOUT_MS = 1000;
const QUIET_MS = 150;

// An empty log gives no information, because Codex can run without a PTY log.
function leaveAltScreen(logPath) {
  try {
    const log = fs.readFileSync(logPath);
    if (log.length) {
      const on = log.lastIndexOf(ENTER_ALT) > log.lastIndexOf(LEAVE_ALT);
      return on ? LEAVE_ALT : "";
    }
  } catch {
    // Use the sequence that is safe on both screens.
  }
  return LEAVE_ALT_IF_USED;
}

function openTerminal() {
  const { O_RDWR, O_NOCTTY, O_NONBLOCK } = fs.constants;
  return fs.openSync("/dev/tty", O_RDWR | O_NOCTTY | O_NONBLOCK);
}

// Node makes the descriptors that it gives to a child blocking. A separate
// descriptor keeps the reads of the caller non-blocking.
function stty(args) {
  const fd = openTerminal();
  try {
    const res = spawnSync("stty", args, {
      stdio: [fd, "pipe", "ignore"],
      encoding: "utf8",
      timeout: 2000,
    });
    return res.status === 0 ? res.stdout.trim() : null;
  } finally {
    fs.closeSync(fd);
  }
}

// The terminal can send more reports before it reads the reset. It replies to
// the query after the reset, so all input before the reply is old. A remote
// terminal can send its last reports after the reply, so wait for a quiet time.
async function discardOldInput(fd) {
  fs.writeSync(fd, STATUS_QUERY);
  const buf = Buffer.alloc(4096);
  const deadline = Date.now() + REPLY_TIMEOUT_MS;
  let tail = "";
  let replied = false;
  let lastInput = 0;
  while (Date.now() < deadline) {
    try {
      const size = fs.readSync(fd, buf, 0, buf.length, null);
      if (size === 0) return;
      lastInput = Date.now();
      tail += buf.toString("latin1", 0, size);
      replied ||= tail.includes(STATUS_REPLY);
      tail = tail.slice(-STATUS_REPLY.length);
    } catch (err) {
      if (err.code !== "EAGAIN") throw err;
      if (replied && Date.now() - lastInput >= QUIET_MS) return;
      await delay(10);
    }
  }
}

// Call before Codex starts. Returns a function that repairs the terminal after
// Codex was killed. A failure here must not block the recovery or the exit.
export function saveTerminal(logPath) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) return async () => {};
  let saved = null;
  try {
    saved = stty(["-g"]);
  } catch {
    // Without the saved settings, the reset can still turn off the modes.
  }

  return async function restore({ clear = false } = {}) {
    const reset =
      leaveAltScreen(logPath) + RESET_MODES + (clear ? CLEAR_BELOW : "");
    let fd;
    try {
      fd = openTerminal();
      // Stop the echo first, or a late report shows on the clean screen.
      const quiet = saved && stty(["raw", "-echo"]) !== null;
      try {
        fs.writeSync(fd, reset);
        if (quiet) await discardOldInput(fd);
      } finally {
        if (saved) stty([saved]);
      }
    } catch {
      // The terminal can be closed already.
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  };
}
