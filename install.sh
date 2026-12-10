#!/usr/bin/env bash
# Sets up Argos for the current user: no sudo, nothing outside your home folder.
#
#   ./install.sh                  check bun and Claude Code, install dependencies, create the settings
#                                 file (asks for your name and HUB_ORIGIN) and the systemd user unit,
#                                 then print the commands that start it
#   ./install.sh --enable         ... and start it now (systemctl --user enable --now argos)
#   ./install.sh --dry-run        only print what it would do
#   ./install.sh --non-interactive [--owner NAME] [--origin https://host]
#                                 don't ask; settings left blank stay blank (edit hub.env later)
#
# Honors XDG_CONFIG_HOME: settings in $XDG_CONFIG_HOME/argos/hub.env, the unit in
# $XDG_CONFIG_HOME/systemd/user/argos.service. An existing hub.env is never overwritten.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONFIG_HOME="${XDG_CONFIG_HOME:-$HOME/.config}"
CONF_DIR="$CONFIG_HOME/argos"
ENV_FILE="$CONF_DIR/hub.env"
UNIT_DIR="$CONFIG_HOME/systemd/user"
UNIT_FILE="$UNIT_DIR/argos.service"

DRY_RUN=0 ENABLE=0 INTERACTIVE=1 OWNER="" ORIGIN=""

usage() { sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; }

while [ $# -gt 0 ]; do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --enable) ENABLE=1 ;;
    --non-interactive|-y) INTERACTIVE=0 ;;
    --owner) OWNER="${2:-}"; shift ;;
    --owner=*) OWNER="${1#*=}" ;;
    --origin) ORIGIN="${2:-}"; shift ;;
    --origin=*) ORIGIN="${1#*=}" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

