const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');
const path = require('path');

const app = express();
app.use(express.json({ limit: '3mb' }));

const pool = new Pool({
  connectionString: process.env.DATABASE_URL, // Neon connection string
  ssl: { rejectUnauthorized: false },
  max: 5,
  idleTimeoutMillis: 10000,        // drop idle connections before Neon suspends and kills them
  connectionTimeoutMillis: 15000,  // allow time for Neon to wake up
  keepAlive: true,
});
pool.on('error', e => console.error('Idle DB client error (ignored):', e.message));

// Neon closes idle connections; retry once on a dead connection instead of failing the request
const RETRY = /terminated|ECONNRESET|EPIPE|ETIMEDOUT|timeout|Connection ended/i;
const q = async (text, params) => {
  try { return await pool.query(text, params); }
  catch (e) {
    if (!RETRY.test(String(e.message) + String(e.code))) throw e;
    await new Promise(r => setTimeout(r, 500));
    return pool.query(text, params);
  }
};

async function init() {
  await q(`create table if not exists users(
    id serial primary key, email text unique not null, token text unique not null,
    coc_tag text, coc_name text, created_at timestamptz default now())`);
  await q(`create table if not exists bases(
    id serial primary key, kind text not null default 'th', level int not null,
    tags text[] not null default '{}', title text not null, link text not null,
    image text not null, author text not null, user_id int references users(id),
    views int not null default 0, created_at timestamptz default now())`);
  await q(`create table if not exists ll_ratings(
    base_id int references bases(id) on delete cascade,
    user_id int references users(id) on delete cascade,
    stars int not null check (stars between 1 and 5),
    primary key(base_id, user_id))`);
  await q(`create table if not exists messages(
    id serial primary key, name text, email text, message text,
    created_at timestamptz default now())`);
  await q('alter table users add column if not exists banned boolean not null default false');
  await q('alter table messages add column if not exists is_read boolean not null default false');
}

// ---------- helpers ----------
const TAGS = ['War', 'Farming', 'Hybrid', 'Legend League', 'Trophy', 'Anti 3 Star', 'Anti Air', 'Anti Ground', 'CWL', 'Troll', 'Dark Elixir'];
const LINK_RE = /^https:\/\/link\.clashofclans\.com\/[^\s]+$/i;

async function auth(req, res, next) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  req.user = null;
  try {
    if (t) req.user = (await q('select * from users where token=$1', [t])).rows[0] || null;
  } catch (e) { return fail(res, e); }
  next();
}
const needUser = (req, res, next) =>
  !req.user ? res.status(401).json({ error: 'Login first' })
  : req.user.banned ? res.status(403).json({ error: 'This account has been blocked' })
  : next();
// Set DEBUG=1 in Render to show the real error message on screen while troubleshooting
const fail = (res, e) => {
  console.error(e);
  res.status(500).json({ error: process.env.DEBUG ? 'Server error: ' + e.message : 'Server error' });
};
const wrap = fn => (req, res) => fn(req, res).catch(e => fail(res, e));

