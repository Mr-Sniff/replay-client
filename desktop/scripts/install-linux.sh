#!/usr/bin/env bash
# Install or update Replay Player on a Linux PC from the build server, over SSH.
#
#   ssh teodor@debian-server 'cat /mnt/main/dev/replay-player/desktop/scripts/install-linux.sh' | bash
#
# Installs into ~/.local/opt/replay-player, adds the `replay-player` command to ~/.local/bin and
# an app-menu entry. Afterwards:
#   replay-player            start the app (extra arguments are passed to it)
#   replay-player update     download and install the newest build
#
# Settings: REPLAY_HOST (ssh host, default teodor@debian-server), REPLAY_BUILD (path of the archive on it).
set -euo pipefail

HOST="${REPLAY_HOST:-teodor@debian-server}"
REMOTE="${REPLAY_BUILD:-/mnt/main/dev/replay-player/desktop/dist/replay-player-linux-x64.tar.gz}"
DEST="$HOME/.local/opt/replay-player"
BIN="$HOME/.local/bin"
APPS="$HOME/.local/share/applications"
ICONS="$HOME/.local/share/icons/hicolor/512x512/apps"

mkdir -p "$DEST" "$BIN" "$APPS" "$ICONS"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT

echo "Downloading Replay Player from $HOST…"
# Plain `ssh … cat` instead of scp: Tailscale SSH may close extra scp/sftp sessions.
ssh -n "$HOST" "cat '$REMOTE'" > "$tmp/replay-player.tar.gz"
tar -xzf "$tmp/replay-player.tar.gz" -C "$tmp"
src="$(find "$tmp" -mindepth 1 -maxdepth 1 -type d | head -n 1)"
[ -x "$src/replay-player" ] || { echo "The archive has no replay-player binary." >&2; exit 1; }

# Swap the whole folder so a running copy is never half-updated.
rm -rf "$DEST.new"
mv "$src" "$DEST.new"
rm -rf "$DEST.old"
[ -d "$DEST/app" ] && mv "$DEST/app" "$DEST.old"
mkdir -p "$DEST"
mv "$DEST.new" "$DEST/app"
rm -rf "$DEST.old"

# The launcher: `replay-player` starts the app, `replay-player update` reinstalls from the server.
cat > "$BIN/replay-player" <<LAUNCHER
#!/usr/bin/env bash
if [ "\${1:-}" = "update" ]; then
  exec bash -c "ssh '$HOST' 'cat /mnt/main/dev/replay-player/desktop/scripts/install-linux.sh' | REPLAY_HOST='$HOST' REPLAY_BUILD='$REMOTE' bash"
fi
exec "$DEST/app/replay-player" "\$@"
LAUNCHER
chmod +x "$BIN/replay-player"

# App-menu entry with the icon from the build server.
ssh -n "$HOST" "cat /mnt/main/dev/replay-player/desktop/build/icon.png" > "$ICONS/replay-player.png" 2>/dev/null || true
cat > "$APPS/replay-player.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=Replay Player
Comment=Navidrome music player with Replay tracking
Exec=$BIN/replay-player %U
Icon=replay-player
Terminal=false
Categories=AudioVideo;Audio;Player;
StartupWMClass=Replay Player
DESKTOP
command -v update-desktop-database >/dev/null && update-desktop-database "$APPS" >/dev/null 2>&1 || true

echo "Installed. Run: replay-player   (update later with: replay-player update)"
case ":$PATH:" in *":$BIN:"*) ;; *) echo "Note: $BIN is not on your PATH. fish: fish_add_path ~/.local/bin   bash/zsh: export PATH=\"\$HOME/.local/bin:\$PATH\"" ;; esac
