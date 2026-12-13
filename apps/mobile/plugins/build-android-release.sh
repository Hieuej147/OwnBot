#!/usr/bin/env bash
set +x
set -euo pipefail

required=(OWNBOT_ANDROID_KEYSTORE OWNBOT_ANDROID_STORE_PASSWORD OWNBOT_ANDROID_KEY_ALIAS OWNBOT_ANDROID_KEY_PASSWORD)
missing=()
for name in "${required[@]}"; do
  if [[ -z ${!name:-} ]]; then missing+=("$name"); fi
done
if (( ${#missing[@]} )); then
  printf 'Missing release signing setting: %s\n' "${missing[@]}" >&2
  exit 1
fi
if [[ $OWNBOT_ANDROID_KEYSTORE != /* || ! -f $OWNBOT_ANDROID_KEYSTORE ]]; then
  printf 'OWNBOT_ANDROID_KEYSTORE must be an absolute path to a keystore file.\n' >&2
  exit 1
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
export CI=1 EXPO_OFFLINE=1 EXPO_NO_TELEMETRY=1 EXPO_NO_DOTENV=1 npm_config_offline=true
unset DEBUG EXPO_DEBUG
mkdir -p .expo
log=$PWD/.expo/android-release.log

template=$PWD/node_modules/expo/template.tgz
if [[ ! -f $template ]]; then
  printf 'The installed Expo package must include its offline prebuild template.\n' >&2
  exit 1
fi

if ! env -u OWNBOT_ANDROID_STORE_PASSWORD -u OWNBOT_ANDROID_KEY_PASSWORD \
  pnpm exec expo prebuild --platform android --no-install --skip-dependency-update react,react-native,expo --template "$template" >"$log" 2>&1; then
  printf 'Offline Android prebuild failed. See %s\n' "$log" >&2
  exit 1
fi
distribution=$(sed -nE 's@^distributionUrl=.*gradle-([0-9.]+)-bin\.zip$@\1@p' android/gradle/wrapper/gradle-wrapper.properties)
gradle_home=${GRADLE_USER_HOME:-"$HOME/.gradle"}
gradle_bin=${OWNBOT_ANDROID_GRADLE:-}
if [[ -z $gradle_bin && -n $distribution ]]; then
  for candidate in "$gradle_home/wrapper/dists/gradle-$distribution-bin/"*/"gradle-$distribution/bin/gradle"; do
    if [[ -x $candidate ]]; then gradle_bin=$candidate; break; fi
  done
fi
if [[ $gradle_bin != /* || ! -x $gradle_bin ]]; then
  printf 'Set OWNBOT_ANDROID_GRADLE to the absolute path of the installed Gradle launcher for the Expo template.\n' >&2
  exit 1
fi

offline=(--offline)
if [[ ${1:-} == --online ]]; then offline=(); fi
if ! (cd android && "$gradle_bin" "${offline[@]}" --no-daemon --console=plain :app:assembleRelease \
  -Pandroid.builder.sdkDownload=false -PreactNativeArchitectures=arm64-v8a) >"$log" 2>&1; then
  printf 'Signed Android build failed. See %s\n' "$log" >&2
  exit 1
fi
apk=android/app/build/outputs/apk/release/app-release.apk
if [[ ! -f $apk ]]; then
  printf 'The signed APK was not produced.\n' >&2
  exit 1
fi
printf 'Signed arm64 APK: apps/mobile/%s\n' "$apk"
