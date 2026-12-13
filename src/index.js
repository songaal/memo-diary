// Pllay (memo diary) — Cloudflare Worker: static app (ASSETS) + /api/* on D1 (binding DB).
//
// GET    /api/config                 → { googleClientId, dev }
// POST   /api/auth/login  { idToken } → verifies a Google ID token → { session, user }
// POST   /api/auth/dev               → dev-only sign-in (needs env DEV_LOGIN="1")
// POST   /api/auth/totp   { email, code } → sign in with an authenticator-app (Authy etc.) code → { session, user }
// POST   /api/auth/handoff           → { code }  one-time code (2 min) so the desktop app can sign in as this user
// POST   /api/auth/redeem { code }   → { session, user }  (desktop app; the code works once)
// POST   /api/auth/logout
// GET    /api/totp                   → { enabled, email }
// POST   /api/totp/setup             → { secret, uri }  (new secret, not active until confirmed)
// POST   /api/totp/enable { code }   → turns authenticator sign-in on
// POST   /api/totp/disable
// GET    /api/me                     → { user }
// GET    /api/data                   → { lists, notes (no body, with preview), settings }
// GET    /api/notes/:id              → { note } with body
// PUT    /api/notes/:id  { listId, title, body, chat?, created } → upsert (chat = journal coach log)
// DELETE /api/notes/:id
// GET    /api/notes/:id/suggestions  → { suggestions }  (sentence-suggestion cards of that note, newest first)
// PUT    /api/suggestions { upsert: [card], remove: [id] } → { skipped: [id] }  (skipped = note not saved yet; 20 kept per note)
// PUT    /api/lists/:id  { name, mode: 'memo'|'journal', sort, englishOnly? } → upsert
// DELETE /api/lists/:id              → deletes the list and its notes
// PUT    /api/settings   { settings } → stores the settings object
// GET    /api/expressions        → { items, updated }  (the user's imported idioms; built-ins are /expressions.json)
// PUT    /api/expressions { items } → replaces the imported list (key = idiom; optional more_example: [{example, example_ko}] = saved AI examples)
// GET    /api/dict?word=         → dictionary lookup for the Word tab: Hangul → Naver Korean-English, English → Merriam-Webster (via Word Story)
//
// Auth: "Authorization: Bearer <session>". Tables are created on first use (no migration step).

