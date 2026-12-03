#!/usr/bin/env bash
# Build the debug APK: web interface -> Capacitor sync -> Gradle.
# Needs JDK 21 and the Android SDK (defaults: ~/opt/jdk-21*, ~/opt/android-sdk).
set -euo pipefail
cd "$(dirname "$0")/../app"
export JAVA_HOME="${JAVA_HOME:-$(ls -d ~/opt/jdk-21* | head -1)}"
export ANDROID_HOME="${ANDROID_HOME:-$HOME/opt/android-sdk}"
export PATH="$JAVA_HOME/bin:$PATH"
npm run build
npx cap sync android
cd android
[ -f local.properties ] || echo "sdk.dir=$ANDROID_HOME" > local.properties
./gradlew assembleDebug --no-daemon -q
ls -la app/build/outputs/apk/debug/app-debug.apk
