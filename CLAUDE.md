# Pllay (memo diary) — Project Rules
Live at **https://memo.kappy.app** (not memo-diary.kappy.app). App name shown to users is **Pllay** (renamed from Memo Diary in v1.5.0). Repo, Worker, D1 and domain names stay `memo-diary`.

## Versioning (every change)
Version is `VERSION` / `VERSION_DATE` at the top of the script in `public/index.html` (shown in Settings and the sidebar footer).
Patch = fix/tweak, minor = new feature. Update the date (YYYY/MM/DD) each time.

**Current: v1.13.0 — 2026/12/13**

## Code map
```
public/index.html      THE app: HTML + CSS + JS, no build step
public/vendor/qrcode.js  qrcode-generator 2.0.4 (MIT), global `qrcode` — Authy setup QR
public/vendor/editor.js  bundled Tiptap v2 + tiptap-markdown (window.MemoEditor) — rebuild with tools/build-editor.sh
src/index.js           Worker: /api/* on D1 (binding DB), sessions via Google sign-in or authenticator code (TOTP, `totpLogin`, 5 fails → 15 min lock, no code replay); schema auto-created
server.py              local Gemini-compatible AI server → Devin (`devin -p`) or Claude Code (`claude -p`); `--engine devin|claude --model X [--lock]`; the app may pick per request via headers X-Memo-Engine / X-Memo-Model (stdlib only)
dev/server.mjs         local dev server (node:sqlite as D1, dev login)
tools/editor-entry.js  source of the editor bundle (Tab keys, Mod-Enter, replaceText)
desktop/               Mac app (Electron) loading memo.kappy.app — see desktop/README.md; main.js (menu, pllay:// handoff, runs `claude -p` / `devin -p` itself via IPC `pllay:ai` — port of server.py's flatten_prompt/extract_json; login-shell PATH; empty model → haiku), preload.js (window.pllayDesktop: ai, aiInfo, onAiChanged, openLogin, onAuth), build via .github/workflows/desktop-mac.yml (macos runner → dmg/zip, ad-hoc signed)
public/expressions.json  built-in idioms, compact rows [idiom, ko, en, category, level, example, example_ko, [[more_ex, ko]…]?]
tools/build-expressions.py  builds it from tools/expressions/*.json (import format) + *.txt (idiom|ko|en|cat|level|ex|ex_ko)
```

## index.html script sections (grep `// ---------- name`)
constants (FONTS, LOOK0) · appearance (`applyLook`, per-device in localStorage `md:look`; CSS sizes are rem so `--ui-size` scales the UI, `--ed-font`/`--ed-size` the editor) · api · toast & dialogs · dates & text · sign-in · data · app · panels (left list / right AI / phone screens) ·
tabs (lists; mode memo|journal) · note list · open/new/delete note · saving (debounced PUT + localStorage `md:pending:<id>`) ·
sign-in (`DESKTOP` = window.pllayDesktop: Google button opens the browser at /?desktop-login=<state>; browser side `desktopHandoff` → /api/auth/handoff one-time code → pllay://auth?code&state; app → /api/auth/redeem) · selection popup · AI engines (`checkLocal` every 30 s, `engineNow`, `renderStatus` → `.aistatus` pills in the status bar/sidebar footer; `aiGenerate`: local server when up, else Gemini; `aiJson`) (`localEngine` auto|devin|claude + `localModel` settings → `localHeaders`, `localLabel`; `ENG.health` from /health; in the Mac app `MACAI`: `checkLocal` uses `DESKTOP.aiInfo`, `aiGenerate` calls `DESKTOP.ai` instead of server.py, status 'Mac · …', Settings hides URL/command and shows 'App default') · sentence suggestions (`SUGGEST_SYSTEM`) ·
ask AI (`#askForm` under the Suggestions list, `💬 Ask` in the selection popup; cards `type:'ask'` with `turns`, follow-ups up to 10, stored like suggestion cards; `ASK_SYSTEM`; `liftSheet` keeps the phone sheet above the keyboard) · journal coach (`COACH_SYSTEM`, `coachTurn`, `ENTRY_SYSTEM`, `coachCompose`) · settings · authenticator app (`renderTotpState`, `totpSetup`) · resizable panels (`initResizers`, localStorage `md:panelW`, double-click resets) · phone AI bottom sheet (half by default, `setSheetFull`; drag handle up = full, down = close) · settings = tabs Appearance | AI | Account (localStorage `md:stTab`) with `.stcard` groups; AI tab: Terminal AI first, then Gemini (Test next to the key); apply live (no Save/Done button; ✕ top-right) · dialogs = `.dlg` > `.dgrab` + `.dlgin` (scrolls); phone sheets use `dragZone` (touch anywhere on the top area — handle, title, tabs — moves the sheet after 8px; a plain tap still clicks): dialogs drag down to close, AI sheet up/down, journal coach (`.cgrab` + `.coachbar`) resizes, folds when dragged low, and drags back up from the folded bar; coach 'Finish' button = `coachCompose` · coach starts folded on every note (`coach.open`), the first question is asked only when the user opens it, and it opens at minimal height (`.mini`, `fitCoach`: latest bubble + 💡) until dragged · journal coach height (`initCoachResizer`, localStorage `md:coachH`) · `alignTitle` lines the title up with the list search box · suggestion cards are per note (`cardsHere`, saved in D1 via `syncCards`/`queueCard`/`queueRemove` — `md:aiCards` is the device copy, `md:sugQueue` unsent changes; 20 per note) and collapse (`c.min`; new card collapses older ones) · phone layout at ≤500px · right panel tabs (`setPanelTab` sug|exp|word, localStorage `md:panelTab`) · Word tab (`WD`, `searchWord`, `renderWord`, recent in `md:wdRecent`; `GET /api/dict` in src/index.js: Hangul → Naver Korean-English (unofficial API), English → Word Story's `/api/lookup` via the `WORDSTORY` service binding); one ⋯ button `#panelMenu` → `sugMenu` (Trash at the bottom) or `expMenu` (Quiz, Import, format help with copy) · Expression (`EXP`, `loadExpressions`, `mergeExpressions` built-in + imported keyed by `expKey(idiom)`, `renderExp`, `moreExamples` → saved in the D1 imported list as `more_example: [{example, example_ko}]` (entry may be idiom + more_example only; `expHasData` tells real imports apart; `ensureSynced` before any PUT; old `md:exMore` migrated once), `importExpressions`/`normalizeImport` read only `items`, ignore `id`) · Expression quiz (`QZ`, `startQuiz`, `quizChoices`: 4 neighbours by index in `EXP.all` = id-2,id-1,id,id+1, nearest ids at the ends; retry until right; ‹ › + step dots move between questions (`quizGo`), skipped = wrong; results + Retry wrong; no AI) · phone selection bar docks above the keyboard (visualViewport) so iOS's Cut/Copy callout can't cover it · events

## Data (D1)
lists(id, user, name, mode, sort) · notes(id, user, list_id, title, body markdown, chat JSON, created, updated) · suggestions(id, user, note_id, json, ts) · settings(user, json) · expressions(user, json = imported idiom list, updated) · sessions · handoff(code, sub, …, expires — 2 min, one use) · totp(user, email, secret, enabled, last_step, fails, locked_until)
Colors are stored in the markdown as `<span style="color: …">`.

UI text is English. AI explanation language is the `explainLang` setting (English/Korean).