const SESSION_TTL = 60 * 24 * 3600 * 1000; // 60 days

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, sub TEXT NOT NULL, email TEXT, name TEXT, picture TEXT, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS lists (id TEXT PRIMARY KEY, user TEXT NOT NULL, name TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'memo', sort INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL, english_only INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, user TEXT NOT NULL, list_id TEXT NOT NULL, title TEXT NOT NULL DEFAULT '', body TEXT NOT NULL DEFAULT '', chat TEXT, created INTEGER NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS notes_user ON notes (user, list_id, created)`,
  `CREATE INDEX IF NOT EXISTS lists_user ON lists (user, sort)`,
  `CREATE TABLE IF NOT EXISTS settings (user TEXT PRIMARY KEY, json TEXT NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS expressions (user TEXT PRIMARY KEY, json TEXT NOT NULL, updated INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS handoff (code TEXT PRIMARY KEY, sub TEXT NOT NULL, email TEXT, name TEXT, picture TEXT, expires INTEGER NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS totp (user TEXT PRIMARY KEY, email TEXT NOT NULL, name TEXT, picture TEXT, secret TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 0, last_step INTEGER NOT NULL DEFAULT 0, fails INTEGER NOT NULL DEFAULT 0, locked_until INTEGER NOT NULL DEFAULT 0)`,
  `CREATE TABLE IF NOT EXISTS suggestions (id TEXT PRIMARY KEY, user TEXT NOT NULL, note_id TEXT NOT NULL, json TEXT NOT NULL, ts INTEGER NOT NULL)`,
  `CREATE INDEX IF NOT EXISTS suggestions_note ON suggestions (user, note_id, ts)`,
];
// columns added after a table already existed; "duplicate column" means it is there
const COLUMNS = ['ALTER TABLE lists ADD COLUMN english_only INTEGER NOT NULL DEFAULT 0'];
let schemaReady = null;
function ensureSchema(env) {
  if (!schemaReady) schemaReady = (async () => {
    await env.DB.batch(SCHEMA.map((s) => env.DB.prepare(s)));
    for (const sql of COLUMNS) await env.DB.prepare(sql).run().catch((e) => { if (!/duplicate column/i.test(String(e.message))) throw e; });
  })().catch((e) => { schemaReady = null; throw e; });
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

      if (pathname === '/api/auth/totp' && method === 'POST') return await totpLogin(request, env);

      if (pathname === '/api/auth/redeem' && method === 'POST') return await redeem(request, env);

      const sess = await auth(request, env);
      if (pathname === '/api/auth/logout' && method === 'POST') {
        if (sess) await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(sess.id).run();
        return json({ ok: true });
      }
      if (!sess) return json({ error: 'Sign in required' }, 401);
      const user = sess.sub;
      if (pathname === '/api/auth/handoff' && method === 'POST') {
        const code = b32encode(crypto.getRandomValues(new Uint8Array(20)));
        await env.DB.batch([
          env.DB.prepare('DELETE FROM handoff WHERE expires < ?').bind(Date.now()),
          env.DB.prepare('INSERT INTO handoff (code, sub, email, name, picture, expires) VALUES (?, ?, ?, ?, ?, ?)')
            .bind(code, sess.sub, sess.email, sess.name, sess.picture, Date.now() + 120000),
        ]);
        return json({ code });
      }

      if (pathname === '/api/totp' && method === 'GET') {
        const row = await env.DB.prepare('SELECT enabled, email FROM totp WHERE user = ?').bind(user).first();
        return json({ enabled: !!(row && row.enabled), email: (row && row.email) || sess.email });
      }
      if (pathname === '/api/totp/setup' && method === 'POST') {
        if (!sess.email) return json({ error: 'Sign in with Google first' }, 400);
        const secret = b32encode(crypto.getRandomValues(new Uint8Array(20)));
        await env.DB.prepare(`INSERT INTO totp (user, email, name, picture, secret, enabled) VALUES (?, ?, ?, ?, ?, 0)
          ON CONFLICT(user) DO UPDATE SET email = excluded.email, name = excluded.name, picture = excluded.picture, secret = excluded.secret, enabled = 0, last_step = 0, fails = 0, locked_until = 0`)
          .bind(user, sess.email, sess.name || '', sess.picture || '', secret).run();
        const label = encodeURIComponent('Pllay:' + sess.email);
        return json({ secret, uri: `otpauth://totp/${label}?secret=${secret}&issuer=Pllay&algorithm=SHA1&digits=6&period=30` });
      }
      if (pathname === '/api/totp/enable' && method === 'POST') {
        const { code } = await request.json();
        const row = await env.DB.prepare('SELECT secret FROM totp WHERE user = ?').bind(user).first();
        if (!row) return json({ error: 'Start the setup first' }, 400);
        const step = await verifyTotp(row.secret, String(code || ''), 0);
        if (step === null) return json({ error: 'That code did not match. Check the time on your phone and try the newest code.' }, 400);
        await env.DB.prepare('UPDATE totp SET enabled = 1, last_step = ?, fails = 0 WHERE user = ?').bind(step, user).run();
        return json({ ok: true });
      }
      if (pathname === '/api/totp/disable' && method === 'POST') {
        await env.DB.prepare('DELETE FROM totp WHERE user = ?').bind(user).run();
        return json({ ok: true });
      }
      if (pathname === '/api/me') return json({ user: { email: sess.email, name: sess.name, picture: sess.picture } });
      if (pathname === '/api/dict' && method === 'GET') return await dictLookup(env, url.searchParams.get('word'));
      if (pathname === '/api/data' && method === 'GET') return await getData(env, user);
      if (pathname === '/api/settings' && method === 'PUT') {
        const { settings } = await request.json();
        await env.DB.prepare('INSERT INTO settings (user, json) VALUES (?, ?) ON CONFLICT(user) DO UPDATE SET json = excluded.json')
          // Terminal AI settings belong to each device (older app versions may still send them)
          .bind(user, JSON.stringify({ ...settings, useLocal: undefined, localUrl: undefined, localEngine: undefined, localModel: undefined })).run();
        return json({ ok: true });
      }

      if (pathname === '/api/expressions' && method === 'GET') {
        const row = await env.DB.prepare('SELECT json, updated FROM expressions WHERE user = ?').bind(user).first();
        let items = [];
        try { items = row ? JSON.parse(row.json) : []; } catch {}
        return json({ items, updated: row ? row.updated : 0 });
      }
      if (pathname === '/api/expressions' && method === 'PUT') {
        const { items } = await request.json();
        const clean = cleanExpressions(items);
        const text = JSON.stringify(clean);
        if (text.length > 1_800_000) return json({ error: 'Too many expressions (max about 1.8 MB)' }, 413);
        const now = Date.now();
        await env.DB.prepare('INSERT INTO expressions (user, json, updated) VALUES (?, ?, ?) ON CONFLICT(user) DO UPDATE SET json = excluded.json, updated = excluded.updated')
          .bind(user, text, now).run();
        return json({ ok: true, count: clean.length, updated: now });
      }

      if (pathname === '/api/suggestions' && method === 'PUT') return await putSuggestions(request, env, user);
      let m = pathname.match(/^\/api\/notes\/([\w-]{1,64})\/suggestions$/);
      if (m && method === 'GET') {
        const { results } = await env.DB.prepare('SELECT json FROM suggestions WHERE user = ? AND note_id = ? ORDER BY ts DESC').bind(user, m[1]).all();
        return json({ suggestions: results.map((r) => JSON.parse(r.json)) });
      }

      m = pathname.match(/^\/api\/notes\/([\w-]{1,64})$/);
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
          await env.DB.batch([
            env.DB.prepare('DELETE FROM suggestions WHERE note_id = ? AND user = ?').bind(id, user),
            env.DB.prepare('DELETE FROM notes WHERE id = ? AND user = ?').bind(id, user),
          ]);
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
          const en = b.englishOnly === undefined ? null : b.englishOnly ? 1 : 0; // older clients don't send it: keep
          await env.DB.prepare(
            `INSERT INTO lists (id, user, name, mode, sort, created, english_only) VALUES (?, ?, ?, ?, ?, ?, COALESCE(?, 0))
             ON CONFLICT(id) DO UPDATE SET name = excluded.name, mode = excluded.mode, sort = excluded.sort, english_only = COALESCE(?, english_only)`
          ).bind(id, user, String(b.name || 'List').slice(0, 60), b.mode === 'journal' ? 'journal' : 'memo', Number(b.sort) || 0, Date.now(), en, en).run();
          return json({ ok: true });
        }
        if (method === 'DELETE') {
          await env.DB.batch([
            env.DB.prepare('DELETE FROM suggestions WHERE user = ? AND note_id IN (SELECT id FROM notes WHERE list_id = ? AND user = ?)').bind(user, id, user),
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

// ---------- sentence suggestions ----------
const isId = (v) => typeof v === 'string' && /^[\w-]{1,64}$/.test(v);
async function putSuggestions(request, env, user) {
  const b = await request.json();
  const remove = (Array.isArray(b.remove) ? b.remove : []).filter(isId).slice(0, 200);
  const cards = (Array.isArray(b.upsert) ? b.upsert : []).filter((c) => c && isId(c.id) && isId(c.noteId)).slice(0, 50);
  const stmts = remove.map((id) => env.DB.prepare('DELETE FROM suggestions WHERE id = ? AND user = ?').bind(id, user));
  const skipped = [], touched = new Set();
  for (const c of cards) {
    const own = await env.DB.prepare('SELECT id FROM notes WHERE id = ? AND user = ?').bind(c.noteId, user).first();
    if (!own) { skipped.push(c.id); continue; }
    const text = JSON.stringify(c);
    if (text.length > 30_000) continue;
    touched.add(c.noteId);
    stmts.push(env.DB.prepare(
      'INSERT INTO suggestions (id, user, note_id, json, ts) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json WHERE suggestions.user = excluded.user'
    ).bind(c.id, user, c.noteId, text, Number(c.ts) || Date.now()));
  }
  for (const noteId of touched) {
    stmts.push(env.DB.prepare(
      'DELETE FROM suggestions WHERE user = ? AND note_id = ? AND id NOT IN (SELECT id FROM suggestions WHERE user = ? AND note_id = ? ORDER BY ts DESC LIMIT 20)'
    ).bind(user, noteId, user, noteId));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return json({ skipped });
}

// ---------- dictionary (Word tab) ----------
// English: Word Story's GET /api/lookup (Merriam-Webster Learner's + Thesaurus, keys and cache live there),
// called over the WORDSTORY service binding; without the binding (local dev) its public URL is used.
// Korean: Naver Korean-English Dictionary, ported from github.com/choonyongchan/NaverDictionaryTypescript
// (search → first entryId → entry detail). Unofficial API: it may change or refuse requests.
const WORDSTORY_URL = 'https://word-memory.songaal.workers.dev';
const HANGUL = /[ㄱ-ㅎㅏ-ㅣ가-힣]/;

async function dictLookup(env, raw) {
  const word = String(raw || '').normalize('NFC').trim().replace(/\s+/g, ' ');
  if (!word || word.length > 49) return json({ error: 'Type a word (up to 49 characters)' }, 400);
  if (HANGUL.test(word)) return naverLookup(word);
  if (!/^[a-z][a-z' -]*$/i.test(word)) return json({ error: 'Type an English or Korean word' }, 400);
  return englishLookup(env, word.toLowerCase());
}

async function englishLookup(env, word) {
  const req = new Request(`${WORDSTORY_URL}/api/lookup?word=${encodeURIComponent(word)}`);
  let res, data;
  try {
    res = await (env.WORDSTORY ? env.WORDSTORY.fetch(req) : fetch(req));
    data = await res.json();
  } catch { return json({ error: 'The English dictionary did not respond. Try again.' }, 502); }
  if (res.status === 404) return json({ error: `No definition found for “${word}”` }, 404);
  if (!res.ok || !Array.isArray(data.meanings)) return json({ error: 'The English dictionary is unavailable right now' }, 502);
  return json({ lang: 'en', word: data.word, pron: data.phonetic ? [data.phonetic] : [], audio: data.audio || '', meanings: data.meanings, synonyms: data.synonyms || [] });
}

const plain = (s) => String(s ?? '').replace(/<[^>]*>/g, '')
  .replace(/&(lt|gt|quot|#39|apos|nbsp|amp);/g, (_, e) => ({ lt: '<', gt: '>', quot: '"', '#39': "'", apos: "'", nbsp: ' ', amp: '&' })[e]).trim();

async function naverJSON(u) {
  const res = await fetch(u, { headers: { Referer: 'https://korean.dict.naver.com/koendict/' }, signal: AbortSignal.timeout(7000) });
  if (!res.ok) throw new Error('HTTP ' + res.status);
  return res.json();
}

async function naverLookup(word) {
  const notFound = () => json({ error: `No definition found for “${word}”` }, 404);
  try {
    const found = await naverJSON(`https://korean.dict.naver.com/api3/koen/search?query=${encodeURIComponent(word)}&m=mobile&range=entrySearch`);
    const items = found.searchResultMap.searchResultListMap.WORD.items;
    if (!items.length) return notFound();
    const { entry } = await naverJSON(`https://korean.dict.naver.com/api/platform/koen/entry?entryId=${encodeURIComponent(items[0].entryId)}`);
    const member = (entry.members || [])[0] || {};
    const meanings = [];
    for (const m of entry.means || []) {
      let desc = {};
      try { desc = JSON.parse(m.description_json) || {}; } catch {}
      const def = { d: plain(m.show_mean), ko: plain(desc.ko), en: plain(desc.en), ex: plain(m.examples?.[0]?.origin_example) };
      if (!def.d && !def.ko && !def.en) continue;
      const pos = plain(m.part?.part_ko_name);
      let g = meanings.find((x) => x.pos === pos);
      if (!g) meanings.push((g = { pos, defs: [] }));
      g.defs.push(def);
    }
    const summary = String(entry.primary_mean || '').split('|||').map(plain).filter(Boolean);
    if (!meanings.length && !summary.length) return notFound();
    const level = String(entry.entry_level || '');
    return json({
      lang: 'ko',
      word: plain(member.entry_name) || word,
      hanja: plain(member.origin_language),
      pron: (member.prons || []).map((p) => plain(p.show_pron_symbol)).filter(Boolean).slice(0, 2),
      level: level.includes('1') ? 'TOPIK Elementary' : level.includes('2') ? 'TOPIK Intermediate' : '',
      stars: Math.min(3, Math.max(0, Number(entry.entry_importance) || 0)),
      summary, meanings,
    });
  } catch (e) {
    return json({ error: `Naver Dictionary did not respond (${e.message}). Try again.` }, 502);
  }
}

// Imported idioms: keep only the known fields, one entry per idiom (case-insensitive; later wins).
const EXP_FIELDS = { idiom: 200, meaning_ko: 500, meaning_en: 500, category: 60, example: 600, example_ko: 600 };
function cleanExpressions(items) {
  const map = new Map();
  for (const it of Array.isArray(items) ? items.slice(0, 10000) : []) {
    if (!it || typeof it.idiom !== 'string' || !it.idiom.trim()) continue;
    const o = {};
    for (const [k, max] of Object.entries(EXP_FIELDS)) if (it[k] != null && it[k] !== '') o[k] = String(it[k]).trim().slice(0, max);
    const lv = Number(it.level); if (lv >= 1 && lv <= 3) o.level = Math.round(lv);
    if (Array.isArray(it.more_example)) { // optional: [{ example, example_ko }]
      const m = it.more_example.filter((x) => x && typeof x.example === 'string' && x.example.trim()).slice(-30)
        .map((x) => ({ example: x.example.trim().slice(0, 600), example_ko: String(x.example_ko || '').trim().slice(0, 600) }));
      if (m.length) o.more_example = m;
    }
    map.set(o.idiom.toLowerCase().replace(/\s+/g, ' '), o);
  }
  return [...map.values()];
}

async function getData(env, user) {
  const [lists, notes, settings] = await env.DB.batch([
    env.DB.prepare('SELECT id, name, mode, sort, english_only AS englishOnly FROM lists WHERE user = ? ORDER BY sort, created').bind(user),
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

async function redeem(request, env) { // desktop app: trade a one-time handoff code for its own session
  const { code } = await request.json().catch(() => ({}));
  if (!code || typeof code !== 'string') return json({ error: 'Missing code' }, 400);
  const row = await env.DB.prepare('SELECT * FROM handoff WHERE code = ?').bind(code).first();
  if (row) await env.DB.prepare('DELETE FROM handoff WHERE code = ?').bind(code).run();
  if (!row || row.expires < Date.now()) return json({ error: 'This sign-in link expired — try again' }, 401);
  const user = { sub: row.sub, email: row.email || '', name: row.name || '', picture: row.picture || '' };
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

// ---------- authenticator app (TOTP, RFC 6238: SHA-1, 6 digits, 30 s) ----------
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
function b32encode(bytes) {
  let bits = 0, val = 0, out = '';
  for (const b of bytes) { val = (val << 8) | b; bits += 8; while (bits >= 5) { out += B32[(val >>> (bits - 5)) & 31]; bits -= 5; } }
  if (bits > 0) out += B32[(val << (5 - bits)) & 31];
  return out;
}
function b32decode(str) {
  let bits = 0, val = 0; const out = [];
  for (const c of str.replace(/[=\s]/g, '').toUpperCase()) {
    const i = B32.indexOf(c); if (i < 0) continue;
    val = (val << 5) | i; bits += 5;
    if (bits >= 8) { out.push((val >>> (bits - 8)) & 255); bits -= 8; }
  }
  return new Uint8Array(out);
}
async function hotp(secret, counter) {
  const key = await crypto.subtle.importKey('raw', b32decode(secret), { name: 'HMAC', hash: 'SHA-1' }, false, ['sign']);
  const msg = new DataView(new ArrayBuffer(8));
  msg.setUint32(0, Math.floor(counter / 2 ** 32)); msg.setUint32(4, counter >>> 0);
  const h = new Uint8Array(await crypto.subtle.sign('HMAC', key, msg.buffer));
  const o = h[h.length - 1] & 15;
  const n = (((h[o] & 127) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3]) % 1_000_000;
  return String(n).padStart(6, '0');
}
// Returns the matching time step (±1 step of clock drift), or null. Steps ≤ lastStep are rejected (no replay).
async function verifyTotp(secret, code, lastStep) {
  code = code.replace(/\D/g, '');
  if (code.length !== 6) return null;
  const now = Math.floor(Date.now() / 30000);
  for (const step of [now - 1, now, now + 1]) {
    if (step <= lastStep) continue;
    if ((await hotp(secret, step)) === code) return step;
  }
  return null;
}
async function totpLogin(request, env) {
  const { email, code } = await request.json();
  const bad = () => json({ error: 'Wrong email or code' }, 401);
  if (!email || !code) return bad();
  const row = await env.DB.prepare('SELECT * FROM totp WHERE lower(email) = lower(?) AND enabled = 1').bind(String(email).trim()).first();
  if (!row) return bad();
  const now = Date.now();
  if (row.locked_until > now) return json({ error: `Too many attempts. Try again in ${Math.ceil((row.locked_until - now) / 60000)} min.` }, 429);
  const step = await verifyTotp(row.secret, String(code), row.last_step);
  if (step === null) {
    const fails = row.fails + 1;
    if (fails >= 5) await env.DB.prepare('UPDATE totp SET fails = 0, locked_until = ? WHERE user = ?').bind(now + 15 * 60000, row.user).run();
    else await env.DB.prepare('UPDATE totp SET fails = ? WHERE user = ?').bind(fails, row.user).run();
    return bad();
  }
  await env.DB.prepare('UPDATE totp SET last_step = ?, fails = 0 WHERE user = ?').bind(step, row.user).run();
  const user = { sub: row.user, email: row.email, name: row.name || '', picture: row.picture || '' };
  return json({ session: await newSession(env, user), user });
}
