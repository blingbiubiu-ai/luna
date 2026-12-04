#!/bin/bash
set -euo pipefail

IMAGE="${1:?Usage: test-container.sh IMAGE}"
VARIANT="${2:-general}"
case "$VARIANT" in general|developer) ;; *) echo "Invalid variant" >&2; exit 1 ;; esac
PASS=0
FAIL=0

assert_contains() {
  local label="$1" haystack="$2" needle="$3"
  if echo "$haystack" | grep -qF -- "$needle"; then
    echo "  PASS: $label"
    PASS=$((PASS + 1))
  else
    echo "  FAIL: $label — expected to find '$needle'"
    FAIL=$((FAIL + 1))
  fi
}

assert_matches() {
  local label="$1" haystack="$2" pattern="$3"
  if echo "$haystack" | grep -qE "$pattern"; then
    echo "  PASS: $label"
    PASS=$((PASS + 1))
  else
    echo "  FAIL: $label — expected to match /$pattern/"
    FAIL=$((FAIL + 1))
  fi
}

echo "=== Runner subprocess protocol ==="
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../../.." && pwd)"
EXECUTOR_DIST="$REPO_ROOT/apps/executor/dist"
if [ ! -f "$EXECUTOR_DIST/job-main.js" ]; then
  bun run --cwd "$REPO_ROOT/apps/executor" build
fi
run_job() {
  timeout 15 docker run --rm -i -e LUNA_RUNNER_HOME=/tmp -e HOME=/tmp \
    --mount "type=bind,src=$EXECUTOR_DIST,dst=/opt/luna-runtime/current,readonly" \
    --entrypoint bun "$IMAGE" /opt/luna-runtime/current/job-main.js
}
OUTPUT=$(echo '{"prompt":"hello test","runnerType":"claude"}' | run_job 2>&1) || true
assert_contains "LUNA_OUTPUT_START marker" "$OUTPUT" "---LUNA_OUTPUT_START---"
assert_contains "LUNA_OUTPUT_END marker" "$OUTPUT" "---LUNA_OUTPUT_END---"
assert_matches "JSON status field" "$OUTPUT" '"status"'

OUTPUT2=$(echo "bad-input" | run_job 2>&1) || true
assert_contains "Markers on bad input" "$OUTPUT2" "---LUNA_OUTPUT_START---"

OUTPUT3=$(timeout 10 docker run --rm --entrypoint id "$IMAGE" -u 2>&1) || true
assert_contains "Runs as UID 1000" "$OUTPUT3" "1000"

