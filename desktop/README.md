# Pllay for Mac (Electron)

The Mac app opens the same web app (https://memo.kappy.app), so notes, settings and expressions are shared with the browser and the phone. The web version keeps working as before.

What the app adds:
- A real Mac window and menu bar: ⌘N new note, ⌘, Settings, the Edit menu (copy/paste), zoom, full screen. Window size and position are remembered.
- **Google sign-in through your browser.** Google blocks its sign-in popup inside apps, so *Sign in with Google in your browser* opens your default browser. After you sign in there, click **Open Pllay app** and the app signs in with a one-time code (`pllay://auth`, valid once for 2 minutes). Authy sign-in also works directly in the app.
- **Terminal AI without server.py.** The app runs `claude -p` / `devin -p` itself: no python, no port, no `--allow-origin`. It reads your login shell's PATH, so the same `claude` / `devin` as in Terminal are found.
  - Settings → AI → Terminal AI: **App default** / Devin / Claude, plus a model. With an empty model, Claude uses **haiku**.
  - Menu bar **Terminal AI**: what *App default* means (Claude Code · haiku or Devin), what ran last, and **Show AI Log**.
  - Each run goes in an empty temp folder, with no shell in between; only `devin` and `claude` can be run.
  - The browser and the iPhone still need `server.py` (a web page can't run commands); the app doesn't.
- **Apple Translation** for the Translate tab and the selection menu (on the device, macOS 26+). Download English and Korean once in System Settings → General → Language & Region → Translation Languages. If it can't run, the app says why and uses Gemini.
- It opens `memo.kappy.app` only. Brief network errors are retried; if the Mac's DNS can't find the address it retries through secure DNS (DNS-over-HTTPS). If it still can't load, an offline screen shows the reason (error code + address) and a *Try again* button.

## Install
1. Download `Pllay-<version>-arm64.dmg` (Apple Silicon) or `-x64.dmg` (Intel) from the GitHub Actions run or the release.
2. Open the dmg and drag **Pllay** to Applications.
3. The app is not signed with an Apple Developer ID, so the first time macOS says it can't verify it. Either right-click Pllay → **Open** → Open, or run once:
   ```
   xattr -cr /Applications/Pllay.app
   ```

## Build
- **On GitHub:** Actions → *Desktop (macOS)* → **Run workflow**. Download the dmg/zip from the run's artifacts. Pushing a tag `desktop-v1.0.0` also attaches them to a release.
- **On a Mac:** run `./build_mac.sh` from the repository root (Apple Silicon), or step by step:
  ```
  cd desktop
  npm install
  npm start        # run against memo.kappy.app
  npm run dev      # run against the local dev server (node dev/server.mjs → :8787)
  npm run dist     # → dist/Pllay-<version>-arm64.dmg / -x64.dmg (+ .zip)
  ```

## Files
```
main.js           window, menu, pllay:// handling, terminal AI runner (`pllay:ai` IPC; userData/config.json, ai.log)
preload.js        window.pllayDesktop → { openLogin, onAuth, retry, ai, aiInfo, translate, onAiChanged } for the web app
translate/        Swift helper for Apple Translation (scripts/build-translate.sh → bin/; needs the macOS 26 SDK)
offline.html      shown when the site can't be loaded
build/icon.png    1024px app icon (electron-builder makes the .icns)
scripts/adhoc-sign.js  ad-hoc codesign after packing (Apple Silicon needs a signature)
```
To use another server, set `PLLAY_URL` (e.g. `PLLAY_URL=http://localhost:8787 npm start`).
