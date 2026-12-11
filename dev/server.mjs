// Local test server: runs the real Worker (src/index.js) with a SQLite-backed D1 stand-in.
// Usage: node dev/server.mjs [port]   (Node 22.5+). Not deployed.
// Sign-in uses the dev button (DEV_LOGIN=1), so no Google setup is needed locally.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const db = new DatabaseSync(path.join(root, 'dev', 'dev.sqlite'));

class Stmt {
  constructor(sql, args = []) { this.sql = sql; this.args = args; }
  bind(...args) { return new Stmt(this.sql, args); }
  async first() { return db.prepare(this.sql).get(...this.args) ?? null; }
  async all() { return { results: db.prepare(this.sql).all(...this.args) }; }
  async run() { db.prepare(this.sql).run(...this.args); return { success: true }; }
  exec() { return /^\s*select/i.test(this.sql) ? { results: db.prepare(this.sql).all(...this.args) } : (db.prepare(this.sql).run(...this.args), { results: [] }); }
}
const DB = {
  prepare: (sql) => new Stmt(sql),
  async batch(stmts) { db.exec('BEGIN'); try { const r = stmts.map((s) => s.exec()); db.exec('COMMIT'); return r; } catch (e) { db.exec('ROLLBACK'); throw e; } },
};

const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.css': 'text/css' };
const ASSETS = {
  async fetch(req) {
    let p = decodeURIComponent(new URL(req.url).pathname);
    if (p.endsWith('/')) p += 'index.html';
    const f = path.join(root, 'public', path.normalize(p));
    if (!f.startsWith(path.join(root, 'public')) || !fs.existsSync(f)) return new Response('Not found', { status: 404 });
    return new Response(fs.readFileSync(f), { headers: { 'content-type': TYPES[path.extname(f)] || 'application/octet-stream' } });
  },
};
const env = { DB, ASSETS, DEV_LOGIN: '1', GOOGLE_CLIENT_ID: '' };

const port = Number(process.argv[2]) || 8787;
http.createServer(async (req, res) => {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const body = chunks.length ? Buffer.concat(chunks) : undefined;
  const request = new Request(`http://localhost:${port}${req.url}`, { method: req.method, headers: req.headers, body: ['GET', 'HEAD'].includes(req.method) ? undefined : body });
  const r = await worker.fetch(request, env);
  res.writeHead(r.status, Object.fromEntries(r.headers));
  res.end(Buffer.from(await r.arrayBuffer()));
}).listen(port, () => console.log(`Memo Diary dev: http://localhost:${port}`));