if [ "$VARIANT" = developer ]; then
echo "=== Android KMP/Kotlin Native toolchain ==="
OUTPUT6=$(timeout 30 docker run --rm --entrypoint /bin/bash "$IMAGE" -lc '
  set -e
  java -version 2>&1
  java -XshowSettings:properties -version 2>&1 | grep "sun.jnu.encoding"
  java -XshowSettings:properties -version 2>&1 | grep "java.net.preferIPv4Stack"
  git --version
  ssh -V
  sdkmanager --version
  adb version
  test -x "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/clang"
  "$ANDROID_NDK_HOME/toolchains/llvm/prebuilt/linux-x86_64/bin/clang" --version
  cmake --version
  ninja --version
  printf "ANDROID_NDK_HOME=%s\n" "$ANDROID_NDK_HOME"
' 2>&1) || true
assert_matches "JDK 17 is installed" "$OUTPUT6" 'version "17\.'
assert_contains "JVM filesystem encoding supports Unicode paths" "$OUTPUT6" "sun.jnu.encoding = UTF-8"
assert_contains "JVM and RemoteX prefer IPv4" "$OUTPUT6" "java.net.preferIPv4Stack = true"
assert_contains "Git is installed" "$OUTPUT6" "git version"
assert_contains "OpenSSH client is installed" "$OUTPUT6" "OpenSSH"
assert_contains "Android sdkmanager is installed" "$OUTPUT6" "ANDROID_NDK_HOME="
assert_contains "Android platform-tools are installed" "$OUTPUT6" "Android Debug Bridge"
assert_contains "xbrowser NDK 25 is selected" "$OUTPUT6" "ANDROID_NDK_HOME=/opt/android-sdk/ndk/25.2.9519653"
assert_contains "NDK clang is executable" "$OUTPUT6" "Android ("
assert_contains "CMake 3.22.1 is installed" "$OUTPUT6" "cmake version 3.22.1"

OUTPUT7=$(timeout 10 docker run --rm --entrypoint /bin/bash "$IMAGE" -lc '
  set -e
  test -d "$ANDROID_HOME/platforms/android-34"
  test -d "$ANDROID_HOME/build-tools/30.0.2"
  test -d "$ANDROID_HOME/build-tools/30.0.3"
  test -x "$ANDROID_HOME/ndk/25.2.9519653/toolchains/llvm/prebuilt/linux-x86_64/bin/clang"
  test "$(readlink /Users/wanghuajie/Library/Android/sdk)" = "$ANDROID_HOME"
  test -x /usr/bin/fswatch
  test -s /opt/luna-cache/gradle-wrapper/dists/gradle-7.6.3-all/pg6m5ekptetatomzxo7mz3fh/gradle-7.6.3-all.zip
  test -s /opt/luna-cache/gradle-wrapper/dists/gradle-7.6.3-1.2.3-RC9/8zl7x97lulz2onboq6o014zge/gradle-7.6.3-1.2.3-RC9.zip
  test -s /opt/luna-cache/gradle-wrapper/dists/gradle-8.2-bin/ectwm6q8tc3mcov8rkhorls2s/gradle-8.2-bin.zip
  printf "target-project-toolchains-ok\n"
' 2>&1) || true
assert_contains "xbrowser and Toutiao SDK variants are installed" "$OUTPUT7" "target-project-toolchains-ok"
assert_contains "RemoteX fswatch is installed" "$OUTPUT7" "target-project-toolchains-ok"

echo "=== Remote device tools (bdc, hdc) & CLI utilities ==="
OUTPUT8=$(timeout 30 docker run --rm --entrypoint /bin/bash "$IMAGE" -lc '
  set -e
  bdc --help >/dev/null
  hdc -v
  python3 --version
  ffmpeg -version | head -n 1
  tree --version
  vim --version | head -n 1
  zip -v | head -n 1
  unzip -v | head -n 1
  7z --help | head -n 2
  bzip2 --version 2>&1 | head -n 1
  xz --version | head -n 1
  zstd --version
  printf "device-and-cli-tools-ok\n"
' 2>&1) || true
assert_contains "OHOS hdc is installed" "$OUTPUT8" "Ver:"
assert_contains "python3 is installed" "$OUTPUT8" "Python 3."
assert_contains "ffmpeg is installed" "$OUTPUT8" "ffmpeg version"
assert_contains "bdc, hdc, python3, ffmpeg, tree, vim and archive tools are installed" "$OUTPUT8" "device-and-cli-tools-ok"

echo "=== Server-side Go toolchain & Claude CLI ==="
OUTPUT9=$(timeout 30 docker run --rm --entrypoint /bin/bash "$IMAGE" -lc '
  set -e
  claude --version
  go version
  go env GOPRIVATE
  command -v goimports >/dev/null
  golangci-lint --version
  thriftgo --version
  kitex --version
  protoc --version
  pkg-config --version
  command -v lsof strace nc ss dig >/dev/null
  printf "server-toolchain-ok\n"
' 2>&1) || true
assert_contains "Claude CLI 2.1.332 is installed" "$OUTPUT9" "2.1.332"
assert_contains "Go 1.24 is installed" "$OUTPUT9" "go1.24."
assert_contains "Go private module domain is configured" "$OUTPUT9" "code.byted.org"
assert_contains "golangci-lint is installed" "$OUTPUT9" "golangci-lint"
assert_contains "goimports, kitex, thriftgo, protoc and server debug tools are installed" "$OUTPUT9" "server-toolchain-ok"

else
OUTPUT_GENERAL=$(timeout 30 docker run --rm --entrypoint /bin/bash "$IMAGE" -lc '
  set -e
  bun --version
  node --version
  git --version
  claude --version
  codex --version
  google-chrome --version
  test ! -d /opt/android-sdk
  test -z "${ANDROID_HOME:-}"
  printf "general-tools-ok\n"
' 2>&1) || true
assert_contains "General tools available without Android SDK" "$OUTPUT_GENERAL" "general-tools-ok"
fi

echo ""
echo "=============================="
echo "Results: $PASS passed, $FAIL failed"
if [ "$FAIL" -gt 0 ]; then
  exit 1
fi
