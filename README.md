# codex-acct

Zero-dependency Node.js multi-account switcher, live limit TUI, and auto-failover wrapper for **Codex CLI** (ChatGPT OAuth). Profiles share a Codex home. Codex controls which conversations each login can see and resume.

## One login across terminals

Use `codex-acct` when several terminals work on different projects with the
**same active login**. Opening a new terminal keeps the current healthy profile,
even when another profile has more quota left. If you need different accounts
per repository at the same time, consider
[codex-swap and its directory mappings](https://github.com/maddada/codex-swap#directory-mappings).

### Shared quota monitoring

Start `codex-acct auto` in each project terminal. The first polling wrapper
becomes the leader. Other wrappers using the same local `CODEX_HOME`, login
and usage endpoint read its latest quota result. There is no daemon to install.

- The leader polls every **20 seconds** by default. Ten terminals therefore
  generate about three periodic usage requests per minute in total. Startup
  shares the active reading and skips other profiles when the login is healthy.
  Explicit status checks, TUI refreshes and checks of alternative profiles can
  make additional requests.
- Each terminal still watches its own PTY output when available. A possible
  limit can request an earlier check from the leader. With several wrapped
  sessions active, a shared limit reading warns the terminals and leaves
  running work and the login in place. The monitor does not rotate accounts
  round-robin or coordinate a restart across terminals.
- `--poll <seconds>` sets the interval used when that terminal leads. A
  follower adopts its own interval if it takes over. `--poll 0` opts that
  terminal out of periodic monitoring. Its startup and event checks remain
  independent. PTY monitoring requires a terminal and the util-linux version
  of `script` on Linux. Otherwise Codex launches directly. With `--poll 0` this leaves no
  live monitoring, so the wrapper warns at startup.
- If the leader exits or crashes, a remaining wrapper takes over. An expired
  check also allows takeover if the old leader stops responding. Monitoring
  ends when the last polling wrapper closes.

Run `codex-acct doctor` in another terminal to see the leader PID, interval,
latest quota result and last successful check. A failed check warns even
while the leader is alive. In `doctor --json`, the monitor check includes
`busy`, `lastResult` (`success`, `timeout`, `failed` or `null`), `checkedAt`
and `lastSuccessAt`. Times are Unix milliseconds or `null` when unavailable.

Run `codex-acct sessions` to identify wrappers blocking a login change in
this Codex home. Match the PID in the switch error to the wrapper PID.
The read-only `sessions --json` view returns an array with `pid`, `elapsedSec`,
`role` and `blocksSwitch`. Roles are `leader`, `follower`, `off` (including
`--poll 0` and `exec`) or `unknown` for older wrappers. Neither view prints
prompts, conversation IDs or account details.

The private `$CODEX_HOME/.codex-acct-monitor/` directory stores a snapshot
with quota flags, window counters, timestamps and leader metadata. The
filename is derived from the login identity and endpoint. No OAuth tokens,
email addresses, prompts or transcripts are written to the snapshot. A clean
leader exit removes its snapshot. A stale snapshot left by a crash is ignored
and replaced on the next check.

## Requirements

- Node.js >= 20
- Codex CLI (`codex` in `PATH`) with `--no-daemon` and SessionStart support for interactive recovery
- Linux `script` (`util-linux`, optional for live interactive PTY failover)

## Install

```bash
git clone git@github.com:sonht1109/codex-acct.git
cd codex-acct
npm run install-bin
```

The installer links `~/.local/bin/codex-acct` and registers
`codex-acct session-start` in `$CODEX_HOME/hooks.json` (default
`~/.codex/hooks.json`). It keeps existing hooks and skips registration if
the command already appears in a SessionStart group or the documented
inline TOML form. You can rerun it after a manual setup.

Make sure `~/.local/bin` is on your PATH. **Open `/hooks` in Codex**,
review and trust the command, then start a new session. The installer
leaves hook approval to you. Run `codex-acct doctor` to check registration.

## Update

Zero runtime dependencies, so no build step is needed:

```bash
cd codex-acct
git pull --ff-only
```

The `~/.local/bin/codex-acct` symlink points into the repo, so new runs use the updated code.
If you installed before automatic hook registration, run `npm run install-bin`
once after pulling to add the hook.
On other machines, pull (or clone) and run `npm run install-bin` once. Run `source ~/.zshrc`
in already-open shells so they load the `codex` wrapper.

## Interactive recovery setup

The installer adds the following hook automatically. For manual setup, append
the group to `hooks.SessionStart` in `hooks.json`, keeping existing groups, or
use the [equivalent inline TOML configuration](https://developers.openai.com/codex/hooks/).

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "codex-acct session-start" }
        ]
      }
    ]
  }
}
```

Ensure `codex-acct` is on the hook's PATH or use the absolute executable path.
Review and trust this entry in Codex with `/hooks`, then start a new session.
The hook records only a thread UUID in a private temporary directory for the
current launch. It does nothing outside wrapped interactive sessions.
Local interactive launches use `--no-daemon` to keep hook events separate
between terminals. Neither manual account switching nor `exec` needs this hook.
Before a new local interactive session, the wrapper warns if the hook appears
missing or its executable cannot be found. You can still start the session.

## Check your installation

```bash
codex-acct doctor
codex-acct doctor --json
```

Doctor checks Node.js, Codex CLI support, saved profiles, file permissions,
the active login, hook configuration, Linux PTY support, local history paths,
backup counts and running wrapper sessions. It makes no usage requests,
prints no account identifiers or credentials and changes no account files.
Errors return exit code 1. Warnings alone return 0. JSON includes `ok` and
a `checks` array with a name, status and message for each check.

The hook check recognizes the documented JSON and inline TOML forms in the
Codex home and current working directory. Confirm trust in `/hooks`. A
configuration check cannot prove the hook ran. The history check reads
directory permissions and SQLite headers only. It cannot verify the contents
or ownership of individual conversations.

## Quick Start

```bash
# 1. Save your current Codex login
codex-acct save seat1

