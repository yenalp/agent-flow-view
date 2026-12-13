# agent-flow-view

Live flow view of GitHub Copilot CLI and Claude Code sessions: agents, tools, folders and web calls,
as a kitty pane or a GTK desktop app. Runs on Linux and macOS. It only reads the tools' session logs
and never writes to them or sends anything anywhere.

## Install
Needs Node.js 18+. The desktop app also needs GTK 4 + libadwaita for Python:
- **Arch:** `pacman -S nodejs gtk4 libadwaita python-gobject python-cairo` (plus `wmctrl xdotool` for Pin on X11)
- **Debian/Ubuntu:** `apt install nodejs gir1.2-adw-1 python3-gi python3-gi-cairo`
- **macOS:** `brew install node gtk4 libadwaita pygobject3 adwaita-icon-theme` (optionally `librsvg` for the app icon)

Then, from the clone (it can live anywhere; re-run after moving it):

    ./install.sh              # links agent-flow* into ~/.local/bin, adds the app to the menu / ~/Applications
    ./install.sh --dry-run    # show what it would do
    ./install.sh --uninstall

It prints the kitty.conf lines to add (remote control socket and the two shortcuts) rather than editing
your config. The old `copilot-flow*` command names are kept as links for now, so existing shortcuts still work.

### macOS notes
- `install.sh` builds `~/Applications/Agent Flow.app` (Spotlight, Launchpad). While it runs, the Dock shows
  it as Python, because the bundle starts Homebrew's Python.
