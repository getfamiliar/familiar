#!/usr/bin/env bash
# Installer for the Soloist wrapper (systemd user service + auto-update).
#
# Usage (as a regular user, NOT as root):
#     bash install-soloist-wrapper.sh
#
# Uninstall:
#     bash install-soloist-wrapper.sh --uninstall
#
# What gets installed:
#   ~/.local/bin/soloist-wrapper                wrapper (run / update / status)
#   ~/.local/bin/soloist                        Soloist binary (downloaded)
#   ~/.config/soloist-wrapper/config            configuration (chmod 600)
#   ~/.config/systemd/user/soloist.service      start on boot
#   ~/.config/systemd/user/soloist-update.*     daily check, update every X days

set -euo pipefail

BIN_DIR="$HOME/.local/bin"
CONF_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/soloist-wrapper"
CONF_FILE="$CONF_DIR/config"
UNIT_DIR="${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user"
WRAPPER="$BIN_DIR/soloist-wrapper"

if [ "$(id -u)" -eq 0 ]; then
    echo "Please run as a regular user (the one running PipeWire/PulseAudio), not as root." >&2
    exit 1
fi

if [ "${1:-}" = "--uninstall" ]; then
    systemctl --user disable --now soloist.service soloist-update.timer 2>/dev/null || true
    rm -f "$UNIT_DIR/soloist.service" "$UNIT_DIR/soloist-update.service" "$UNIT_DIR/soloist-update.timer"
    systemctl --user daemon-reload 2>/dev/null || true
    rm -f "$WRAPPER" "$BIN_DIR/soloist"
    echo "Removed. Configuration was kept: $CONF_FILE"
    exit 0
fi

for tool in curl tar systemctl install; do
    command -v "$tool" >/dev/null || { echo "Missing: $tool" >&2; exit 1; }
done

mkdir -p "$BIN_DIR" "$CONF_DIR" "$UNIT_DIR"

# --------------------------------------------------------------------------
# 1. Wrapper script
# --------------------------------------------------------------------------
cat > "$WRAPPER" <<'WRAPPER_EOF'
#!/usr/bin/env bash
# soloist-wrapper: starts Spotify Soloist from a config file and keeps the
# binary up to date.
#
#   soloist-wrapper run               start Soloist in the foreground (for systemd)
#   soloist-wrapper update            update if the interval has elapsed
#   soloist-wrapper update --force    update now
#   soloist-wrapper status            version, last update, service status
#   soloist-wrapper post-stop         (internal, systemd ExecStopPost)

set -euo pipefail

CONF_FILE="${SOLOIST_WRAPPER_CONFIG:-${XDG_CONFIG_HOME:-$HOME/.config}/soloist-wrapper/config}"
STATE_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/soloist-wrapper"
STAMP="$STATE_DIR/last-update"
LOCK="$STATE_DIR/update.lock"
BASE_URL="https://soloist-builds.spotifycdn.com"

# Defaults, overridden by the config file
SOLOIST_API_KEY=""
SOLOIST_DEVICE_NAME="Raspberry Pi"
SOLOIST_EXTRA_ARGS=()
UPDATE_INTERVAL_DAYS=30
SOLOIST_BIN="$HOME/.local/bin/soloist"
SOLOIST_ARCH=""
SOLOIST_DOWNLOAD_URL=""

log() { echo "soloist-wrapper: $*" >&2; }
die() { log "ERROR: $*"; exit 1; }

load_config() {
    [ -r "$CONF_FILE" ] || die "Cannot read config: $CONF_FILE"
    # shellcheck disable=SC1090
    . "$CONF_FILE"
    case "$UPDATE_INTERVAL_DAYS" in
        ''|*[!0-9]*) die "UPDATE_INTERVAL_DAYS must be an integer" ;;
    esac
    mkdir -p "$STATE_DIR"
}

detect_arch() {
    if [ -n "$SOLOIST_ARCH" ]; then echo "$SOLOIST_ARCH"; return; fi
    # dpkg knows the userland (matters for a 32-bit OS on a 64-bit kernel)
    local a=""
    if command -v dpkg >/dev/null; then a="$(dpkg --print-architecture)"; fi
    case "$a" in
        arm64) echo arm64; return ;;
        armhf) echo arm32; return ;;
        amd64) echo x86_64; return ;;
    esac
    case "$(uname -m)" in
        aarch64)       echo arm64 ;;
        armv7l|armv8l) echo arm32 ;;
        x86_64)        echo x86_64 ;;
        *) die "Unknown architecture $(uname -m); set SOLOIST_ARCH in the config" ;;
    esac
}

