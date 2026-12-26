#!/bin/sh
# Builds SMCSignals.apk. Needs JDK 17 and the Android SDK:
#   BUILD_TOOLS=/path/build-tools/34.0.0 ANDROID_JAR=/path/platforms/android-34/android.jar ./build.sh
# signing.jks signs every build, so a new APK installs as an update. Do not replace it.
set -eu
cd "$(dirname "$0")"
out=$(mktemp -d)
# The screens go inside the APK. public/ and mt5.html are shared with the website, so a
# change there (such as the major structure labels or the pullback zone label) reaches phones only after a new APK build: run the "Build APK" workflow,
# or change a file in webapp/, which starts it on merge.
mkdir "$out/assets"
cp ../public/index.html ../public/app.js ../public/drawing-sync.js ../public/manual-drawings.js ../public/style.css ../public/mt5.html ../public/art.jpg ../public/logo.png "$out/assets/"
curl -fsSL https://unpkg.com/lightweight-charts@5.4.0/dist/lightweight-charts.standalone.production.js -o "$out/assets/chart.js"
"$BUILD_TOOLS/aapt2" compile --dir res -o "$out/res.zip"
"$BUILD_TOOLS/aapt2" link -I "$ANDROID_JAR" --manifest AndroidManifest.xml --java "$out/gen" \
  --version-code "${VERSION_CODE:-1}" --version-name "1.${VERSION_CODE:-1}" -A "$out/assets" -o "$out/base.apk" "$out/res.zip"
javac -Xlint:-options -source 8 -target 8 -classpath "$ANDROID_JAR:$BUILD_TOOLS/core-lambda-stubs.jar" \
  -d "$out/classes" src/com/smc/signals/*.java "$out/gen/com/smc/signals/R.java"
"$BUILD_TOOLS/d8" --min-api 26 --lib "$ANDROID_JAR" --output "$out" $(find "$out/classes" -name '*.class')
(cd "$out" && zip -q base.apk classes.dex)
"$BUILD_TOOLS/zipalign" -f 4 "$out/base.apk" "$out/aligned.apk"
"$BUILD_TOOLS/apksigner" sign --ks signing.jks --ks-pass pass:android --v4-signing-enabled false \
  --out SMCSignals.apk "$out/aligned.apk"
rm -rf "$out"
