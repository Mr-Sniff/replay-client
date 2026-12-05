#!/usr/bin/env bash
# Build the debug APK: web interface -> Capacitor sync -> Gradle.
# Needs JDK 21 and the Android SDK (defaults: ~/opt/jdk-21*, ~/opt/android-sdk).
#
# The APK version comes from git:
#   versionCode = git rev-list --count HEAD
#   versionName = 0.<count>-<short commit>
# and is passed to Gradle and to the web build (settings shows the same string).
#
# After a successful build the APK and its metadata are copied atomically into the Replay site's
# data dir (REPLAY_PUBLISH_DIR, default /mnt/main/dev/music-tracker/app/data/app) so the Android
# app can update itself through GET /api/app/android. Set REPLAY_RELEASE_NOTES to add a note.
set -euo pipefail
cd "$(dirname "$0")/../app"

VERSION_CODE="$(git rev-list --count HEAD)"
SHORT_SHA="$(git rev-parse --short HEAD)"
VERSION_NAME="0.${VERSION_CODE}-${SHORT_SHA}"
export REPLAY_APP_VERSION="$VERSION_NAME"

export JAVA_HOME="${JAVA_HOME:-$(ls -d ~/opt/jdk-21* | head -1)}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/opt/android-sdk}"
export PATH="$JAVA_HOME/bin:$PATH"
npm run build
npx cap sync android
cd android
[ -f local.properties ] || echo "sdk.dir=$ANDROID_HOME" > local.properties
./gradlew assembleDebug --no-daemon -q \
  -PreplayVersionCode="$VERSION_CODE" \
  -PreplayVersionName="$VERSION_NAME"
APK=app/build/outputs/apk/debug/app-debug.apk
ls -la "$APK"

PUBLISH_DIR="${REPLAY_PUBLISH_DIR:-/mnt/main/dev/music-tracker/app/data/app}"
PUBLISH_PARENT="$(dirname "$PUBLISH_DIR")"
if [ ! -d "$PUBLISH_PARENT" ]; then
  echo "Skipping publish: $PUBLISH_PARENT does not exist (is the Replay site checked out?)"
  exit 0
fi
mkdir -p "$PUBLISH_DIR"
cp "$APK" "$PUBLISH_DIR/replay-player.apk.tmp"
mv "$PUBLISH_DIR/replay-player.apk.tmp" "$PUBLISH_DIR/replay-player.apk"
SHA256="$(sha256sum "$PUBLISH_DIR/replay-player.apk" | awk '{print $1}')"
SIZE="$(stat -c %s "$PUBLISH_DIR/replay-player.apk")"
BUILT_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ")"
NOTES="${REPLAY_RELEASE_NOTES:-}"

node - "$PUBLISH_DIR/android.json" "$VERSION_CODE" "$VERSION_NAME" "$SHA256" "$SIZE" "$BUILT_AT" "$NOTES" <<'NODE'
const fs = require('fs');
const [file, code, name, sha, size, builtAt, notes] = process.argv.slice(2);
const data = {
  versionCode: Number(code),
  versionName: name,
  sha256: sha,
  size: Number(size),
  builtAt,
};
if (notes && notes.trim()) data.notes = notes.trim();
const tmp = file + '.tmp';
fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n');
fs.renameSync(tmp, file);
NODE

echo "Published $VERSION_NAME to $PUBLISH_DIR/replay-player.apk"
