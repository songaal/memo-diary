// Memo Diary — Cloudflare Worker: static app (ASSETS) + /api/* on D1 (binding DB).
//
// GET    /api/config                 → { googleClientId, dev }
// POST   /api/auth/login  { idToken } → verifies a Google ID token → { session, user }
// POST   /api/auth/dev               → dev-only sign-in (needs env DEV_LOGIN="1")
// POST   /api/auth/logout
// GET    /api/me                     → { user }
// GET    /api/data                   → { lists, notes (no body, with preview), settings }
// GET    /api/notes/:id              → { note } with body
// PUT    /api/notes/:id  { listId, title, body, chat?, created } → upsert (chat = journal coach log)
// DELETE /api/notes/:id
// PUT    /api/lists/:id  { name, mode: 'memo'|'journal', sort } → upsert
// DELETE /api/lists/:id              → deletes the list and its notes
// PUT    /api/settings   { settings } → stores the settings object
//
// Auth: "Authorization: Bearer <session>". Tables are created on first use (no migration step).

const SESSION_TTL = 60 * 24 * 3600 * 1000; // 60 days

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, sub TEXT NOT NULL, email TEXT, name TEXT, picture TEXT, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS lists (id TEXT PRIMARY KEY, user TEXT NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'memo', sort INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, user TEXT NOT NULL, list_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', chat TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS notes_user ON notes (user, list_id, created)`,
  `CREATE INDEX IF NOT EXISTS lists_user ON lists (user, sort)`,
  `CREATE TABLE IF NOT EXISTS settings (user TEXT PRIMARY KEY, json TEXT NOT NULL)`,
];
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) schemaReady = env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s))).catch((e) => { schemaReady = null; throw e; });
  return schemaReady;
}

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    if (!pathname.startsWith('/api/')) return env.ASSETS.fetch(request);
    const method = request.method;
    try {
      await ensureSchema(env);
      if (pathname === '/api/config') return json({ googleClientId: env.GOOGLE_CLIENT_ID || '', dev: env.DEV_LOGIN === '1' });
      if (pathname === '/api/auth/login' && method === 'POST') return await login(request, env);
      if (pathname === '/api/auth/dev' && method === 'POST') {
        if (env.DEV_LOGIN !== '1') return json({ error: 'Not found' }, 404);
        const user = { sub: 'dev-user', email: 'dev@example.com', name: 'Dev', picture: '' };
        return json({ session: await newSession(env, user), user });
      }

      const sess = await auth(request, env);
      if (pathname === '/api/auth/logout' && method === 'POST') {
        if (sess) await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sess.id).run();
        return json({ ok: true });
      }
      if (!sess) return json({ error: 'Sign in required' }, 401);
      const user = sess.sub;

      if (pathname === '/api/me') return json({ user: { email: sess.email, name: sess.name, picture: sess.picture } });
      if (pathname === '/api/data' && method === 'GET') return await getData(env, user);
      if (pathname === '/api/settings' && method === 'PUT') {
        const { settings } = await request.json();
        await env.DB.prepare('INSERT INTO settings (user, json) VALUES (?, ?) ON CONFLICT(user) DO UPDATE SET json = excluded.json')
          .bind(user, JSON.stringify(settings || {})).run();
        return json({ ok: true });
      }

      let m = pathname.match(/^\/api\/notes\/([\w-]{1,64})$/);
      if (m) {
        const id = m[1];
        if (method === 'GET') {
          const note = await env.DB.prepare('SELECT id, list_id AS listId, title, body, chat, created, updated FROM notes WHERE id = ? AND user = ?').bind(id, user).first();
          if (!note) return json({ error: 'Not found' }, 404);
          try { note.chat = note.chat ? JSON.parse(note.chat) : []; } catch { note.chat = []; }
          return json({ note });
        }
        if (method === 'PUT') {
          const b = await request.json();
          const now = Date.now();
          const title = String(b.title ?? '').slice(0, 500);
          const body = String(b.body ?? '').slice(0, 1_000_000);
          const created = Number(b.created) || now;
          const chat = Array.isArray(b.chat) ? JSON.stringify(b.chat.slice(-200)).slice(0, 400_000) : null; // null = keep
          const own = await env.DB.prepare('SELECT user FROM notes WHERE id = ?').bind(id).first();
          if (own && own.user !== user) return json({ error: 'Forbidden' }, 403);
          await env.DB.prepare(
            `INSERT INTO notes (id, user, list_id, title, body, chat, created, updated) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET list_id = excluded.list_id, title = excluded.title, body = excluded.body,
               chat = COALESCE(excluded.chat, notes.chat), created = excluded.created, updated = excluded.updated`
          ).bind(id, user, String(b.listId || ''), title, body, chat, created, now).run();
          return json({ ok: true, updated: now });
        }
        if (method === 'DELETE') {
          await env.DB.prepare('DELETE FROM notes WHERE id = ? AND user = ?').bind(id, user).run();
          return json({ ok: true });
        }
      }

      m = pathname.match(/^\/api\/lists\/([\w-]{1,64})$/);
      if (m) {
        const id = m[1];
        if (method === 'PUT') {
          const b = await request.json();
          const own = await env.DB.prepare('SELECT user FROM lists WHERE id = ?').bind(id).first();
          if (own && own.user !== user) return json({ error: 'Forbidden' }, 403);
          await env.DB.prepare(
            `INSERT INTO lists (id, user, name, mode, sort, created) VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, mode = excluded.mode, sort = excluded.sort`
          ).bind(id, user, String(b.name || 'List').slice(0, 60), b.mode === 'journal' ? 'journal' : 'memo', Number(b.sort) || 0, Date.now()).run();
          return json({ ok: true });
        }
        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM notes WHERE list_id = ? AND user = ?').bind(id, user),
            env.DB.prepare('DELETE FROM lists WHERE id = ? AND user = ?').bind(id, user),
          ]);
          return json({ ok: true });
        }
      }
      return json({ error: 'Not found' }, 404);
    } catch (e) {
      return json({ error: String(e && e.message || e) }, 500);
    }
  },
};

