#!/bin/sh
# Rebuilds public/vendor/editor.js (Tiptap v2 + tiptap-markdown) from tools/editor-entry.js.
# Only needed when changing the editor itself; the built file is committed (no build step on deploy).
set -e
cd "$(dirname "$0")"
mkdir -p .build && cd .build
[ -f package.json ] || npm init -y >/dev/null
npm i --silent @tiptap/core@^2 @tiptap/pm@^2 @tiptap/starter-kit@^2 @tiptap/extension-text-style@^2 @tiptap/extension-color@^2 \
  @tiptap/extension-placeholder@^2 @tiptap/extension-task-list@^2 @tiptap/extension-task-item@^2 @tiptap/extension-link@^2 tiptap-markdown@^0.8 esbuild
cp ../editor-entry.js entry.js
npx esbuild entry.js --bundle --minify --format=iife --target=es2020 --outfile=../../public/vendor/editor.js