update_due() {
    [ -x "$SOLOIST_BIN" ] || return 0
    [ -f "$STAMP" ] || return 0
    local age_days=$(( ( $(date +%s) - $(stat -c %Y "$STAMP") ) / 86400 ))
    [ "$age_days" -ge "$UPDATE_INTERVAL_DAYS" ]
}

# do_update <restart: yes|no>
do_update() {
    local restart="$1" url tmp new
    url="${SOLOIST_DOWNLOAD_URL:-$BASE_URL/soloist_release_$(detect_arch).tar.gz}"

    exec 9>"$LOCK"
    flock -n 9 || { log "Update already running"; return 0; }

    tmp="$(mktemp -d)"
    # shellcheck disable=SC2064
    trap "rm -rf '$tmp'" EXIT

    log "Downloading $url"
    curl --fail --location --silent --show-error --retry 3 --max-time 300 \
         -o "$tmp/soloist.tar.gz" "$url" || die "Download failed"
    tar -xzf "$tmp/soloist.tar.gz" -C "$tmp" || die "Archive is corrupt"

    new="$(find "$tmp" -type f -name soloist | head -n 1)"
    [ -n "$new" ] || die "No soloist binary found in the archive"
    chmod 755 "$new"
    "$new" --version >/dev/null 2>&1 || die "New binary does not run (wrong architecture?)"

    if [ -x "$SOLOIST_BIN" ] && cmp -s "$new" "$SOLOIST_BIN"; then
        log "Binary unchanged: $("$SOLOIST_BIN" --version 2>&1 | head -n 1)"
        touch "$STAMP"
        return 0
    fi

    # Replace atomically: write next to the target, then rename
    mkdir -p "$(dirname "$SOLOIST_BIN")"
    install -m 755 "$new" "$SOLOIST_BIN.new"
    mv -f "$SOLOIST_BIN.new" "$SOLOIST_BIN"
    touch "$STAMP"
    log "Installed: $("$SOLOIST_BIN" --version 2>&1 | head -n 1)"

    if [ "$restart" = yes ] && command -v systemctl >/dev/null; then
        systemctl --user try-restart soloist.service 2>/dev/null || true
    fi
}

cmd="${1:-}"
shift || true

case "$cmd" in
    run)
        load_config
        [ -n "$SOLOIST_API_KEY" ]     || die "SOLOIST_API_KEY is missing in $CONF_FILE"
        [ -n "$SOLOIST_DEVICE_NAME" ] || die "SOLOIST_DEVICE_NAME is missing in $CONF_FILE"
        [ -x "$SOLOIST_BIN" ] || do_update no
        exec "$SOLOIST_BIN" --device-name "$SOLOIST_DEVICE_NAME" \
                            --api-key "$SOLOIST_API_KEY" \
                            "${SOLOIST_EXTRA_ARGS[@]}"
        ;;
    update)
        load_config
        if [ "${1:-}" = "--force" ] || update_due; then
            do_update yes
        else
            log "No update due (interval: $UPDATE_INTERVAL_DAYS days)"
        fi
        ;;
    post-stop)
        # Soloist exits with code 10 once its build has expired. Fetch a new
        # binary right away; Restart=always takes care of the restart.
        if [ "${EXIT_STATUS:-}" = "10" ]; then
            load_config
            log "Build expired (exit code 10), downloading new binary"
            do_update no
        fi
        ;;
    status)
        load_config
        if [ -x "$SOLOIST_BIN" ]; then
            echo "Binary:       $SOLOIST_BIN"
            "$SOLOIST_BIN" --version 2>&1 | sed 's/^/              /'
        else
            echo "Binary:       missing ($SOLOIST_BIN)"
        fi
        if [ -f "$STAMP" ]; then
            echo "Last update:  $(date -d "@$(stat -c %Y "$STAMP")" '+%Y-%m-%d %H:%M')"
        else
            echo "Last update:  never"
        fi
        echo "Interval:     $UPDATE_INTERVAL_DAYS days"
        echo "Device name:  $SOLOIST_DEVICE_NAME"
        if command -v systemctl >/dev/null; then
            echo "Service:      $(systemctl --user is-active soloist.service 2>/dev/null || true)"
            echo "Update timer: $(systemctl --user is-active soloist-update.timer 2>/dev/null || true)"
        fi
        ;;
    *)
        echo "Usage: soloist-wrapper {run|update [--force]|status}" >&2
        exit 2
        ;;
