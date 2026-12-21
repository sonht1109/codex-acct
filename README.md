# codex-acct

Zero-dependency Node.js multi-account switcher, live limit TUI, and auto-failover wrapper for **Codex CLI** (ChatGPT OAuth) with one shared `~/.codex` session history.

## Requirements
- Node.js >= 20
- Codex CLI (`codex` in `PATH`)
- Linux `script` (`util-linux`, optional for live interactive PTY failover)

## Install
```bash
git clone git@github.com:sonht1109/codex-acct.git
cd codex-acct
npm run install-bin   # symlinks ~/.local/bin/codex-acct
```

## Quick Start
```bash
# 1. Save your current Codex login
codex-acct save seat1

# 2. Add another login (stashes seat1 safely, no 'codex logout')
codex-acct add seat2 --device-auth   # --device-auth for headless/VPS

# 3. Open interactive TUI (limits, reset timers, credits, switch/launch)
codex-acct

# 4. Run a fully-auto interactive session (picks best seat + auto-switches mid-session)
codex-acct auto

# 5. Non-interactive auto-failover
codex-acct exec "fix failing tests"
```

## Commands
| Command | Purpose |
|---|---|
| `codex-acct` / `tui [--offline]` | Interactive status & switcher TUI |
| `codex-acct status [--offline] [--json]` | Print account limits table (`list`, `ls`) |
| `codex-acct save <name>` | Snapshot current `~/.codex/auth.json` |
| `codex-acct add <name> [login args...]` | Stash current login, run `codex login`, save profile |
| `codex-acct use <name>` | Switch active account (daemon-safe + token sync-back) |
| `codex-acct next [--resume\|--fork]` | Switch to next healthiest account |
| `codex-acct auto [--resume] [--no-prompt] [--poll <sec>] [--force]` | Fully-auto interactive session (alias: `run`) |
| `codex-acct exec [args...]` | `codex exec` with automatic rate-limit failover |
| `codex-acct rm <name>` | Delete a saved profile |

## TUI Keys
`↑/↓` or `j/k` move · `Enter`/`s` switch · `a` auto-best · `c` launch · `R` resume `--last` · `r` refresh · `q` quit

## Optional Zsh Alias (`~/.zshrc`)
Auto-routes interactive `codex` and `codex exec` through `codex-acct` when installed and profiles exist, while keeping admin commands (`login`, `mcp`, `--version`, etc.) untouched:

```zsh
if (( $+commands[codex-acct] )); then
  _codex() {
    local pdir="${CODEX_ACCT_STORE:-$HOME/.codex-accounts}/profiles"
    local -a saved=("$pdir"/*/auth.json(N))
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

## Notes
- **Shared history & token safety:** Keeps one `~/.codex` directory, stops/restarts `codex app-server daemon` on switch, and syncs refreshed OAuth tokens back before swapping.
- **All accounts limited:** Stops immediately (no loop), rings terminal bell (and `notify-send` if available), and prints the earliest reset time.
- **Enterprise privacy:** Keep all seats within the same Enterprise org, and avoid running two different accounts concurrently in the same `~/.codex` folder.