# 2. Add another login (stashes seat1 safely, no 'codex logout')
codex-acct add seat2 --device-auth   # --device-auth for headless/VPS

# 3. Open interactive TUI (limits, reset timers, credits, switch/launch)
codex-acct

# 4. Run an interactive session after setting up the hook above
codex-acct auto

# 5. Non-interactive auto-failover
codex-acct exec "fix failing tests"
```

## Commands

| Command                                                             | Purpose                                               |
| ------------------------------------------------------------------- | ----------------------------------------------------- |
| `codex-acct` / `tui [--offline]`                                    | Interactive status & switcher TUI                     |
| `codex-acct status [--offline] [--json]`                            | Print account limits table (`list`, `ls`)             |
| `codex-acct doctor [--json]`                                        | Check local setup without switching accounts          |
| `codex-acct sessions [--json]`                                      | List wrapper PIDs, elapsed times and monitor roles    |
| `codex-acct save <name>`                                            | Snapshot current `~/.codex/auth.json`                 |
| `codex-acct add <name> [login args...]`                             | Stash current login, run `codex login`, save profile  |
| `codex-acct use <name>`                                             | Switch active account (daemon-safe + token sync-back) |
| `codex-acct next [--resume\|--fork]`                                | Switch to next healthiest account                     |
| `codex-acct auto [--resume] [--no-prompt] [--poll <sec>] [--force]` | Fully-auto interactive session (alias: `run`)         |
| `codex-acct exec [args...]`                                         | `codex exec` with automatic rate-limit failover       |
| `codex-acct rm <name>`                                              | Delete a saved profile                                |

## TUI Keys

`↑/↓` or `j/k` move · `Enter`/`s` switch · `a` auto-best · `c` launch · `R` resume `--last` · `r` refresh · `q` quit

## Optional Zsh Alias (`~/.zshrc`)

Auto-routes interactive `codex` and `codex exec` through `codex-acct` when installed and profiles exist, while keeping admin commands (`login`, `mcp`, `--version`, etc.) untouched:

```zsh
if (( $+commands[codex-acct] )); then
  _codex() {
    local pdir="${CODEX_ACCT_STORE:-$HOME/.codex-accounts}/profiles"
    local -a saved=("$pdir"/*/auth.json(N))
    saved=("${(@)saved:#*/_unsaved_*/auth.json}")
    (( ${#saved} == 0 )) && { command codex "$@"; return; }
    case "${1:-}" in
      login|logout|mcp|plugin|app-server|remote-control|completion|update|doctor|sandbox|debug|migrate-rollouts|migrate-nfs-db|features|help|-h|--help|-V|--version)
        command codex "$@" ;;
      exec|e) shift; codex-acct exec "$@" ;;
      *) codex-acct auto -- "$@" ;;
    esac
  }
  alias codex='_codex'
