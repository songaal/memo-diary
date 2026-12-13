# Pllay

English memo & journal web app (formerly Memo Diary) — live in **memo.kappy.app** (Cloudflare Worker + D1).

- **Typora-style markdown editor**: type `# `, `- `, `**bold**`, `> `, ``` and it renders immediately. `Tab` / `Shift+Tab` nest list items or indent.
- **Text color**: select text → black / red / blue / green dots appear at the bottom-right of the selection.
- **Sentence suggestions**: select text → `⌘/Ctrl + Enter` (or ✨) → right panel shows natural/awkward/incorrect + Neutral · Casual · Formal rewrites with one-tap replace. Each note has its own list, saved to your account.
- **Translate**: the Translate tab, or select text → Translate. Apple Translation in the Mac app (macOS 26+), Gemini elsewhere.
- **Ask AI**: type a question under the Suggestions list, or select text → 💬 Ask. Answers come with examples, take follow-ups, and are saved with the note.
- **Tabs** in the left list keep separate lists. Each tab is a **Memo** or **Journal** tab.
- **Journal tabs**: the AI coach stays folded at the bottom until you open it, then interviews you about the day (most memorable thing first, then widens to other moments), gives a 💡 fix for your English answers, and **✨ 글 완성** writes the entry from the conversation.
- **Expression tab** (right panel): ~1,000 common English idioms (`be known for`, `account for` …). Search in English or Korean, filter by level, tap to open meaning + examples (✨ More examples asks the AI for new ones and saves them to your account as `more_example`). Import your own JSON (`{"items":[{idiom, meaning_ko, meaning_en, category, level, example, example_ko, more_example?: [{example, example_ko}]}]}` — `id` is ignored, `idiom` is the key, re-importing updates). Imports sync through D1. Built-in list: `python3 tools/build-expressions.py` → `public/expressions.json`.
- **Word tab** (right panel): look up a word. Korean → Naver Korean-English Dictionary; English → Merriam-Webster, through Word Story's Worker (service binding `WORDSTORY` → `word-memory`, so no extra keys).
- Sign in with Google, or with email + a 6-digit code from Authy / any authenticator app (turn it on in Settings → Sign-in).
- Left list (`⌘\`) and right panel (`⌘/`) toggle; drag their edges to resize (double-click resets). On phones: list screen ↔ note screen, AI panel as a bottom sheet.

## AI: local server first, Gemini as fallback

```bash
python3 server.py                                  # http://127.0.0.1:8765 → Devin (`devin -p "<prompt>"`)
python3 server.py --engine claude                  # Claude Code (`claude -p "<prompt>"`)
python3 server.py --engine claude --model sonnet   # pick a model (sonnet / opus / haiku …)
python3 server.py --engine devin --model <name>
python3 server.py --lock                           # ignore the engine/model chosen in the app
python3 server.py --port 8765 --timeout 180
```

One engine runs per request. Settings → AI → Terminal AI picks **Server default** (the `--engine`/`--model` above), **Devin** or **Claude**, plus a model; `/health` reports which CLIs are installed.

Follow-up questions on a card, and the journal coach, continue the same conversation (Claude `--resume`, Devin `-r`, Gemini `previous_interaction_id`); the ID is shown on the card. With Gemini, Google stores those conversations (55 days on paid tiers, 1 day on the free tier). **View Log** in the status bar shows what the CLI is doing right now.

`server.py` speaks the Gemini API format (`POST /v1beta/models/{model}:generateContent`, `GET /health`), so the app sends the same request to either.
If the server is off or fails, the app calls Gemini directly with the key in **Settings**. Standard library only, Python 3.8+.
By default it only accepts requests from memo.kappy.app, memo-diary.songaal.workers.dev and localhost (`--allow-origin` to add more).
Chrome may ask once to allow the site to access devices on your local network — allow it.

## Setup (once)

```bash
npm install
npx wrangler d1 create memo-diary        # paste the database_id into wrangler.jsonc
npx wrangler deploy                      # or connect the repo in Cloudflare Workers Builds
```

- Tables are created automatically on the first request.
- Google sign-in uses Word Story's OAuth client: add `https://memo.kappy.app` (and the workers.dev URL) to its **Authorized JavaScript origins**.
- Custom domain: Workers → memo-diary → Settings → Domains & Routes → add `memo.kappy.app`.
- Optional: set `ALLOWED_EMAILS` in `wrangler.jsonc` to limit who can sign in.

## Local development

```bash
node dev/server.mjs          # http://localhost:8787, SQLite stand-in for D1, "개발용 로그인" button
```

## Mac app

`desktop/` wraps the web app in an Electron Mac app: same account and data, Google sign-in through the browser, and it runs `claude -p` / `devin -p` itself, so the app needs no `server.py`. Build the .dmg from GitHub Actions (*Desktop (macOS)* → Run workflow), or on a Mac with `cd desktop && npm install && npm run dist`. See [desktop/README.md](desktop/README.md).
