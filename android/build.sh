#!/bin/sh
# Builds SMCKeepAwake.apk. Needs JDK 17 and the Android SDK:
#   BUILD_TOOLS=/path/build-tools/34 ANDROID_JAR=/path/android-28/android.jar ./build.sh
# Keep keystore.jks: Android only installs an update signed with the same key.
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
[ -f keystore.jks ] || keytool -genkeypair -keystore keystore.jks -storepass android -keypass android \
  -alias app -keyalg RSA -keysize 2048 -validity 10000 -dname CN=SMCKeepAwake
"$BUILD_TOOLS/aapt2" link -I "$ANDROID_JAR" --manifest AndroidManifest.xml -o "$out/base.apk"
javac -Xlint:-options -source 8 -target 8 -classpath "$ANDROID_JAR:$BUILD_TOOLS/core-lambda-stubs.jar" \
  -d "$out/classes" src/com/smc/keepawake/*.java
"$BUILD_TOOLS/d8" --min-api 26 --lib "$ANDROID_JAR" --output "$out" $(find "$out/classes" -name '*.class')
(cd "$out" && zip -q base.apk classes.dex)
"$BUILD_TOOLS/zipalign" -f 4 "$out/base.apk" "$out/aligned.apk"
"$BUILD_TOOLS/apksigner" sign --ks keystore.jks --ks-pass pass:android --v4-signing-enabled false \
  --out SMCKeepAwake.apk "$out/aligned.apk"
rm -rf "$out"