async function cocPlayer(tag) {
  tag = '#' + String(tag).trim().toUpperCase().replace(/^#/, '');
  // bad = the person's tag is wrong (tell them); anything else is a server/API problem (don't block the upload)
  const bad = m => Object.assign(new Error(m), { bad: true });
  if (!/^#[0289PYLQGRJCUV]{3,12}$/.test(tag)) throw bad('Invalid Clash of Clans tag. Use the tag from your game profile, like #2PP.');
  if (!process.env.COC_API_KEY) throw new Error('COC_API_KEY is not set on the server');
  const base = process.env.COC_API_BASE || 'https://api.clashofclans.com/v1';
  const r = await fetch(`${base}/players/${encodeURIComponent(tag)}`, {
    headers: { Authorization: 'Bearer ' + process.env.COC_API_KEY },
  });
  if (r.status === 404) throw bad('Player tag not found. Check the tag in your game profile.');
  if (!r.ok) {
    const body = await r.text().catch(() => '');
    // 403 usually means the API key is locked to a different IP address than this server's
    throw new Error(`CoC API ${r.status}: ${body.slice(0, 200)}`);
  }
  const j = await r.json();
  return { tag, name: j.name };
}

const pub = u => u && { email: u.email, coc_tag: u.coc_tag, coc_name: u.coc_name };

// ---------- auth ----------
app.post('/api/login', wrap(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Enter a valid email' });
  let u = (await q('select * from users where email=$1', [email])).rows[0];
  if (u && u.banned) return res.status(403).json({ error: 'This account has been blocked' });
  if (!u) u = (await q('insert into users(email,token) values($1,$2) returning *', [email, crypto.randomBytes(24).toString('hex')])).rows[0];
  res.json({ token: u.token, user: pub(u) });
}));

app.get('/api/me', auth, (req, res) => res.json({ user: pub(req.user) }));

// ---------- bases ----------
app.get('/api/bases', auth, wrap(async (req, res) => {
  const { kind, level, tag, sort } = req.query;
  const page = Math.max(0, parseInt(req.query.page) || 0);
  const where = [], p = [req.user ? req.user.id : 0];
  if (kind === 'th' || kind === 'bh') { p.push(kind); where.push(`b.kind=$${p.length}`); }
  if (parseInt(level)) { p.push(parseInt(level)); where.push(`b.level=$${p.length}`); }
  if (tag) { p.push(tag); where.push(`$${p.length} = any(b.tags)`); }
  const order = {
    popular: '(b.views + 10*b.rcount) desc',
    views: 'b.views desc',
    // weighted so one 5-star vote doesn't beat many 4.8 votes
    rated: '((b.rsum + 15.0) / (b.rcount + 5)) desc, b.rcount desc',
  }[sort] || 'b.created_at desc';
  const sql = `select * from (
      select b.id,b.kind,b.level,b.tags,b.title,b.link,b.author,b.views,b.created_at,
        (select coalesce(sum(stars),0)::int from ll_ratings r where r.base_id=b.id) as rsum,
        (select count(*) from ll_ratings r where r.base_id=b.id)::int as rcount,
        (select stars from ll_ratings r where r.base_id=b.id and r.user_id=$1) as mine
      from bases b ${where.length ? 'where ' + where.join(' and ') : ''}) b
    order by ${order}, b.id desc limit 25 offset ${page * 24}`;
  const rows = (await q(sql, p)).rows;
  res.json({ bases: rows.slice(0, 24), more: rows.length > 24 });
}));

app.get('/api/bases/:id/image', wrap(async (req, res) => {
  const r = (await q('select image from bases where id=$1', [parseInt(req.params.id) || 0])).rows[0];
  if (!r) return res.sendStatus(404);
  const m = r.image.match(/^data:(image\/jpeg);base64,(.+)$/);
  res.set('Content-Type', m[1]).set('Cache-Control', 'public, max-age=86400').send(Buffer.from(m[2], 'base64'));
}));

app.post('/api/bases', auth, needUser, wrap(async (req, res) => {
  const b = req.body;
  const kind = b.kind === 'bh' ? 'bh' : 'th';
  const level = parseInt(b.level);
  const [lo, hi] = kind === 'th' ? [3, 19] : [3, 10];
  if (!(level >= lo && level <= hi)) return res.status(400).json({ error: 'Pick a valid level' });
  const link = String(b.link || '').trim();
  if (!LINK_RE.test(link)) return res.status(400).json({ error: 'Paste a base link from Clash of Clans (link.clashofclans.com/...)' });
  const image = String(b.image || '');
  if (!image.startsWith('data:image/jpeg;base64,') || image.length > 2.5e6) return res.status(400).json({ error: 'Upload a base screenshot (under 2 MB)' });
  const tags = (Array.isArray(b.tags) ? b.tags : []).filter(t => TAGS.includes(t)).slice(0, 4);
  const title = String(b.title || '').trim().slice(0, 60) || `${kind === 'th' ? 'TH' : 'BH'}${level} base`;

  let user = req.user, warning = null;
  if (b.coc_tag && String(b.coc_tag).trim() && !b.anonymous) {
    try {
      const pl = await cocPlayer(b.coc_tag);
      user = (await q('update users set coc_tag=$1, coc_name=$2 where id=$3 returning *', [pl.tag, pl.name, user.id])).rows[0];
    } catch (e) {
      if (e.bad) return res.status(400).json({ error: e.message });
      console.error('CoC lookup failed:', e.message);
      warning = 'Could not verify your tag right now, so this base was published as Anonymous.';
    }
  }
  const author = b.anonymous || warning || !user.coc_name ? 'Anonymous' : user.coc_name;
  const row = (await q(
    'insert into bases(kind,level,tags,title,link,image,author,user_id) values($1,$2,$3,$4,$5,$6,$7,$8) returning id',
    [kind, level, tags, title, link, image, author, user.id])).rows[0];
  res.json({ id: row.id, user: pub(user), warning });
}));

// views: counted when someone opens the "copy base" section (no login needed)
const seen = new Map();
app.post('/api/bases/:id/view', wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const ip = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim();
  const key = ip + ':' + id, now = Date.now();
  if (seen.size > 50000) seen.clear();
  let counted = false;
  if (!seen.has(key) || now - seen.get(key) > 30 * 60 * 1000) {
    seen.set(key, now); counted = true;
  }
  const r = counted
    ? await q('update bases set views=views+1 where id=$1 returning views', [id])
    : await q('select views from bases where id=$1', [id]);
  res.json({ views: r.rows[0] ? r.rows[0].views : 0 });
}));

