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
  await q(`create table if not exists ratings(
    base_id int references bases(id) on delete cascade,
    user_id int references users(id) on delete cascade,
    stars int not null check (stars between 1 and 5),
    primary key(base_id, user_id))`);
  await q(`create table if not exists messages(
    id serial primary key, name text, email text, message text,
    created_at timestamptz default now())`);
}

// ---------- helpers ----------
const TAGS = ['War', 'Farming', 'Hybrid', 'Legend League', 'Trophy', 'Anti 3 Star', 'Anti Air', 'Anti Ground', 'CWL', 'Troll', 'Dark Elixir'];
const LINK_RE = /^https:\/\/link\.clashofclans\.com\/[^\s]+$/i;

async function auth(req, _res, next) {
  const t = (req.headers.authorization || '').replace('Bearer ', '');
  req.user = null;
  if (t) req.user = (await q('select * from users where token=$1', [t])).rows[0] || null;
  next();
}
const needUser = (req, res, next) => req.user ? next() : res.status(401).json({ error: 'Login first' });
const wrap = fn => (req, res) => fn(req, res).catch(e => { console.error(e); res.status(500).json({ error: 'Server error' }); });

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
        (select coalesce(sum(stars),0)::int from ratings r where r.base_id=b.id) as rsum,
        (select count(*) from ratings r where r.base_id=b.id)::int as rcount,
        (select stars from ratings r where r.base_id=b.id and r.user_id=$1) as mine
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
  await q(`insert into ratings(base_id,user_id,stars) values($1,$2,$3)
           on conflict (base_id,user_id) do update set stars=excluded.stars`, [id, req.user.id, stars]);
  const r = (await q('select coalesce(sum(stars),0)::int rsum, count(*)::int rcount from ratings where base_id=$1', [id])).rows[0];
  res.json({ ...r, mine: stars });
}));

app.post('/api/contact', wrap(async (req, res) => {
  const { name, email, message } = req.body;
  if (!message || String(message).trim().length < 5) return res.status(400).json({ error: 'Write a message first' });
  await q('insert into messages(name,email,message) values($1,$2,$3)', [String(name || '').slice(0, 80), String(email || '').slice(0, 120), String(message).slice(0, 2000)]);
  res.json({ ok: true });
}));

// ---------- static ----------
app.use('/townhall', express.static(path.join(__dirname, 'townhall'), { maxAge: '7d' }));
app.get('/', (_req, res) => res.sendFile(path.join(__dirname, 'index.html')));

const PORT = process.env.PORT || 3000;
init().then(() => app.listen(PORT, () => console.log('LayoutLabs on ' + PORT)))
  .catch(e => { console.error('DB init failed', e); process.exit(1); });