async function getData(env, user) {
  const [lists, notes, settings] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, mode, sort FROM lists WHERE user = ? ORDER BY sort, created').bind(user),
    env.DB.prepare('SELECT id, list_id AS listId, title, substr(body, 1, 400) AS preview, created, updated FROM notes WHERE user = ? ORDER BY created DESC').bind(user),
    env.DB.prepare('SELECT json FROM settings WHERE user = ?').bind(user),
  ]);
  let s = {};
  try { s = settings.results[0] ? JSON.parse(settings.results[0].json) : {}; } catch {}
  return json({ lists: lists.results, notes: notes.results, settings: s });
}

async function login(request, env) {
  const { idToken } = await request.json();
  if (!idToken) return json({ error: 'Missing token' }, 400);
  const res = await fetch('https://oauth2.googleapis.com/tokeninfo?id_token=' + encodeURIComponent(idToken));
  if (!res.ok) return json({ error: 'Invalid token' }, 401);
  const t = await res.json();
  if (t.aud !== env.GOOGLE_CLIENT_ID) return json({ error: 'Invalid audience' }, 401);
  if (t.iss !== 'accounts.google.com' && t.iss !== 'https://accounts.google.com') return json({ error: 'Invalid issuer' }, 401);
  const allowed = String(env.ALLOWED_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
  if (allowed.length && !allowed.includes(String(t.email || '').toLowerCase())) return json({ error: 'This account is not allowed' }, 403);
  const user = { sub: t.sub, email: t.email || '', name: t.name || '', picture: t.picture || '' };
  return json({ session: await newSession(env, user), user });
}

async function newSession(env, user) {
  const id = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO sessions (id, sub, email, name, picture, expires) VALUES (?, ?, ?, ?, ?, ?)')
    .bind(id, user.sub, user.email, user.name, user.picture, Date.now() + SESSION_TTL).run();
  return id;
}

async function auth(request, env) {
  const h = request.headers.get('authorization') || '';
  const id = h.startsWith('Bearer ') ? h.slice(7) : '';
  if (!id) return null;
  const s = await env.DB.prepare('SELECT * FROM sessions WHERE id = ?').bind(id).first();
  if (!s) return null;
  if (s.expires < Date.now()) {
    await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(id).run();
    return null;
  }
  return s;
}
