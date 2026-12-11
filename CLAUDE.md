# Memo Diary — Project Rules

## Versioning (every change)
Version is `VERSION` / `VERSION_DATE` at the top of the script in `public/index.html` (shown in Settings and the sidebar footer).
Patch = fix/tweak, minor = new feature. Update the date (YYYY/MM/DD) each time.

**Current: v1.0.1 — 2026/12/12**

## Code map
```
public/index.html      THE app: HTML + CSS + JS, no build step
public/vendor/editor.js  bundled Tiptap v2 + tiptap-markdown (window.MemoEditor) — rebuild with tools/build-editor.sh
src/index.js           Worker: /api/* on D1 (binding DB), Google sign-in sessions; schema auto-created
server.py              local Gemini-compatible AI server → `devin -p` (stdlib only)
dev/server.mjs         local dev server (node:sqlite as D1, dev login)
tools/editor-entry.js  source of the editor bundle (Tab keys, Mod-Enter, replaceText)
```

## index.html script sections (grep `// ---------- name`)
constants · state · api · toast & dialogs · dates & text · sign-in · data · app · panels (left list / right AI / phone screens) ·
tabs (lists; mode memo|journal) · note list · open/new/delete note · saving (debounced PUT + localStorage `md:pending:<id>`) ·
selection popup · AI engines (`aiGenerate`: local server first, then Gemini; `aiJson`) · sentence suggestions (`SUGGEST_SYSTEM`) ·
journal coach (`COACH_SYSTEM`, `coachTurn`, `ENTRY_SYSTEM`, `coachCompose`) · settings · events

## Data (D1)
lists(id, user, name, mode, sort) · notes(id, user, list_id, title, body markdown, chat JSON, created, updated) · settings(user, json) · sessions
Colors are stored in the markdown as `<span style="color: …">`.