app.post('/api/bases/:id/rate', auth, needUser, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const stars = parseInt(req.body.stars);
  if (!(stars >= 1 && stars <= 5)) return res.status(400).json({ error: 'Pick 1 to 5 stars' });
  if (!(await q('select 1 from bases where id=$1', [id])).rowCount) return res.status(404).json({ error: 'Base not found' });
  await q(`insert into ll_ratings(base_id,user_id,stars) values($1,$2,$3)
           on conflict (base_id,user_id) do update set stars=excluded.stars`, [id, req.user.id, stars]);
  const r = (await q('select coalesce(sum(stars),0)::int rsum, count(*)::int rcount from ll_ratings where base_id=$1', [id])).rows[0];
  res.json({ ...r, mine: stars });
}));

app.post('/api/contact', wrap(async (req, res) => {
  const { name, email, message } = req.body;
  if (!message || String(message).trim().length < 5) return res.status(400).json({ error: 'Write a message first' });
  await q('insert into messages(name,email,message) values($1,$2,$3)', [String(name || '').slice(0, 80), String(email || '').slice(0, 120), String(message).slice(0, 2000)]);
  res.json({ ok: true });
}));

// ---------- admin ----------
// Set ADMIN_PASSWORD in Render. Login returns a signed token that expires after 12 hours.
const ADMIN_PW = process.env.ADMIN_PASSWORD || '';
const hmac = v => crypto.createHmac('sha256', 'll-admin:' + ADMIN_PW).update(String(v)).digest('hex');
const sha = v => crypto.createHash('sha256').update(String(v)).digest();
const adminToken = () => { const exp = Date.now() + 12 * 3600e3; return exp + '.' + hmac(exp); };
function adminOk(t) {
  const [exp, sig] = String(t || '').split('.');
  if (!exp || !sig || +exp < Date.now()) return false;
  const good = hmac(exp);
  return sig.length === good.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(good));
}
const needAdmin = (req, res, next) =>
  ADMIN_PW && adminOk((req.headers.authorization || '').replace('Bearer ', '')) ? next()
  : res.status(401).json({ error: 'Admin login required' });

const tries = new Map(); // ip -> [count, resetAt]
app.post('/api/admin/login', wrap(async (req, res) => {
  if (!ADMIN_PW) return res.status(503).json({ error: 'ADMIN_PASSWORD is not set on the server' });
  const ip = (req.headers['x-forwarded-for'] || req.ip || '').split(',')[0].trim(), now = Date.now();
  let t = tries.get(ip);
  if (!t || t[1] < now) tries.set(ip, t = [0, now + 15 * 60e3]);
  if (t[0] >= 8) return res.status(429).json({ error: 'Too many attempts. Try again in 15 minutes.' });
  if (!crypto.timingSafeEqual(sha(req.body.password || ''), sha(ADMIN_PW))) {
    t[0]++;
    return res.status(401).json({ error: 'Wrong password' });
  }
  tries.delete(ip);
  res.json({ token: adminToken() });
}));

app.get('/api/admin/stats', needAdmin, wrap(async (_req, res) => {
  const t = (await q(`select
    (select count(*) from bases)::int bases, (select count(*) from users)::int users,
    (select coalesce(sum(views),0) from bases)::int views, (select count(*) from ll_ratings)::int ratings,
    (select count(*) from messages where not is_read)::int unread,
    (select count(*) from bases where created_at > now() - interval '7 days')::int bases_week`)).rows[0];
  const levels = (await q('select kind, level, count(*)::int n from bases group by 1,2 order by 1,2')).rows;
  res.json({ totals: t, levels });
}));

