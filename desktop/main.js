// Pllay for Mac — Electron shell around the web app (https://memo-diary.kappy.app).
// Same account and data as the web; adds a Mac window/menu, Google sign-in through the browser (pllay:// handoff),
// and can run the terminal-AI server (server.py → Devin or Claude) while the app is open.
const { app, BrowserWindow, Menu, shell, ipcMain, nativeTheme, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const { spawn, execFile } = require('child_process');

const APP_URL = (process.env.PLLAY_URL || 'https://memo-diary.kappy.app').replace(/\/+$/, '');
const ORIGIN = new URL(APP_URL).origin;
const PROTOCOL = 'pllay';
const AI_PORT = 8765;

// ---------- config (userData/config.json) ----------
const CONFIG_FILE = () => path.join(app.getPath('userData'), 'config.json');
let config = { bounds: null, maximized: false, ai: { run: false, engine: 'devin' } };
function loadConfig() { try { config = { ...config, ...JSON.parse(fs.readFileSync(CONFIG_FILE(), 'utf8')) }; } catch {} }
function saveConfig() { try { fs.writeFileSync(CONFIG_FILE(), JSON.stringify(config, null, 2)); } catch {} }

// ---------- single instance + pllay:// links ----------
if (!app.requestSingleInstanceLock()) { app.quit(); process.exit(0); }
if (process.defaultApp && process.argv.length >= 2) app.setAsDefaultProtocolClient(PROTOCOL, process.execPath, [path.resolve(process.argv[1])]);
else app.setAsDefaultProtocolClient(PROTOCOL);

let win = null;
let pendingLogin = null; // { state, until } — set when we open the browser for Google sign-in
let queuedUrl = null;

function handleUrl(raw) {
  if (!win) { queuedUrl = raw; return; }
  let u; try { u = new URL(raw); } catch { return; }
  if (u.protocol !== PROTOCOL + ':') return;
  if (u.hostname === 'auth') {
    const code = u.searchParams.get('code'), state = u.searchParams.get('state');
    if (!code || !pendingLogin || state !== pendingLogin.state || Date.now() > pendingLogin.until) {
      dialog.showMessageBox(win, { type: 'warning', message: 'This sign-in link is not for this window or has expired.', detail: 'Click "Sign in with Google in your browser" in Pllay and try again.' });
      return;
    }
    pendingLogin = null;
    win.webContents.send('pllay:auth', code);
  }
  if (win.isMinimized()) win.restore();
  win.show(); win.focus();
}
app.on('open-url', (e, url) => { e.preventDefault(); handleUrl(url); }); // macOS
app.on('second-instance', (_e, argv) => { // Windows / Linux
  const url = argv.find((a) => a.startsWith(PROTOCOL + '://'));
  if (url) handleUrl(url); else if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
});

ipcMain.handle('pllay:open-login', () => {
  pendingLogin = { state: crypto.randomBytes(24).toString('base64url'), until: Date.now() + 10 * 60 * 1000 };
  shell.openExternal(`${APP_URL}/?desktop-login=${pendingLogin.state}`);
});
ipcMain.handle('pllay:retry', () => { if (win) win.loadURL(APP_URL); });

// ---------- window ----------
function createWindow() {
  const b = config.bounds || {};
  win = new BrowserWindow({
    width: b.width || 1280, height: b.height || 820, x: b.x, y: b.y, minWidth: 720, minHeight: 480,
    title: 'Pllay', show: false,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#1b1b1d' : '#ffffff',
    webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, sandbox: true, spellcheck: true },
  });
  if (config.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());

  const saveBounds = () => { if (!win.isMaximized() && !win.isMinimized() && !win.isFullScreen()) config.bounds = win.getBounds(); config.maximized = win.isMaximized(); };
  win.on('resize', saveBounds); win.on('move', saveBounds);
  win.on('close', () => { saveBounds(); saveConfig(); });
  win.on('closed', () => { win = null; });

  // stay on the app's site; everything else opens in the default browser
  const isApp = (url) => { try { return new URL(url).origin === ORIGIN; } catch { return false; } };
  win.webContents.setWindowOpenHandler(({ url }) => { if (/^https?:|^mailto:/.test(url)) shell.openExternal(url); return { action: 'deny' }; });
  win.webContents.on('will-navigate', (e, url) => {
    if (isApp(url) || url.startsWith('file:')) return;
    e.preventDefault(); if (/^https?:|^mailto:/.test(url)) shell.openExternal(url);
  });
  win.webContents.on('did-fail-load', (_e, code, _desc, url, isMain) => {
    if (!isMain || code === -3 /* aborted */ || !isApp(url)) return;
    win.loadFile(path.join(__dirname, 'offline.html'));
  });

  win.loadURL(APP_URL);
  if (queuedUrl) { const u = queuedUrl; queuedUrl = null; win.webContents.once('did-finish-load', () => handleUrl(u)); }
}

// ---------- terminal AI server (server.py) ----------
const serverPy = () => (app.isPackaged ? path.join(process.resourcesPath, 'server.py') : path.join(__dirname, '..', 'server.py'));
const logFile = () => path.join(app.getPath('userData'), 'server.log');
let aiProc = null, aiNote = 'Off', shellEnv = null;

