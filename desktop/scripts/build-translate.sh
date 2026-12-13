#!/bin/bash
# Compile translate/main.swift → bin/pllay-translate (universal: Apple Silicon + Intel).
# Needs a Mac with the macOS 26 SDK (Xcode 26 or its Command Line Tools). Without it the app is still built;
# translation in the app then uses Gemini.
cd "$(dirname "$0")/.." || exit 1
mkdir -p bin
rm -f bin/pllay-translate bin/pllay-translate-*
skip() { echo "WARNING: Apple Translation helper NOT built ($1). The app will translate with Gemini." >&2; rm -f bin/pllay-translate-*; exit 0; }
[ "$(uname)" = Darwin ] || skip "not macOS"
command -v xcrun >/dev/null || skip "Xcode Command Line Tools are not installed"
for arch in arm64 x86_64; do
  xcrun swiftc -O -target "$arch-apple-macos13.0" translate/main.swift -o "bin/pllay-translate-$arch" || skip "swiftc failed, see above"
done
lipo -create bin/pllay-translate-arm64 bin/pllay-translate-x86_64 -output bin/pllay-translate || skip "lipo failed"
rm -f bin/pllay-translate-arm64 bin/pllay-translate-x86_64
codesign --force --sign - bin/pllay-translate
echo "built bin/pllay-translate"