app.get('/api/admin/bases', needAdmin, wrap(async (req, res) => {
  const p = [], where = [];
  const s = String(req.query.search || '').trim();
  if (s) { p.push('%' + s + '%'); where.push(`(b.title ilike $${p.length} or b.author ilike $${p.length} or u.email ilike $${p.length})`); }
  if (req.query.kind === 'th' || req.query.kind === 'bh') { p.push(req.query.kind); where.push(`b.kind=$${p.length}`); }
  if (parseInt(req.query.level)) { p.push(parseInt(req.query.level)); where.push(`b.level=$${p.length}`); }
  const page = Math.max(0, parseInt(req.query.page) || 0);
  const rows = (await q(`select b.id,b.kind,b.level,b.tags,b.title,b.link,b.author,b.views,b.created_at,u.email,
      (select count(*) from ll_ratings r where r.base_id=b.id)::int rcount,
      (select coalesce(avg(stars),0)::float from ll_ratings r where r.base_id=b.id) ravg
    from bases b left join users u on u.id=b.user_id
    ${where.length ? 'where ' + where.join(' and ') : ''}
    order by b.created_at desc limit 31 offset ${page * 30}`, p)).rows;
  res.json({ bases: rows.slice(0, 30), more: rows.length > 30 });
}));

app.patch('/api/admin/bases/:id', needAdmin, wrap(async (req, res) => {
  const id = parseInt(req.params.id) || 0;
  const cur = (await q('select kind from bases where id=$1', [id])).rows[0];
  if (!cur) return res.status(404).json({ error: 'Base not found' });
  const [lo, hi] = cur.kind === 'th' ? [3, 19] : [3, 10];
  const level = parseInt(req.body.level);
  if (!(level >= lo && level <= hi)) return res.status(400).json({ error: 'Invalid level' });
  const tags = (Array.isArray(req.body.tags) ? req.body.tags : []).filter(t => TAGS.includes(t)).slice(0, 4);
  const title = String(req.body.title || '').trim().slice(0, 60) || `${cur.kind === 'th' ? 'TH' : 'BH'}${level} base`;
  await q('update bases set title=$1, level=$2, tags=$3 where id=$4', [title, level, tags, id]);
  res.json({ ok: true });
}));

app.delete('/api/admin/bases/:id', needAdmin, wrap(async (req, res) => {
  await q('delete from bases where id=$1', [parseInt(req.params.id) || 0]);
  res.json({ ok: true });
}));

app.get('/api/admin/messages', needAdmin, wrap(async (_req, res) => {
  res.json({ messages: (await q('select id,name,email,message,is_read,created_at from messages order by created_at desc limit 200')).rows });
}));
app.post('/api/admin/messages/:id/read', needAdmin, wrap(async (req, res) => {
  await q('update messages set is_read=$1 where id=$2', [req.body.read !== false, parseInt(req.params.id) || 0]);
  res.json({ ok: true });
}));
app.delete('/api/admin/messages/:id', needAdmin, wrap(async (req, res) => {
  await q('delete from messages where id=$1', [parseInt(req.params.id) || 0]);
  res.json({ ok: true });
}));

app.get('/api/admin/users', needAdmin, wrap(async (req, res) => {
  const p = [], s = String(req.query.search || '').trim();
  if (s) p.push('%' + s + '%');
  res.json({ users: (await q(`select u.id,u.email,u.coc_name,u.coc_tag,u.banned,u.created_at,
      (select count(*) from bases b where b.user_id=u.id)::int bases
    from users u ${s ? 'where u.email ilike $1 or u.coc_name ilike $1' : ''}
    order by u.created_at desc limit 200`, p)).rows });
}));
app.post('/api/admin/users/:id/ban', needAdmin, wrap(async (req, res) => {
  await q('update users set banned=$1 where id=$2', [!!req.body.banned, parseInt(req.params.id) || 0]);
  res.json({ ok: true });
}));
app.delete('/api/admin/users/:id/bases', needAdmin, wrap(async (req, res) => {
  const r = await q('delete from bases where user_id=$1', [parseInt(req.params.id) || 0]);
  res.json({ deleted: r.rowCount });
}));

// ---------- static ----------
app.use('/townhall', express.static(path.join(__dirname, 'townhall'), { maxAge: '7d' }));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));
app.get('/admin', (_req, res) => res.set('X-Robots-Tag', 'noindex').sendFile(path.join(__dirname, 'admin.html')));

const PORT = process.env.PORT || 3000;
init().then(() => app.listen(PORT, () => console.log('LayoutLabs on ' + PORT)))
  .catch(e => { console.error('DB init failed', e); process.exit(1); });