say()  { printf '%s\n' "$*"; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die()  { printf 'error: %s\n' "$*" >&2; exit 1; }
# Runs a command, or prints it in --dry-run.
run() {
  if [ "$DRY_RUN" = 1 ]; then printf '[dry-run] %s\n' "$*"; else "$@"; fi
}

[ "$(id -u)" != 0 ] || die "run this as the user the hub runs as, not root (no sudo needed)."

# Asking needs a terminal; without one, behave as --non-interactive.
if [ "$INTERACTIVE" = 1 ] && ! { [ -t 0 ] || [ -r /dev/tty ]; }; then INTERACTIVE=0; fi
ask() { # ask VAR "Question" default
  local answer=""
  if [ "$INTERACTIVE" = 1 ]; then
    read -r -p "$2${3:+ [$3]}: " answer </dev/tty || answer=""
  fi
  printf -v "$1" '%s' "${answer:-$3}"
}

# ---------------------------------------------------------------- bun
BUN="$(command -v bun || true)"
[ -n "$BUN" ] || { [ -x "$HOME/.bun/bin/bun" ] && BUN="$HOME/.bun/bin/bun"; } || true
if [ -z "$BUN" ]; then
  say "Argos runs on Bun (https://bun.sh), which isn't installed for this user. Install it with:"
  say ""
  say "  curl -fsSL https://bun.sh/install | bash"
  say ""
  say "then open a new shell and run ./install.sh again."
  exit 1
fi
# mise and similar shims resolve the version per folder; the unit needs the real binary.
case "$BUN" in
  */shims/*) REAL="$("$BUN" -e 'console.log(process.execPath)' 2>/dev/null || true)"; [ -n "$REAL" ] && BUN="$REAL" ;;
esac
say "bun: $BUN ($("$BUN" --version))"

# ---------------------------------------------------------------- Claude Code (optional)
CLAUDE="$(command -v claude || true)"
[ -n "$CLAUDE" ] || { [ -x "$HOME/.local/bin/claude" ] && CLAUDE="$HOME/.local/bin/claude"; } || true
if [ -n "$CLAUDE" ]; then
  say "claude: $CLAUDE"
else
  warn "Claude Code isn't installed. The hub runs without it, but the sector leads and Builder agents"
  warn "need it: install it (https://docs.claude.com/en/docs/claude-code), run \`claude\` once to sign in,"
  warn "then restart the hub."
fi

# ---------------------------------------------------------------- dependencies
say "Installing dependencies..."
run "$BUN" install --cwd "$REPO" --frozen-lockfile

# ---------------------------------------------------------------- settings
if [ -f "$ENV_FILE" ]; then
  say "Settings: keeping $ENV_FILE"
else
  ask OWNER "Your name (the agents call you this)" "$OWNER"
  while :; do
    ask ORIGIN "Where your devices reach the hub, e.g. https://box.tailnet.ts.net" "$ORIGIN"
    if [ -z "$ORIGIN" ] || [[ "$ORIGIN" =~ ^https://[A-Za-z0-9.-]+$ ]]; then break; fi
    say "That should look like https://host (no path)."
    [ "$INTERACTIVE" = 1 ] || die "--origin must look like https://host"
    ORIGIN=""
  done
  [[ "$OWNER" != *$'\n'* ]] || die "the name must be one line"
  say "Settings: creating $ENV_FILE from .env.example"
  run mkdir -p "$CONF_DIR"
  run chmod 700 "$CONF_DIR"
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] write $ENV_FILE (mode 600) with HUB_OWNER_NAME=${OWNER:-<blank>} HUB_ORIGIN=${ORIGIN:-<example>}"
  else
    tmp="$(mktemp "$CONF_DIR/hub.env.XXXXXX")"
    chmod 600 "$tmp"
    while IFS= read -r line || [ -n "$line" ]; do
      case "$line" in
        HUB_OWNER_NAME=*) if [ -n "$OWNER" ]; then q="${OWNER//\\/\\\\}"; line="HUB_OWNER_NAME=\"${q//\"/\\\"}\""; fi ;;
        HUB_ORIGIN=*) if [ -n "$ORIGIN" ]; then line="HUB_ORIGIN=$ORIGIN"; fi ;;
      esac
      printf '%s\n' "$line"
    done <"$REPO/.env.example" >"$tmp"
    mv "$tmp" "$ENV_FILE"
  fi
  [ -n "$ORIGIN" ] || warn "HUB_ORIGIN is still the example: set it in $ENV_FILE before starting the hub."
fi

# ---------------------------------------------------------------- systemd user unit
PORT="$( { sed -n 's/^HUB_PORT=\([0-9]\{1,5\}\).*/\1/p' "$ENV_FILE" 2>/dev/null || true; } | tail -n 1)"
PORT="${PORT:-11500}"
UNIT_PATH="$(dirname "$BUN"):$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
render() {
  local line
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line//@REPO@/$REPO}"
    line="${line//@BUN@/$BUN}"
    line="${line//@ENV_FILE@/$ENV_FILE}"
    line="${line//@PATH@/$UNIT_PATH}"
    printf '%s\n' "$line"
  done <"$REPO/systemd/argos.service"
}
say "Service: writing $UNIT_FILE"
if [ "$DRY_RUN" = 1 ]; then
  say "[dry-run] the unit would be:"
  render | sed 's/^/    /'
else
  mkdir -p "$UNIT_DIR"
  if [ -f "$UNIT_FILE" ] && ! render | cmp -s - "$UNIT_FILE"; then
    cp "$UNIT_FILE" "$UNIT_FILE.bak"
    say "  (the previous one is in $UNIT_FILE.bak)"
  fi
  render >"$UNIT_FILE"
fi

# ---------------------------------------------------------------- start
START=("systemctl --user daemon-reload" "systemctl --user enable --now argos")
if [ "$ENABLE" = 1 ]; then
  command -v systemctl >/dev/null || die "systemctl isn't available here; start it with: $BUN $REPO/src/server.ts"
  run systemctl --user daemon-reload
  run systemctl --user enable --now argos
else
  say ""
  say "To start it now and at every login:"
  for c in "${START[@]}"; do say "  $c"; done
fi
say ""
say "Then:"
say "  journalctl --user -u argos -f      # its log"
say "  loginctl enable-linger \"\$USER\"     # keep it running while you're logged out (may need admin rights)"
say "  tailscale serve --bg --https=443 http://127.0.0.1:$PORT"
say "                                      # HTTPS for your devices (or use another reverse proxy)"
say "  (cd $REPO && bun run doctor)"
say "                                      # what's set up and what still needs doing"
say ""
say "Settings live in $ENV_FILE; restart after changing them: systemctl --user restart argos"