- In kitty, `ctrl+alt` is `ctrl+option`. Use `listen_on unix:/tmp/kitty-{kitty_pid}.sock` (no `XDG_RUNTIME_DIR` on macOS).
- **Pin on top** and remembering the window position are Linux/X11 only; the window size is remembered.
- There is no D-Bus on stock macOS, so the app keeps itself to one window through a socket instead
  (`agent-flow-app.sock` in GLib's runtime folder); `--toggle` works the same.

## What it shows
Two views of the same live data:
- **Grid of all open sessions** (where both views start when 2+ sessions are open):
  - App: the window is split into a live, scaled-down flow diagram per session, laid out to keep them as large
    as possible. They stay interactive (hover for details, click a command to copy it). Each tile's header shows
    the session and its status (amber border = waiting for you); its ⤢ button, a double-click on the header, or the
    tile's number `1`-`9` enlarges it. **All sessions** / `Esc` / `o` goes back.
  - Terminal pane: one text card per session with status, agents, running command and a 5-minute sparkline;
    `1`-`9` opens one, `o` goes back.
- **Desktop app** (`agent-flow-app`, GTK 4): flow diagram You → Copilot → agents → folders with
  animated dashed connectors, activity chart, session/tool stats. `ctrl+alt+g` in kitty toggles it;
  also in the app menu as "Agent Flow". Hover anything for details; click a command to copy it.
  Buttons: Sessions (pick which open session to show), Clear, Requests, Stats, Pin on top (Linux).
  Window size (and on X11 position/pin) is remembered in `~/.config/agent-flow/app.json`.
- **Web calls** show as cyan globes (web_fetch, web_search, GitHub MCP, and commands that use a
  network tool with a URL; hosts guessed from e.g. `git push`/`npm install` are marked "guessed").
- **Folders outside the repo** (outside the git root, or the session folder if there is no repo)
  are red with an "OUTSIDE REPO" tab; deeper folders inside the repo stay normal.
- Folders and globes show only what was touched since your last prompt; **Clear** (`c`) empties them.
- **Requests** (app only): live list of every model request and tool call, newest first, with who sent it, what for
  and how long it took. Click a row for detail; scroll for older ones. `~` marks an estimated time. Likely secrets
  are masked in this list (`src/redact.js`, best effort), but not in the rest of the window.
- **Terminal pane** (`agent-flow`): the same, drawn in text, for a kitty split (`ctrl+alt+|`).

The app reads `agent-flow --stream` (JSON snapshots), so the adapter stays the single place
that knows Copilot's format.

Live flow view of a GitHub Copilot CLI session, for a kitty split next to `copilot`.
Top: the session and its subagents, with animated edges. Bottom: the folders touched this
session, with running commands. Zero dependencies (Node built-ins only). It only reads
`~/.copilot/session-state/<id>/events.jsonl` and never writes to or sends anything.

- **Toggle:** `ctrl+alt+|` in kitty (see `~/.config/kitty/kitty.conf`), or run `agent-flow` in any pane.
- **Keys:** `o` grid ↔ detail, `1`-`9` open a session from the grid, `s` cycles sessions (and pins the choice), `q` quits.
- **Panels:** Flow (session + agents, each agent in its own colour), Activity (braille chart of tool calls over 5 min, coloured by agent), Tools (usage bars), Session (counters), Folders.
- **Status colours:** orange = main session, each subagent its own colour while running, **amber (pulsing) = waiting for your approval or answer**,
  green ✓ = done (fades after 5 s), red ✗ = failed or aborted (stays until your next prompt).
- **`~$ cmd`:** the folder was guessed from a leading `cd`, because Copilot only logs the session folder.

## Which session it follows
Exact folder match, then a parent or child folder, then the most recent open session (footer shows
"(other folder)"). It switches automatically when a newer session starts in the same folder.

Only **open** sessions are offered: ones whose Copilot or Claude Code process is still running
(read from `/proc` on Linux, `ps` on macOS; see `src/proc.js`).
When the one on screen closes, the view moves to another open session, or waits for one.
`--all` also offers sessions closed in the last 24 hours.

## When Copilot changes its log format
`src/adapter-copilot.js` is the only file that knows Copilot's event names. An amber footer
`⚠ … unrecognised event types` means it needs updating: run `agent-flow --dump-unknown`,
map or ignore the new types, then `node --test`. Note that `--dump-unknown` samples are raw log
lines and may include prompts.

## Layout
    bin/agent-flow           entry (symlinked into ~/.local/bin)
    bin/agent-flow-toggle    kitty hotkey: open/close the split via the remote-control socket
    bin/agent-flow-app       GTK 4 desktop app (Python, Cairo drawing)
    src/adapter-copilot.js   Copilot events -> generic events
    src/adapter-claude.js    Claude Code events -> generic events
    src/state.js             generic events -> current state (pure)
    src/feed.js              generic events -> request feed rows (pure)
    src/redact.js            masks likely secrets in the feed
    src/render.js            state -> truecolor frame (pure)
    src/sessions.js          session discovery + incremental tail
    src/proc.js              is a session's process still running (Linux /proc, macOS ps)
    src/app.js               CLI, picking, full-screen loop, --stream
    src/snapshot.js          state -> JSON for the desktop app
    assets/agent-flow.svg    app icon
    install.sh               per-user install for Linux and macOS
    test/                    node --test with a scrubbed synthetic fixture; app-smoke.py for the GTK app

## Uninstall
    ./install.sh --uninstall
    rm -rf ~/.config/agent-flow      # saved window settings
and remove the `ctrl+alt+backslash` and `ctrl+alt+g` map lines from kitty.conf.

## What counts as an internet call

Only calls that actually happened are drawn:

- **GitHub Copilot API cloud** (above the Copilot card): every model request goes over the internet from
  the CLI to GitHub, which relays it to the model. The edge flows from `assistant.turn_start` (request sent)
  until `assistant.message` (reply logged with an `msg_…` id). Pips on the cloud show which agents have a
  request in flight. Durations and tokens come from `session.usage_record`. Helper models
  (`model.model_call_*`) are counted in the tooltip.
- **Globes**: a tool call's host is shown only once the call is known to have run. That means it was approved,
  it got no approval prompt within 1.5 s, or it finished without being denied. Denied or cancelled calls never appear.
- Hosts come from URLs in `web_fetch`, `web_search`, GitHub MCP tools and commands. Hosts are also inferred for
  commands that always contact a server: `gh`, `git push/pull/fetch/clone` (host taken from the repo's
  `origin` remote), `aws`, and `docker/podman pull/push/login`.
  Package installs (`npm`, `npx`, `pip`) are not shown, because they may be served from a local cache.

## Claude Code

The same views also follow Claude Code sessions. Nothing extra to install, and the same keys work
(`ctrl+alt+g` app, `ctrl+alt+|` pane). Sessions from both tools are listed together.
The one running in this folder that was active most recently is shown, and `s` cycles through all of them.

- Read-only sources: `~/.claude/sessions/<pid>.json` (running sessions), `~/.claude/projects/<folder>/<id>.jsonl`
  and `<id>/subagents/agent-*.jsonl` (subagents). All Claude-specific parsing is in `src/adapter-claude.js`.
- Cloud: **Anthropic API**. Requests come from `api-request` records and replies come from assistant records
  (`requestRef`). Claude Code writes the request record only when the reply arrives, so a request is
  shown in flight from the moment it is certain to have been sent: after your prompt, or after the last tool
  result of a reply. The real send time replaces this when it arrives.
- Globes: Claude Code does not log when an approval prompt is on screen. A tool call therefore counts as an
  internet call only once its result shows it ran (approved, not denied). Remote claude.ai connectors
  (`mcp__claude_ai_*`) count as internet calls. Local MCP servers do not.
- Outside-repo is measured from the folder the session was started in. `cd` inside Bash moves the
  shell, but it doesn't move the session.
