#!/bin/sh
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../../.." && pwd)
SOURCE="$ROOT/host/link/native/host-link-darwin.m"
OUTDIR=${HOST_LINK_NATIVE_OUT:-"$ROOT/host/link/native-bin"}
ARCH=${1:-all}

if [ "$(uname -s)" != Darwin ]; then
  echo "build-darwin.sh must run on macOS with Xcode Command Line Tools" >&2
  exit 2
fi

mkdir -p "$OUTDIR"
SDK=$(xcrun --sdk macosx --show-sdk-path)

build_one() {
  target_arch=$1
  OUT="$OUTDIR/darwin-$target_arch.v5"
  xcrun clang \
    -fobjc-arc -fblocks -Os -DNDEBUG \
    -mmacosx-version-min=10.15 \
    -arch "$target_arch" \
    -isysroot "$SDK" \
    -framework Foundation \
    "$SOURCE" -o "$OUT"
  strip -x "$OUT"
  chmod 755 "$OUT"
  printf '%s  %s\n' "$(shasum -a 256 "$OUT" | awk '{print $1}')" "$OUT"
  ls -lh "$OUT"
}

case "$ARCH" in
  all)
    build_one arm64
    build_one x86_64
    ;;
  arm64|x86_64)
    build_one "$ARCH"
    ;;
  *)
    echo "unsupported Darwin architecture: $ARCH" >&2
    exit 2
    ;;
esac
