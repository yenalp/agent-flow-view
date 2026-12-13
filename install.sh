#!/usr/bin/env bash
# Install agent-flow for the current user on Linux or macOS. Re-run after moving the clone.
#   ./install.sh              link the commands into ~/.local/bin and add the desktop app
#   ./install.sh --uninstall  remove what install.sh added
#   ./install.sh --dry-run    print what would change, change nothing
# Never edits shell or kitty config; prints the lines to add instead.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")" && pwd)
BIN="$HOME/.local/bin"
CMDS=(agent-flow agent-flow-app agent-flow-toggle)
APP_ID=io.github.yenalp.AgentFlow
DESKTOP="${XDG_DATA_HOME:-$HOME/.local/share}/applications/agent-flow.desktop"
OLD_DESKTOP="${XDG_DATA_HOME:-$HOME/.local/share}/applications/copilot-flow.desktop"
MAC_APP="$HOME/Applications/Agent Flow.app"
OS=$(uname -s)

mode=install
for a in "$@"; do
  case "$a" in
    --uninstall) mode=uninstall ;;
    --dry-run) DRY=1 ;;
    -h|--help) sed -n '2,6p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $a" >&2; exit 2 ;;
  esac
done
DRY=${DRY:-}

say() { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
run() { if [[ -n "$DRY" ]]; then say "  would run: $*"; else "$@"; fi; }
write() { # write <file> (content on stdin)
  if [[ -n "$DRY" ]]; then say "  would write: $1"; cat >/dev/null; else mkdir -p "$(dirname "$1")"; cat >"$1"; fi
}

# A link we own: a symlink into this clone, or a dangling one from an older install.
ours() { [[ -L "$1" ]] && { [[ ! -e "$1" ]] || [[ "$(readlink "$1")" == "$ROOT"/* ]]; }; }

link() { # link <target> <name>
  local dest="$BIN/$2"
  if [[ -e "$dest" || -L "$dest" ]] && ! ours "$dest"; then
    warn "$dest exists and isn't ours; left alone"
    return
  fi
  run ln -sfn "$1" "$dest"
}

unlink_ours() { if ours "$1"; then run rm -f "$1"; fi; }

check_node() {
  local v
  if ! v=$(node -p 'process.versions.node' 2>/dev/null); then
    warn "node not found; install Node.js 18 or newer (macOS: brew install node)"
    return
  fi
  if (( ${v%%.*} < 18 )); then warn "node $v is too old; agent-flow needs 18 or newer"; fi
}

python_for_app() { # the python that has GTK 4 + libadwaita bindings, if any
  local py
  for py in python3 /opt/homebrew/bin/python3 /usr/local/bin/python3; do
    if command -v "$py" >/dev/null 2>&1 && "$py" -c \
      "import gi; gi.require_version('Gtk', '4.0'); gi.require_version('Adw', '1'); import cairo" 2>/dev/null; then
      command -v "$py"
      return
    fi
  done
}

mac_icon() { # mac_icon <dest.icns>: render the SVG into an .icns, if a converter is around
  local tmp set png size
  tmp=$(mktemp -d)
  set="$tmp/agent-flow.iconset"
  mkdir "$set"
  png="$tmp/1024.png"
  if command -v rsvg-convert >/dev/null; then
    rsvg-convert -w 1024 -h 1024 "$ROOT/assets/agent-flow.svg" -o "$png" 2>/dev/null || true
  fi
  if [[ ! -s "$png" ]]; then
    if qlmanage -t -s 1024 -o "$tmp" "$ROOT/assets/agent-flow.svg" >/dev/null 2>&1; then
      mv "$tmp/agent-flow.svg.png" "$png" 2>/dev/null || true
    fi
  fi
  if [[ -s "$png" ]]; then
    for size in 16 32 128 256 512; do
      sips -z $size $size "$png" --out "$set/icon_${size}x${size}.png" >/dev/null
      sips -z $((size * 2)) $((size * 2)) "$png" --out "$set/icon_${size}x${size}@2x.png" >/dev/null
    done
    iconutil -c icns "$set" -o "$1" 2>/dev/null || warn "iconutil failed; the app has no icon"
  else
    warn "couldn't render the icon (brew install librsvg); the app has no icon"
  fi
  rm -rf "$tmp"
}

install_mac_app() {
  local py brew_hint="brew install gtk4 libadwaita pygobject3 adwaita-icon-theme node"
  py=$(python_for_app)
  if [[ -z "$py" ]]; then
    warn "GTK 4 / libadwaita for Python not found; the desktop app needs: $brew_hint"
    py=/opt/homebrew/bin/python3
    [[ -x "$py" ]] || py=/usr/local/bin/python3
  fi
  # GTK's button icons (enlarge, back, ticks) come from the Adwaita icon theme
  if [[ ! -d /opt/homebrew/share/icons/Adwaita && ! -d /usr/local/share/icons/Adwaita ]]; then
    warn "Adwaita icons not found; buttons may show blank icons (brew install adwaita-icon-theme)"
  fi
  say "macOS app: $MAC_APP"
  if [[ -n "$DRY" ]]; then say "  would write: $MAC_APP (launcher uses $py)"; return; fi
  rm -rf "$MAC_APP"
  mkdir -p "$MAC_APP/Contents/MacOS" "$MAC_APP/Contents/Resources"
  cat >"$MAC_APP/Contents/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Agent Flow</string>
  <key>CFBundleDisplayName</key><string>Agent Flow</string>
  <key>CFBundleIdentifier</key><string>$APP_ID</string>
  <key>CFBundleExecutable</key><string>agent-flow</string>
  <key>CFBundleIconFile</key><string>agent-flow</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>1.0</string>
  <key>LSMinimumSystemVersion</key><string>12.0</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
PLIST
  # Finder starts apps in / with a bare PATH: run from home, with Homebrew's python
  cat >"$MAC_APP/Contents/MacOS/agent-flow" <<LAUNCH
#!/bin/bash
cd "\$HOME" || exit 1
export PATH="/opt/homebrew/bin:/usr/local/bin:\$PATH"
exec "$py" "$ROOT/bin/agent-flow-app" "\$@"
LAUNCH
  chmod +x "$MAC_APP/Contents/MacOS/agent-flow"
  mac_icon "$MAC_APP/Contents/Resources/agent-flow.icns"
  local lsregister=/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister
  if [[ -x "$lsregister" ]]; then "$lsregister" -f "$MAC_APP" >/dev/null 2>&1 || true; fi
}

install_linux_app() {
  if [[ -z "$(python_for_app)" ]]; then
    warn "GTK 4 / libadwaita for Python not found; the desktop app needs gtk4, libadwaita and PyGObject"
    warn "  (Arch: pacman -S gtk4 libadwaita python-gobject python-cairo; Debian/Ubuntu: apt install gir1.2-adw-1 python3-gi python3-gi-cairo)"
  fi
  say "desktop entry: $DESKTOP"
  write "$DESKTOP" <<DESK
[Desktop Entry]
Type=Application
Name=Agent Flow
Comment=Live flow view of a GitHub Copilot CLI or Claude Code session
Exec=$BIN/agent-flow-app
Icon=$ROOT/assets/agent-flow.svg
Terminal=false
Categories=Development;Utility;
StartupNotify=true
StartupWMClass=$APP_ID
DESK
  # the hand-made entry from before the rename would show a second, broken menu item
  if [[ -f "$OLD_DESKTOP" ]] && grep -q 'copilot-flow-app' "$OLD_DESKTOP"; then run rm -f "$OLD_DESKTOP"; fi
  if command -v update-desktop-database >/dev/null; then run update-desktop-database -q "$(dirname "$DESKTOP")" || true; fi
}

kitty_hint() {
  # shellcheck disable=SC2016  # printed literally for kitty to expand
  local sock='${XDG_RUNTIME_DIR}/kitty-{kitty_pid}.sock'
  [[ $OS == Darwin ]] && sock='/tmp/kitty-{kitty_pid}.sock'
  cat <<KITTY

Add to ~/.config/kitty/kitty.conf (then restart kitty), replacing any copilot-flow lines:
  allow_remote_control socket-only
  listen_on unix:$sock
  map ctrl+alt+backslash launch --type=background --cwd=current $BIN/agent-flow-toggle
  map ctrl+alt+g         launch --type=background --cwd=current $BIN/agent-flow-app --toggle
KITTY
}

if [[ $mode == uninstall ]]; then
  for c in "${CMDS[@]}" copilot-flow copilot-flow-app copilot-flow-toggle; do unlink_ours "$BIN/$c"; done
  if [[ -f "$DESKTOP" ]]; then run rm -f "$DESKTOP"; fi
  if [[ -d "$MAC_APP" ]]; then run rm -rf "$MAC_APP"; fi
  say "Removed agent-flow links and app entries. Settings stay in ~/.config/agent-flow."
  exit 0
fi

case "$OS" in Linux|Darwin) ;; *) warn "untested system: $OS" ;; esac
check_node
run mkdir -p "$BIN"
for c in "${CMDS[@]}"; do
  link "$ROOT/bin/$c" "$c"
  link "$ROOT/bin/$c" "${c/agent-flow/copilot-flow}" # old names, so existing shortcuts keep working
done
say "commands: ${CMDS[*]} in $BIN (copilot-flow* still work for now)"

if [[ $OS == Darwin ]]; then install_mac_app; else install_linux_app; fi

case ":$PATH:" in
  *":$BIN:"*) ;;
  *) say ""; say "$BIN isn't on your PATH. Add to your shell profile:"; say "  export PATH=\"\$HOME/.local/bin:\$PATH\"" ;;
esac
kitty_hint