function health() {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: AI_PORT, path: '/health', timeout: 800 }, (res) => {
      let d = ''; res.on('data', (c) => { d += c; }); res.on('end', () => { try { resolve(JSON.parse(d)); } catch { resolve(null); } });
    });
    req.on('error', () => resolve(null)); req.on('timeout', () => { req.destroy(); resolve(null); });
  });
}
// Apps opened from Finder get a bare PATH, so read the login shell's environment once (finds devin / claude / python3).
function loginEnv() {
  if (shellEnv || process.platform === 'win32') return Promise.resolve(shellEnv || process.env);
  const sh = process.env.SHELL || '/bin/zsh', mark = '__PLLAY_ENV__';
  return new Promise((resolve) => {
    execFile(sh, ['-ilc', `echo -n ${mark}; env; echo -n ${mark}`], { timeout: 6000, env: { ...process.env, DISABLE_AUTO_UPDATE: 'true' } }, (err, out) => {
      const env = { ...process.env };
      const part = String(out || '').split(mark)[1];
      if (part) for (const line of part.split('\n')) { const i = line.indexOf('='); if (i > 0) env[line.slice(0, i)] = line.slice(i + 1); }
      env.PATH = [env.PATH, '/opt/homebrew/bin', '/usr/local/bin', path.join(app.getPath('home'), '.local/bin')].filter(Boolean).join(':');
      shellEnv = env; resolve(env);
    });
  });
}
async function startServer() {
  if (aiProc) return;
  const h = await health();
  if (h) { aiNote = `Already running (${h.engine || 'server.py'}) — not started by Pllay`; buildMenu(); return; }
  const env = await loginEnv();
  const py = process.platform === 'win32' ? 'python' : 'python3';
  const log = fs.createWriteStream(logFile(), { flags: 'w' });
  log.write(`$ ${py} server.py --engine ${config.ai.engine}\n`);
  aiProc = spawn(py, [serverPy(), '--engine', config.ai.engine, '--port', String(AI_PORT), '--exit-with', String(process.pid)], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  aiNote = `Running · ${config.ai.engine === 'claude' ? 'Claude' : 'Devin'}`;
  aiProc.stdout.pipe(log); aiProc.stderr.pipe(log);
  aiProc.on('error', (e) => { log.write('\n' + e.message + '\n'); aiNote = 'Could not start: ' + e.message; });
  aiProc.on('exit', (code) => { aiProc = null; if (config.ai.run && code) aiNote = `Stopped (exit ${code}) — see the server log`; buildMenu(); });
  buildMenu();
}
function stopServer() { if (aiProc) { aiProc.removeAllListeners('exit'); aiProc.kill(); aiProc = null; } aiNote = 'Off'; }
function setAi(patch) {
  config.ai = { ...config.ai, ...patch }; saveConfig();
  stopServer();
  if (config.ai.run) startServer(); else buildMenu();
}

// ---------- menu ----------
function runInPage(js) { if (win) win.webContents.executeJavaScript(js).catch(() => {}); }
function buildMenu() {
  const isMac = process.platform === 'darwin';
  const settings = { label: 'Settings…', accelerator: 'CmdOrCtrl+,', click: () => runInPage("typeof openSettings === 'function' && S.session && openSettings()") };
  const template = [
    ...(isMac ? [{ label: app.name, submenu: [{ role: 'about' }, { type: 'separator' }, settings, { type: 'separator' }, { role: 'services' }, { type: 'separator' }, { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' }, { type: 'separator' }, { role: 'quit' }] }] : []),
    { label: 'File', submenu: [
      { label: 'New Note', accelerator: 'CmdOrCtrl+N', click: () => runInPage("typeof newNote === 'function' && S.session && newNote()") },
      { type: 'separator' },
      ...(isMac ? [] : [settings, { type: 'separator' }]),
      isMac ? { role: 'close' } : { role: 'quit' },
    ] },
    { role: 'editMenu' },
    { label: 'View', submenu: [
      { role: 'reload' }, { role: 'forceReload' }, { role: 'toggleDevTools' }, { type: 'separator' },
      { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' }, { type: 'separator' }, { role: 'togglefullscreen' },
    ] },
    { label: 'Terminal AI', submenu: [
      { label: aiNote, enabled: false },
      { type: 'separator' },
      { label: 'Run server.py while Pllay is open', type: 'checkbox', checked: !!config.ai.run, click: (i) => setAi({ run: i.checked }) },
      { label: 'Default engine', enabled: false },
      { label: '   Devin', type: 'radio', checked: config.ai.engine !== 'claude', click: () => setAi({ engine: 'devin' }) },
      { label: '   Claude Code', type: 'radio', checked: config.ai.engine === 'claude', click: () => setAi({ engine: 'claude' }) },
      { type: 'separator' },
      { label: 'Show Server Log', click: () => shell.openPath(logFile()) },
      { label: 'Engine & model per request: Settings → AI', enabled: false },
    ] },
    { role: 'windowMenu' },
    { role: 'help', submenu: [{ label: 'Open Pllay in Browser', click: () => shell.openExternal(APP_URL) }] },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

// ---------- lifecycle ----------
app.whenReady().then(() => {
  loadConfig();
  buildMenu();
  createWindow();
  if (config.ai.run) startServer();
  app.on('activate', () => { if (!win) createWindow(); });
});
app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
app.on('before-quit', () => { saveConfig(); stopServer(); });
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => { stopServer(); app.quit(); });
