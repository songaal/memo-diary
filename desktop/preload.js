// Exposed to the web app as window.pllayDesktop (see DESKTOP in public/index.html).
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('pllayDesktop', {
  isDesktop: true,
  platform: process.platform,
  openLogin: () => ipcRenderer.invoke('pllay:open-login'),        // Google sign-in in the default browser
  onAuth: (cb) => ipcRenderer.on('pllay:auth', (_e, code) => cb(code)), // one-time code back from pllay://auth
  retry: () => ipcRenderer.invoke('pllay:retry'),                 // offline page → reload the app
  ai: (req) => ipcRenderer.invoke('pllay:ai', req),               // { body (Gemini request), engine, model, resume } → { text, label, sessionId }
  aiLog: (since) => ipcRenderer.invoke('pllay:ai-log', since),    // { lines, next } for View Log
  aiInfo: () => ipcRenderer.invoke('pllay:ai-info'),              // { installed: {devin, claude}, default, engine }
  translate: (req) => ipcRenderer.invoke('pllay:translate', req), // { text, source: en|ko, target } → { text } (Apple Translation)
  onAiChanged: (cb) => ipcRenderer.on('pllay:ai-changed', () => cb()),
});