esac
WRAPPER_EOF
chmod 755 "$WRAPPER"

# --------------------------------------------------------------------------
# 2. Config (an existing one is left untouched)
# --------------------------------------------------------------------------
if [ ! -f "$CONF_FILE" ]; then
    api_key="${SOLOIST_API_KEY:-}"
    device_name="${SOLOIST_DEVICE_NAME:-}"
    if [ -t 0 ]; then
        [ -n "$api_key" ]     || read -r -p "Soloist API key: " api_key
        [ -n "$device_name" ] || read -r -p "Connect device name [Raspberry Pi]: " device_name
    fi
    device_name="${device_name:-Raspberry Pi}"

    umask 077
    {
        echo "# Configuration for soloist-wrapper (sourced by bash)."
        echo "# After changes: systemctl --user restart soloist"
        echo
        echo "# API key from https://developer.spotify.com/dashboard/soloist"
        printf 'SOLOIST_API_KEY=%q\n' "$api_key"
        echo
        echo "# Name under which the device shows up in the Spotify app"
        printf 'SOLOIST_DEVICE_NAME=%q\n' "$device_name"
        echo
        echo "# Additional command-line parameters as a bash array, one element per word."
        echo "# All options: soloist --help"
        echo "# Example: SOLOIST_EXTRA_ARGS=(--pipewire-device \"bluez_output.XX_XX_XX_XX_XX_XX.1\" --ws 127.0.0.1:9090)"
        echo "SOLOIST_EXTRA_ARGS=()"
        echo
        echo "# Re-download the binary every N days (builds expire after 90 days)"
        echo "UPDATE_INTERVAL_DAYS=30"
        echo
        echo "# Optional: force architecture (arm64 | arm32 | x86_64), empty = auto-detect"
        echo "SOLOIST_ARCH=\"\""
    } > "$CONF_FILE"
    umask 022
    echo "Config created: $CONF_FILE"
else
    echo "Keeping existing config: $CONF_FILE"
fi
chmod 600 "$CONF_FILE"

# --------------------------------------------------------------------------
# 3. systemd user units
# --------------------------------------------------------------------------
cat > "$UNIT_DIR/soloist.service" <<'EOF'
[Unit]
Description=Spotify Soloist (via soloist-wrapper)
After=pipewire.service pipewire-pulse.service wireplumber.service pulseaudio.service
StartLimitIntervalSec=0

[Service]
ExecStart=%h/.local/bin/soloist-wrapper run
ExecStopPost=%h/.local/bin/soloist-wrapper post-stop
Restart=always
RestartSec=20
TimeoutStartSec=infinity
TimeoutStopSec=330

[Install]
WantedBy=default.target
EOF

cat > "$UNIT_DIR/soloist-update.service" <<'EOF'
[Unit]
Description=Update the Spotify Soloist binary (if the interval has elapsed)

[Service]
Type=oneshot
ExecStart=%h/.local/bin/soloist-wrapper update
EOF

cat > "$UNIT_DIR/soloist-update.timer" <<'EOF'
[Unit]
Description=Daily update check for Spotify Soloist

[Timer]
OnCalendar=*-*-* 04:30
RandomizedDelaySec=30min
Persistent=true

[Install]
WantedBy=timers.target
EOF

# --------------------------------------------------------------------------
# 4. Download the binary, enable linger, start the units
# --------------------------------------------------------------------------
echo "Downloading the current Soloist binary ..."
"$WRAPPER" update --force || echo "WARNING: Download failed. The service will retry on start." >&2

# Linger: user services start at boot, even without a login
if ! loginctl enable-linger "$USER" 2>/dev/null; then
    echo "Enabling linger requires root, trying sudo ..."
    sudo loginctl enable-linger "$USER"
fi

systemctl --user daemon-reload
systemctl --user enable --now soloist-update.timer
systemctl --user enable soloist.service
systemctl --user restart soloist.service

echo
"$WRAPPER" status
echo
echo "Done. Logs: journalctl --user -u soloist -f"
if ! grep -q '^SOLOIST_API_KEY=..*' "$CONF_FILE" || grep -q "^SOLOIST_API_KEY=''\$" "$CONF_FILE"; then
    echo "NOTE: API key is still missing. Add it to $CONF_FILE, then run: systemctl --user restart soloist"
fi
