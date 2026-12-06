#!/usr/bin/env bash
# Build the Windows NSIS installer and publish it to the Replay site.
# Needs Wine for electron-builder's Windows helpers; a portable build lives in ~/opt.
#
# The Windows version comes from git (a plain semver, so electron-updater can compare it):
#   version     = 0.<git rev-list --count HEAD>.0
#   versionName = 0.<count>-<short commit>   (shown in the app before the first check)
#
# After a successful build latest.yml, the Setup .exe and its .blockmap are copied atomically into
# the Replay site's data dir (REPLAY_WINDOWS_PUBLISH_DIR, default
# <REPLAY_PUBLISH_DIR>/windows, i.e. /mnt/main/dev/music-tracker/app/data/app/windows) so the app
# can update itself through GET /api/app/windows. The current installer and the previous one are
# kept (differential downloads); older ones are removed.
set -euo pipefail
cd "$(dirname "$0")/../desktop"

export PATH="$HOME/opt/wine-10.0-amd64-wow64/bin:$PATH"
export WINEPREFIX="$HOME/.wine-builder"
export WINEDEBUG=-all
export WINEDLLOVERRIDES="mscoree,mshtml="

VERSION_CODE="$(git rev-list --count HEAD)"
SHORT_SHA="$(git rev-parse --short HEAD)"
VERSION="0.${VERSION_CODE}.0"
VERSION_NAME="0.${VERSION_CODE}-${SHORT_SHA}"

npm run icon
npm run build:web
npx electron-builder --win nsis --x64 -p never -c.extraMetadata.version="$VERSION"

SETUP_BASENAME="Replay-Player-Setup-${VERSION}.exe"
SETUP="dist/$SETUP_BASENAME"
BLOCKMAP="$SETUP.blockmap"
LATEST="dist/latest.yml"
for file in "$SETUP" "$BLOCKMAP" "$LATEST"; do
  if [ ! -f "$file" ]; then
    echo "Missing build output: $file" >&2
    exit 1
  fi
done
ls -la "$SETUP" "$BLOCKMAP" "$LATEST"

PUBLISH_ROOT="${REPLAY_PUBLISH_DIR:-/mnt/main/dev/music-tracker/app/data/app}"
PUBLISH_DIR="${REPLAY_WINDOWS_PUBLISH_DIR:-$PUBLISH_ROOT/windows}"
if [ ! -d "$(dirname "$PUBLISH_DIR")" ]; then
  echo "Skipping publish: $(dirname "$PUBLISH_DIR") does not exist (is the Replay site checked out?)"
  exit 0
fi
mkdir -p "$PUBLISH_DIR"

cp "$SETUP" "$PUBLISH_DIR/$SETUP_BASENAME.tmp"
mv "$PUBLISH_DIR/$SETUP_BASENAME.tmp" "$PUBLISH_DIR/$SETUP_BASENAME"
cp "$BLOCKMAP" "$PUBLISH_DIR/$SETUP_BASENAME.blockmap.tmp"
mv "$PUBLISH_DIR/$SETUP_BASENAME.blockmap.tmp" "$PUBLISH_DIR/$SETUP_BASENAME.blockmap"
# latest.yml last: until it is replaced, clients keep seeing the previous (still present) build.
cp "$LATEST" "$PUBLISH_DIR/latest.yml.tmp"
mv "$PUBLISH_DIR/latest.yml.tmp" "$PUBLISH_DIR/latest.yml"

# Keep only this installer and the previous one (newest two by mtime) for differential updates.
while IFS= read -r old; do
  rm -f "$old" "$old.blockmap"
done < <(find "$PUBLISH_DIR" -maxdepth 1 -type f -name 'Replay-Player-Setup-*.exe' \
  -printf '%T@ %p\n' | sort -rn | tail -n +3 | cut -d' ' -f2-)

# Remove blockmaps whose installer was deleted (e.g. from an interrupted older run).
for map in "$PUBLISH_DIR"/Replay-Player-Setup-*.blockmap; do
  [ -e "$map" ] || continue
  [ -f "${map%.blockmap}" ] || rm -f "$map"
done

SHA256="$(sha256sum "$PUBLISH_DIR/$SETUP_BASENAME" | awk '{print $1}')"
SIZE="$(stat -c %s "$PUBLISH_DIR/$SETUP_BASENAME")"
PUBLISHED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

node - "$PUBLISH_DIR/windows.json" "$VERSION" "$VERSION_NAME" "$SETUP_BASENAME" "$SIZE" "$SHA256" "$PUBLISHED_AT" <<'NODE'
const fs = require('fs');
const [file, version, name, setup, size, sha, publishedAt] = process.argv.slice(2);
const data = {
  version,
  versionName: name,
  file: setup,
  size: Number(size),
  sha256: sha,
  publishedAt,
};
const tmp = file + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
fs.renameSync(tmp, file);
NODE

echo "Published $VERSION_NAME to $PUBLISH_DIR/$SETUP_BASENAME"
