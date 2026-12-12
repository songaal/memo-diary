# Pllay for Mac (Electron)

The Mac app opens the same web app (https://memo-diary.kappy.app), so notes, settings and expressions are shared with the browser and the phone. The web version keeps working as before.

What the app adds:
- A real Mac window and menu bar: ⌘N new note, ⌘, Settings, the Edit menu (copy/paste), zoom, full screen. Window size and position are remembered.
- **Google sign-in through your browser.** Google blocks its sign-in popup inside apps, so *Sign in with Google in your browser* opens your default browser. After you sign in there, click **Open Pllay app** and the app signs in with a one-time code (`pllay://auth`, valid once for 2 minutes). Authy sign-in also works directly in the app.
- **Terminal AI menu.** *Run server.py while Pllay is open* starts the bundled `server.py` with Devin or Claude Code and stops it when the app quits. The app reads your login shell's PATH, so `devin`, `claude` and `python3` are found as in Terminal. Log: Terminal AI → Show Server Log. If you already run `server.py` yourself, the app leaves it alone. The engine and model for each request are still chosen in Settings → AI.
- An offline screen with *Try again* when the server can't be reached.

## Install
1. Download `Pllay-<version>-arm64.dmg` (Apple Silicon) or `-x64.dmg` (Intel) from the GitHub Actions run or the release.
2. Open the dmg and drag **Pllay** to Applications.
3. The app is not signed with an Apple Developer ID, so the first time macOS says it can't verify it. Either right-click Pllay → **Open** → Open, or run once:
   ```
   xattr -cr /Applications/Pllay.app
   ```

## Build
- **On GitHub:** Actions → *Desktop (macOS)* → **Run workflow**. Download the dmg/zip from the run's artifacts. Pushing a tag `desktop-v1.0.0` also attaches them to a release.
- **On a Mac:**
  ```
  cd desktop
  npm install
  npm start        # run against memo-diary.kappy.app
  npm run dev      # run against the local dev server (node dev/server.mjs → :8787)
  npm run dist     # → dist/Pllay-<version>-arm64.dmg / -x64.dmg (+ .zip)
  ```

## Files
```
main.js           window, menu, pllay:// handling, server.py runner (userData/config.json, server.log)
preload.js        window.pllayDesktop → { openLogin, onAuth, retry } for the web app
offline.html      shown when the site can't be loaded
build/icon.png    1024px app icon (electron-builder makes the .icns)
scripts/adhoc-sign.js  ad-hoc codesign after packing (Apple Silicon needs a signature)
```
To use another server, set `PLLAY_URL` (e.g. `PLLAY_URL=http://localhost:8787 npm start`).