fi
```

## Account safety

- Reselecting an active login updates its saved copy while leaving the live
  file, running daemon and cooldown alone. Matching requires the workspace
  and member to agree. When both records lack a member ID, matching requires
  the same workspace and email. Conflicting email addresses prevent a match.
- If a live login is unknown, `auto` and `exec` ask you to save it or select
  a registered profile. An explicit switch backs up an untracked login in
  `$CODEX_ACCT_STORE/backups/` (default `~/.codex-accounts/backups/`).
  Backups contain login credentials. New and legacy `_unsaved_*` entries are
  excluded from selection and usage checks. You can remove a backup with
  `codex-acct rm <exact-backup-name>`.
- Multiple wrapped sessions can use the same login. Account changes,
  including automatic switches, are blocked while another wrapped session
  uses the same Codex home. Close the other session before switching.
  This guard coordinates local `codex-acct` processes only. Plain Codex,
  desktop apps and other tools can still change the login independently.
  If the wrapper detects a changed identity during recovery, it stops.

## History and recovery

The wrapper never edits Codex's SQLite databases, active transcripts or archives.
Older versions changed local ownership fields. This update leaves existing data
as it finds it and cannot reconstruct previously overwritten ownership.

- For interactive recovery, the hook identifies the chat. You can also explicitly
  select a known thread with `codex-acct auto -- resume <UUID>`.
- For `exec`, the wrapper reads the session ID from Codex's startup header or
  the first `thread.started` event in JSON mode.
- Automatic retries use that UUID. If it is missing or ambiguous, the wrapper
  stops before switching. It never guesses the latest chat. Explicit commands
  such as `next --resume` and `auto --resume` still request Codex's latest chat.
- Recovery keeps supported launch options, including the working directory,
  model, profile, sandbox, approval policy, configuration overrides and JSON
  output. The original prompt and images are omitted. Unsupported options
  such as creating a new worktree require manual recovery.
- Only use profiles authorized to receive the same project context. Resuming
  sends context under the selected login. If Codex refuses a resume, return to
  the original account or start a fresh chat with a summary you have reviewed.
  The wrapper never automatically forks a rejected conversation.

## Notes

- **Shared history & token safety:** Keeps one `~/.codex` directory, stops/restarts `codex app-server daemon` on switch, and syncs refreshed OAuth tokens back before swapping.
- **Single-session recovery** applies when only one wrapped session is active. On a confirmed limit the wrapper stops the child, marks the profile in cooldown and checks for a healthy fallback. With a verified session ID it requests a native resume on that profile. Use `--no-prompt` to omit the continuation prompt.
- **Limit detection:** Recognizes usage-limit, rate-limit, and workspace credit-exhausted responses (`rate_limit_reached_type`, e.g. `workspace_member_credits_depleted`) from both the usage API and Codex output.
- **All accounts limited:** Stops cleanly (exit code 0), rings terminal bell (and `notify-send` if available), and prints the earliest reset time. It does not wait or loop.
- **Enterprise privacy:** Keep all seats within the same Enterprise org, and avoid running two different accounts concurrently in the same `~/.codex` folder.
