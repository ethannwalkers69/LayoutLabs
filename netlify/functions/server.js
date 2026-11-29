'use strict';

/**
 * Clash Base Vault: single Netlify Function serving the whole API (Neon Postgres).
 * Routes (under /api/*, rewritten to this function by netlify.toml):
 *   GET  /api/health
 *   GET  /api/meta
 *   GET  /api/bases                 list / search / filter / sort / paginate
 *   POST /api/bases                 submit a base (anonymous)
 *   GET  /api/bases/:id             details (does NOT change views)
 *   PUT  /api/bases/:id             update (requires X-Edit-Token header)
 *   POST /api/bases/:id/view        count a view (de-duplicated)
 *   POST /api/bases/:id/rate        rate 1-5 (one rating per visitor fingerprint)
 *   GET  /api/bases/:id/related     related bases
 */

const crypto = require('crypto');
const { neon } = require('@neondatabase/serverless');

/* ------------------------------------------------------------------ */
/* Configuration                                                       */
/* ------------------------------------------------------------------ */

function intEnv(name, min, max, fallback) {
  const n = parseInt(process.env[name], 10);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

const CATEGORIES = ['War Base', 'Farming Base', 'Trophy Base', 'Hybrid Base', 'Builder Base', 'Clan Capital', 'Other'];
const MAX_TOWN_HALL = intEnv('MAX_TOWN_HALL', 1, 40, 18);

// Accounts are optional. Set REQUIRE_LOGIN=true to require login for submitting and rating.
const REQUIRE_LOGIN = String(process.env.REQUIRE_LOGIN || '').toLowerCase() === 'true';
const OTP_TTL_MINUTES = 10;
const OTP_MAX_ATTEMPTS = 5;
const SESSION_DAYS = 30;

const LIMITS = {
  submit: { max: 5, windowSec: 3600 },
  edit: { max: 20, windowSec: 3600 },
  rate: { max: 40, windowSec: 3600 },
  view: { max: 200, windowSec: 3600 },
  otpIp: { max: 10, windowSec: 3600 },
  otpEmail: { max: 5, windowSec: 3600 },
  verify: { max: 30, windowSec: 3600 },
};

const MAX_BODY_BYTES = 5 * 1024 * 1024; // Netlify's hard limit is ~6 MB
const MAX_IMAGE_BYTES = 3 * 1024 * 1024;
const PAGE_SIZE_DEFAULT = 12;
const PAGE_SIZE_MAX = 24;

// Public columns only: edit_token_hash and image_public_id are never selected for visitors.
const COLS = 'id, title, town_hall_level, category, description, base_link, image_url, date, views, rating_average, rating_count, updated, created_at';

const SORTS = {
  newest: 'date DESC, id DESC',
  views: 'views DESC, id DESC',
  rating: 'rating_average DESC, rating_count DESC, id DESC',
  updated: 'updated DESC, id DESC',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

class HttpError extends Error {
  constructor(status, code, message, fields, headers) {
    super(message);
    this.status = status;
    this.code = code;
    this.fields = fields || null;
    this.headers = headers || {};
  }
}

function json(status, payload, extraHeaders = {}) {
  return {
    statusCode: status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extraHeaders,
    },
    body: JSON.stringify(payload),
  };
}

const ok = (data, status = 200, extra = {}) => json(status, { success: true, data, ...extra });

function getHeader(event, name) {
  const headers = event.headers || {};
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) if (key.toLowerCase() === lower) return headers[key];
  return '';
}

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const hmac = (v) => crypto.createHmac('sha256', process.env.APP_SECRET).update(v).digest('hex');

function clientFingerprint(event) {
  const ip =
    getHeader(event, 'x-nf-client-connection-ip') ||
    String(getHeader(event, 'x-forwarded-for')).split(',')[0].trim() ||
    'unknown';
  const ua = String(getHeader(event, 'user-agent')).slice(0, 200);
  return { ipHash: hmac('ip:' + ip), visitorHash: hmac('visitor:' + ip + '|' + ua) };
}

function parseId(raw) {
  if (typeof raw !== 'string' || !UUID_RE.test(raw)) throw new HttpError(400, 'INVALID_ID', 'The base id is not valid.');
  return raw.toLowerCase();
}

const round1 = (n) => Math.round((Number(n) || 0) * 10) / 10;
const iso = (v) => (v ? new Date(v).toISOString() : null);

function parseBody(event) {
  if (!event.body) return {};
  if (!/^application\/json/i.test(String(getHeader(event, 'content-type')))) {
    throw new HttpError(415, 'UNSUPPORTED_MEDIA_TYPE', 'Content-Type must be application/json.');
  }
  let raw = event.body;
  if (event.isBase64Encoded) raw = Buffer.from(raw, 'base64').toString('utf8');
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY_BYTES) throw new HttpError(413, 'PAYLOAD_TOO_LARGE', 'The request is too large.');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    throw new HttpError(400, 'INVALID_JSON', 'The request body must be valid JSON.');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'INVALID_JSON', 'The request body must be a JSON object.');
  }
  return parsed;
}

/* ------------------------------------------------------------------ */
/* Sanitising and validation                                           */
/* ------------------------------------------------------------------ */

function cleanText(input, multiline = false) {
  if (typeof input !== 'string') return '';
  let s = input
    .slice(0, 10000)
    .normalize('NFC')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F\u200B-\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/[<>]/g, '');
  if (multiline) s = s.replace(/\r\n?/g, '\n').replace(/[ \t]+/g, ' ').replace(/\n{3,}/g, '\n\n');
  else s = s.replace(/\s+/g, ' ');
  return s.trim();
}

function validateBaseLink(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return { error: 'The Clash of Clans base link is required.' };
  if (raw.length > 2000) return { error: 'The base link is too long.' };
  let u;
  try {
    u = new URL(raw.trim());
  } catch (e) {
    return { error: 'Enter a valid link.' };
  }
  if (u.protocol !== 'https:' || u.hostname !== 'link.clashofclans.com' || u.username || u.password || u.port) {
    return { error: 'The link must be an official https://link.clashofclans.com base link.' };
  }
  if (u.searchParams.get('action') !== 'OpenLayout' || !u.searchParams.get('id')) {
    return { error: 'This does not look like a base layout link (it must contain action=OpenLayout&id=...).' };
  }
  return { value: u.toString() };
}

function cloudinaryConfigured() {
  return Boolean(process.env.CLOUDINARY_CLOUD_NAME && process.env.CLOUDINARY_API_KEY && process.env.CLOUDINARY_API_SECRET);
}

function checkImageDataUrl(s) {
  if (typeof s !== 'string') return { error: 'Invalid image.' };
  if (s.length > Math.ceil(MAX_IMAGE_BYTES * 1.4) + 100) return { error: 'The image is too large (max 3 MB after resizing).' };
  const m = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/]+={0,2})$/.exec(s);
  if (!m) return { error: 'The image must be a JPG, PNG or WebP file.' };
  const padding = (m[2].match(/=+$/) || [''])[0].length;
  const bytes = Math.floor((m[2].length * 3) / 4) - padding;
  if (bytes > MAX_IMAGE_BYTES) return { error: 'The image is too large (max 3 MB after resizing).' };
  if (bytes < 100) return { error: 'The image appears to be empty.' };
  return { value: s };
}

function validateBase(body) {
  const errors = {};
  const value = {};

  const title = cleanText(body.title);
  if (title.length < 3 || title.length > 80) errors.title = 'Title must be between 3 and 80 characters.';
  else value.title = title;

  let th = NaN;
  if (typeof body.townHallLevel === 'number') th = body.townHallLevel;
  else if (typeof body.townHallLevel === 'string' && /^\d{1,2}$/.test(body.townHallLevel)) th = parseInt(body.townHallLevel, 10);
  if (!Number.isInteger(th) || th < 1 || th > MAX_TOWN_HALL) errors.townHallLevel = `Town Hall level must be a whole number from 1 to ${MAX_TOWN_HALL}.`;
  else value.townHallLevel = th;

  if (typeof body.category !== 'string' || !CATEGORIES.includes(body.category)) errors.category = 'Choose a valid category.';
  else value.category = body.category;

  if (body.description == null || body.description === '') value.description = '';
  else if (typeof body.description !== 'string') errors.description = 'Description must be text.';
  else {
    const d = cleanText(body.description, true);
    if (d.length > 1000) errors.description = 'Description can be at most 1000 characters.';
    else value.description = d;
  }

  const link = validateBaseLink(body.baseLink);
  if (link.error) errors.baseLink = link.error;
  else value.baseLink = link.value;

  if (body.image != null && body.image !== '') {
    if (!cloudinaryConfigured()) errors.image = 'Image uploads are not enabled on this server.';
    else {
      const img = checkImageDataUrl(body.image);
      if (img.error) errors.image = img.error;
      else value.image = img.value;
    }
  }
  value.removeImage = body.removeImage === true;

  if (Object.keys(errors).length) throw new HttpError(400, 'VALIDATION_ERROR', 'Please fix the highlighted fields.', errors);
  return value;
}

/* ------------------------------------------------------------------ */
/* Neon Postgres (HTTP driver, cached across warm invocations)         */
/* ------------------------------------------------------------------ */

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS bases (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    title TEXT NOT NULL,
    town_hall_level INTEGER NOT NULL,
    category TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    base_link TEXT NOT NULL UNIQUE,
    image_url TEXT,
    image_public_id TEXT,
    date TIMESTAMPTZ NOT NULL DEFAULT now(),
    views INTEGER NOT NULL DEFAULT 0,
    rating_average NUMERIC(3,2) NOT NULL DEFAULT 0,
    rating_count INTEGER NOT NULL DEFAULT 0,
    updated TIMESTAMPTZ NOT NULL DEFAULT now(),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    edit_token_hash TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS ratings (
    base_id UUID NOT NULL REFERENCES bases(id) ON DELETE CASCADE,
    voter_hash TEXT NOT NULL,
    value SMALLINT NOT NULL CHECK (value BETWEEN 1 AND 5),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (base_id, voter_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS view_log (
    base_id UUID NOT NULL REFERENCES bases(id) ON DELETE CASCADE,
    visitor_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (base_id, visitor_hash)
  )`,
  `CREATE TABLE IF NOT EXISTS rate_limits (
    key TEXT PRIMARY KEY,
    count INTEGER NOT NULL DEFAULT 0,
    expire_at TIMESTAMPTZ NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS users (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    email TEXT NOT NULL UNIQUE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_login_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS otp_codes (
    email TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  )`,
  `CREATE TABLE IF NOT EXISTS sessions (
    token_hash TEXT PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    expires_at TIMESTAMPTZ NOT NULL
  )`,
  'ALTER TABLE bases ADD COLUMN IF NOT EXISTS user_id UUID REFERENCES users(id) ON DELETE SET NULL',
  'CREATE INDEX IF NOT EXISTS bases_user_idx ON bases (user_id)',
  'CREATE INDEX IF NOT EXISTS bases_date_idx ON bases (date DESC)',
  'CREATE INDEX IF NOT EXISTS bases_views_idx ON bases (views DESC)',
  'CREATE INDEX IF NOT EXISTS bases_rating_idx ON bases (rating_average DESC, rating_count DESC)',
  'CREATE INDEX IF NOT EXISTS bases_updated_idx ON bases (updated DESC)',
  'CREATE INDEX IF NOT EXISTS bases_th_cat_idx ON bases (town_hall_level, category)',
];

let sqlClient = null;
let schemaPromise = null;

async function getDb() {
  const missing = ['DATABASE_URL', 'APP_SECRET'].filter((k) => !process.env[k]);
  if (missing.length) {
    console.error('Missing environment variables: ' + missing.join(', '));
    throw new HttpError(500, 'SERVER_MISCONFIGURED', 'The server is not configured correctly.');
  }
  if (!sqlClient) {
    try {
      sqlClient = neon(process.env.DATABASE_URL);
    } catch (e) {
      console.error('Invalid DATABASE_URL.');
      throw new HttpError(500, 'SERVER_MISCONFIGURED', 'The server is not configured correctly.');
    }
  }
  if (!schemaPromise) {
    const db = sqlClient;
    schemaPromise = (async () => {
      for (const stmt of SCHEMA) {
        try {
          await db.query(stmt);
        } catch (e) {
          // Two cold starts creating the same table at once: safe to ignore.
          if (!e || (e.code !== '23505' && e.code !== '42P07' && e.code !== '42701')) throw e;
        }
      }
    })().catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  try {
    await schemaPromise;
  } catch (err) {
    console.error('Database setup failed:', err && err.name, err && err.code);
    throw new HttpError(503, 'DB_UNAVAILABLE', 'The database is temporarily unavailable. Please try again shortly.');
  }
  return sqlClient;
}

/* ------------------------------------------------------------------ */
/* Abuse prevention                                                    */
/* ------------------------------------------------------------------ */

async function rateLimit(db, action, ipHash) {
  const { max, windowSec } = LIMITS[action];
  const windowId = Math.floor(Date.now() / (windowSec * 1000));
  const key = `${action}:${ipHash}:${windowId}`;
  const expireAt = new Date((windowId + 1) * windowSec * 1000 + 60 * 1000).toISOString();

  const rows = await db.query(
    'INSERT INTO rate_limits (key, count, expire_at) VALUES ($1, 1, $2) ON CONFLICT (key) DO UPDATE SET count = rate_limits.count + 1 RETURNING count',
    [key, expireAt]
  );
  if (Math.random() < 0.02) {
    // Postgres has no TTL indexes, so tidy up old rows now and then.
    try {
      await db.query('DELETE FROM rate_limits WHERE expire_at < now()');
      await db.query("DELETE FROM view_log WHERE created_at < now() - interval '7 days'");
      await db.query('DELETE FROM sessions WHERE expires_at < now()');
      await db.query('DELETE FROM otp_codes WHERE expires_at < now()');
    } catch (e) {
      /* non-fatal */
    }
  }
  if (rows[0].count > max) {
    const retryAfter = Math.max(1, Math.ceil(((windowId + 1) * windowSec * 1000 - Date.now()) / 1000));
    throw new HttpError(429, 'RATE_LIMITED', 'Too many requests. Please try again later.', null, { 'Retry-After': String(retryAfter) });
  }
}

function tokenMatches(token, storedHash) {
  if (typeof token !== 'string' || typeof storedHash !== 'string') return false;
  const a = Buffer.from(sha256(token), 'hex');
  const b = Buffer.from(storedHash, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ------------------------------------------------------------------ */
/* Cloudinary (signed REST API, no SDK needed)                         */
/* ------------------------------------------------------------------ */

function cloudinarySign(params) {
  const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  return crypto.createHash('sha1').update(toSign + process.env.CLOUDINARY_API_SECRET).digest('hex');
}

async function uploadImage(dataUrl) {
  const timestamp = String(Math.floor(Date.now() / 1000));
  const folder = 'clash-bases';
  const form = new FormData();
  form.append('file', dataUrl);
  form.append('api_key', process.env.CLOUDINARY_API_KEY);
  form.append('timestamp', timestamp);
  form.append('folder', folder);
  form.append('signature', cloudinarySign({ folder, timestamp }));

  let res;
  try {
    res = await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(process.env.CLOUDINARY_CLOUD_NAME)}/image/upload`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(20000),
    });
  } catch (err) {
    console.error('Cloudinary upload request failed:', err && err.name);
    throw new HttpError(502, 'UPLOAD_FAILED', 'The image could not be uploaded. Please try again.');
  }
  let data = null;
  try {
    data = await res.json();
  } catch (e) {
    /* ignore */
  }
  if (!res.ok || !data || !data.secure_url) {
    console.error('Cloudinary upload rejected with status ' + res.status);
    throw new HttpError(502, 'UPLOAD_FAILED', 'The image could not be uploaded. Please try again.');
  }
  return { url: data.secure_url, publicId: data.public_id };
}

async function destroyImage(publicId) {
  if (!publicId || !cloudinaryConfigured()) return;
  try {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const form = new FormData();
    form.append('public_id', publicId);
    form.append('api_key', process.env.CLOUDINARY_API_KEY);
    form.append('timestamp', timestamp);
    form.append('signature', cloudinarySign({ public_id: publicId, timestamp }));
    await fetch(`https://api.cloudinary.com/v1_1/${encodeURIComponent(process.env.CLOUDINARY_CLOUD_NAME)}/image/destroy`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    console.error('Cloudinary cleanup failed (non-fatal).');
  }
}

/* ------------------------------------------------------------------ */
/* Public shape of a base                                              */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/* Accounts: email one-time codes (optional login / register)          */
/* ------------------------------------------------------------------ */

const SESSION_COOKIE_RE = /(?:^|;\s*)cbv_session=([a-f0-9]{64})(?:;|$)/;
const mailConfigured = () => Boolean(process.env.BREVO_API_KEY && process.env.MAIL_FROM_EMAIL);
const authAvailable = () => mailConfigured() || process.env.NETLIFY_DEV === 'true';

function safeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
}

function validateEmail(raw) {
  const e = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (e.length < 5 || e.length > 254 || !/^[^\s@<>"]+@[^\s@<>"]+\.[^\s@<>"]{2,}$/.test(e)) return null;
  return e;
}

async function getSessionUser(db, event) {
  const m = SESSION_COOKIE_RE.exec(String(getHeader(event, 'cookie') || ''));
  if (!m) return null;
  const rows = await db.query(
    'SELECT u.id, u.email FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = $1 AND s.expires_at > now()',
    [sha256(m[1])]
  );
  return rows[0] || null;
}

function sessionCookie(event, token, maxAgeSec) {
  const secure = getHeader(event, 'x-forwarded-proto') === 'https' ? '; Secure' : '';
  return `cbv_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`;
}

function requireUser(client) {
  if (!client.user) throw new HttpError(401, 'LOGIN_REQUIRED', 'Please log in to continue.');
  return client.user;
}

async function sendOtpEmail(email, code) {
  if (!mailConfigured()) {
    console.log(`[dev only] Login code for ${email}: ${code}`); // only reachable under netlify dev
    return;
  }
  let res;
  try {
    res = await fetch('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': process.env.BREVO_API_KEY, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        sender: { name: process.env.MAIL_FROM_NAME || 'Clash Base Vault', email: process.env.MAIL_FROM_EMAIL },
        to: [{ email }],
        subject: `Your Clash Base Vault code: ${code}`,
        textContent: `Your login code is ${code}. It expires in ${OTP_TTL_MINUTES} minutes. If you did not request it, you can ignore this email.`,
        htmlContent: `<p>Your Clash Base Vault login code is:</p><p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p><p>It expires in ${OTP_TTL_MINUTES} minutes. If you did not request it, you can ignore this email.</p>`,
      }),
      signal: AbortSignal.timeout(10000),
    });
  } catch (err) {
    console.error('Email request failed:', err && err.name);
    throw new HttpError(502, 'EMAIL_FAILED', 'We could not send the code. Please try again.');
  }
  if (!res.ok) {
    console.error('Email provider rejected the request with status ' + res.status);
    throw new HttpError(502, 'EMAIL_FAILED', 'We could not send the code. Please try again.');
  }
}

async function requestOtp(db, event, client) {
  await rateLimit(db, 'otpIp', client.ipHash);
  const body = parseBody(event);
  const email = validateEmail(body.email);
  if (!email) throw new HttpError(400, 'VALIDATION_ERROR', 'Enter a valid email address.', { email: 'Enter a valid email address.' });
  if (!authAvailable()) throw new HttpError(503, 'AUTH_UNAVAILABLE', 'Email login is not enabled on this server.');
  await rateLimit(db, 'otpEmail', hmac('email:' + email));

  const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
  const rows = await db.query(
    `INSERT INTO otp_codes (email, code_hash, expires_at, attempts, created_at)
     VALUES ($1, $2, now() + interval '${OTP_TTL_MINUTES} minutes', 0, now())
     ON CONFLICT (email) DO UPDATE SET code_hash = EXCLUDED.code_hash, expires_at = EXCLUDED.expires_at, attempts = 0, created_at = now()
     WHERE otp_codes.created_at < now() - interval '60 seconds'
     RETURNING email`,
    [email, hmac('otp:' + email + ':' + code)]
  );
  if (!rows.length) {
    throw new HttpError(429, 'OTP_COOLDOWN', 'Please wait a minute before requesting another code.', null, { 'Retry-After': '60' });
  }
  try {
    await sendOtpEmail(email, code);
  } catch (err) {
    await db.query('DELETE FROM otp_codes WHERE email = $1', [email]);
    throw err;
  }
  return ok({ sent: true, expiresInMinutes: OTP_TTL_MINUTES });
}

async function verifyOtp(db, event, client) {
  await rateLimit(db, 'verify', client.ipHash);
  const body = parseBody(event);
  const email = validateEmail(body.email);
  const code = typeof body.code === 'string' ? body.code.trim() : '';
  if (!email) throw new HttpError(400, 'VALIDATION_ERROR', 'Enter a valid email address.', { email: 'Enter a valid email address.' });
  if (!/^\d{6}$/.test(code)) throw new HttpError(400, 'VALIDATION_ERROR', 'Enter the 6-digit code.', { code: 'Enter the 6-digit code.' });

  // Count the attempt first, atomically, so guesses cannot be raced.
  const rows = await db.query(
    'UPDATE otp_codes SET attempts = attempts + 1 WHERE email = $1 AND expires_at > now() AND attempts < $2 RETURNING code_hash',
    [email, OTP_MAX_ATTEMPTS]
  );
  const expiredMsg = 'This code has expired or was tried too many times. Request a new code.';
  if (!rows.length) throw new HttpError(400, 'OTP_EXPIRED', expiredMsg, { code: expiredMsg });

  const expected = hmac('otp:' + email + ':' + code);
  const wrong = () => new HttpError(400, 'INVALID_OTP', 'That code is not correct.', { code: 'That code is not correct.' });
  if (!safeEqualHex(expected, rows[0].code_hash)) throw wrong();
  const used = await db.query('DELETE FROM otp_codes WHERE email = $1 AND code_hash = $2 RETURNING email', [email, expected]);
  if (!used.length) throw wrong(); // single use

  const users = await db.query(
    'INSERT INTO users (email) VALUES ($1) ON CONFLICT (email) DO UPDATE SET last_login_at = now() RETURNING id, email, (xmax = 0) AS is_new',
    [email]
  );
  const token = crypto.randomBytes(32).toString('hex');
  await db.query(`INSERT INTO sessions (token_hash, user_id, expires_at) VALUES ($1, $2, now() + interval '${SESSION_DAYS} days')`, [sha256(token), users[0].id]);
  return json(200, { success: true, data: { user: { id: users[0].id, email: users[0].email }, isNew: Boolean(users[0].is_new) } }, {
    'Set-Cookie': sessionCookie(event, token, SESSION_DAYS * 86400),
  });
}

async function logout(db, event) {
  const m = SESSION_COOKIE_RE.exec(String(getHeader(event, 'cookie') || ''));
  if (m) await db.query('DELETE FROM sessions WHERE token_hash = $1', [sha256(m[1])]);
  return json(200, { success: true, data: { loggedOut: true } }, { 'Set-Cookie': sessionCookie(event, '', 0) });
}

function me(client) {
  return ok({ user: client.user ? { id: client.user.id, email: client.user.email } : null });
}

async function myBases(db, client) {
  const user = requireUser(client);
  const rows = await db.query(`SELECT ${COLS} FROM bases WHERE user_id = $1 ORDER BY updated DESC, id DESC LIMIT 100`, [user.id]);
  return ok(rows.map(toPublic));
}

function thumbFrom(url) {
  if (!url) return null;
  return url.includes('/upload/') ? url.replace('/upload/', '/upload/c_fill,g_auto,w_480,h_360,q_auto,f_auto/') : url;
}

function toPublic(r) {
  return {
    _id: String(r.id),
    title: r.title,
    townHallLevel: r.town_hall_level,
    category: r.category,
    description: r.description || '',
    baseLink: r.base_link,
    imageUrl: r.image_url || null,
    thumbUrl: thumbFrom(r.image_url),
    date: iso(r.date),
    views: r.views || 0,
    ratingAverage: round1(r.rating_average),
    ratingCount: r.rating_count || 0,
    updated: iso(r.updated),
    createdAt: iso(r.created_at),
  };
}

const duplicateError = () =>
  new HttpError(409, 'DUPLICATE_BASE', 'This base link has already been shared.', { baseLink: 'This base link has already been shared.' });

/* ------------------------------------------------------------------ */
/* Route handlers                                                      */
/* ------------------------------------------------------------------ */

async function health(db) {
  await db.query('SELECT 1');
  return ok({ status: 'ok', time: new Date().toISOString() });
}

async function getMeta(db) {
  const [thRows, catRows] = await Promise.all([
    db.query('SELECT town_hall_level AS k, COUNT(*)::int AS n FROM bases GROUP BY town_hall_level'),
    db.query('SELECT category AS k, COUNT(*)::int AS n FROM bases GROUP BY category'),
  ]);
  const thMap = new Map(thRows.map((r) => [r.k, r.n]));
  const catMap = new Map(catRows.map((r) => [r.k, r.n]));
  const townHalls = [];
  for (let level = 1; level <= MAX_TOWN_HALL; level++) townHalls.push({ level, count: thMap.get(level) || 0 });
  return ok({
    maxTownHall: MAX_TOWN_HALL,
    categories: CATEGORIES.map((name) => ({ name, count: catMap.get(name) || 0 })),
    townHalls,
    total: thRows.reduce((sum, r) => sum + r.n, 0),
    imageUploads: cloudinaryConfigured(),
    auth: authAvailable(),
    requireLogin: REQUIRE_LOGIN,
  });
}

async function listBases(db, event) {
  const q = event.queryStringParameters || {};
  const where = [];
  const params = [];

  if (q.townHall != null && q.townHall !== '') {
    const th = /^\d{1,2}$/.test(String(q.townHall)) ? parseInt(q.townHall, 10) : NaN;
    if (!Number.isInteger(th) || th < 1 || th > MAX_TOWN_HALL) throw new HttpError(400, 'INVALID_FILTER', 'Invalid Town Hall level.');
    params.push(th);
    where.push(`town_hall_level = $${params.length}`);
  }
  if (q.category != null && q.category !== '') {
    if (!CATEGORIES.includes(q.category)) throw new HttpError(400, 'INVALID_FILTER', 'Invalid category.');
    params.push(q.category);
    where.push(`category = $${params.length}`);
  }
  if (q.search != null && q.search !== '') {
    const s = cleanText(String(q.search)).slice(0, 80);
    if (s) {
      params.push('%' + s.replace(/[\\%_]/g, '\\$&') + '%');
      where.push(`title ILIKE $${params.length}`);
    }
  }

  const sortKey = q.sort == null || q.sort === '' ? 'newest' : q.sort;
  if (!Object.prototype.hasOwnProperty.call(SORTS, sortKey)) throw new HttpError(400, 'INVALID_SORT', 'Invalid sort option.');

  let page = 1;
  if (q.page != null && q.page !== '') {
    page = /^\d{1,4}$/.test(String(q.page)) ? parseInt(q.page, 10) : NaN;
    if (!Number.isInteger(page) || page < 1) throw new HttpError(400, 'INVALID_PAGE', 'Invalid page number.');
  }
  let limit = PAGE_SIZE_DEFAULT;
  if (q.limit != null && q.limit !== '') {
    limit = /^\d{1,3}$/.test(String(q.limit)) ? parseInt(q.limit, 10) : NaN;
    if (!Number.isInteger(limit) || limit < 1 || limit > PAGE_SIZE_MAX) throw new HttpError(400, 'INVALID_LIMIT', `Limit must be 1-${PAGE_SIZE_MAX}.`);
  }

  const w = where.length ? 'WHERE ' + where.join(' AND ') : '';
  // ORDER BY comes from a whitelist; LIMIT/OFFSET are validated integers.
  const [countRows, rows] = await Promise.all([
    db.query(`SELECT COUNT(*)::int AS n FROM bases ${w}`, params),
    db.query(`SELECT ${COLS} FROM bases ${w} ORDER BY ${SORTS[sortKey]} LIMIT ${limit} OFFSET ${(page - 1) * limit}`, params),
  ]);
  const total = countRows[0].n;
  const totalPages = Math.max(1, Math.ceil(total / limit));
  return ok(rows.map(toPublic), 200, { pagination: { page, limit, total, totalPages, hasMore: page < totalPages } });
}

async function getBase(db, idRaw, client) {
  const id = parseId(idRaw);
  const rows = await db.query(`SELECT ${COLS}, user_id FROM bases WHERE id = $1`, [id]);
  if (!rows.length) throw new HttpError(404, 'NOT_FOUND', 'Base not found.');
  const out = toPublic(rows[0]);
  out.isOwner = Boolean(client.user && rows[0].user_id && rows[0].user_id === client.user.id);
  return ok(out);
}

async function relatedBases(db, idRaw) {
  const id = parseId(idRaw);
  const base = await db.query('SELECT category, town_hall_level FROM bases WHERE id = $1', [id]);
  if (!base.length) throw new HttpError(404, 'NOT_FOUND', 'Base not found.');
  const rows = await db.query(
    `SELECT ${COLS} FROM bases
     WHERE id <> $1 AND (category = $2 OR town_hall_level = $3)
     ORDER BY (CASE WHEN category = $2 THEN 3 ELSE 0 END
             + CASE WHEN town_hall_level = $3 THEN 4 ELSE 0 END
             - LEAST(3, ABS(town_hall_level - $3)) * 0.5) DESC, views DESC
     LIMIT 4`,
    [id, base[0].category, base[0].town_hall_level]
  );
  return ok(rows.map(toPublic));
}

async function createBase(db, event, client) {
  await rateLimit(db, 'submit', client.ipHash);
  if (REQUIRE_LOGIN) requireUser(client);
  const body = parseBody(event);
  if (typeof body.website === 'string' && body.website.trim() !== '') {
    throw new HttpError(400, 'SPAM_DETECTED', 'Submission rejected.'); // honeypot
  }
  const value = validateBase(body);

  if ((await db.query('SELECT 1 FROM bases WHERE base_link = $1', [value.baseLink])).length) throw duplicateError();

  let image = null;
  if (value.image) image = await uploadImage(value.image);

  const editToken = crypto.randomBytes(32).toString('hex');
  let rows;
  try {
    rows = await db.query(
      `INSERT INTO bases (title, town_hall_level, category, description, base_link, image_url, image_public_id, edit_token_hash, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING ${COLS}`,
      [value.title, value.townHallLevel, value.category, value.description, value.baseLink,
       image ? image.url : null, image ? image.publicId : null, sha256(editToken), // only the hash is stored
       client.user ? client.user.id : null]
    );
  } catch (err) {
    if (image) await destroyImage(image.publicId);
    if (err && err.code === '23505') throw duplicateError();
    throw err;
  }
  // The plain token is returned exactly once, here.
  return json(201, { success: true, data: toPublic(rows[0]), editToken });
}

async function updateBase(db, event, idRaw, client) {
  const id = parseId(idRaw);
  await rateLimit(db, 'edit', client.ipHash);

  const found = await db.query('SELECT edit_token_hash, user_id, image_url, image_public_id FROM bases WHERE id = $1', [id]);
  if (!found.length) throw new HttpError(404, 'NOT_FOUND', 'Base not found.');
  const existing = found[0];
  // Allowed if you are the logged-in owner, or you hold the secret edit token.
  const isOwner = Boolean(client.user && existing.user_id && existing.user_id === client.user.id);
  if (!isOwner) {
    const token = String(getHeader(event, 'x-edit-token') || '').trim();
    if (!/^[a-f0-9]{64}$/.test(token) || !tokenMatches(token, existing.edit_token_hash)) {
      throw new HttpError(403, 'INVALID_EDIT_TOKEN', 'The edit token is missing or invalid.');
    }
  }

  const value = validateBase(parseBody(event));
  if ((await db.query('SELECT 1 FROM bases WHERE base_link = $1 AND id <> $2', [value.baseLink, id])).length) throw duplicateError();

  let imageUrl = existing.image_url;
  let publicId = existing.image_public_id;
  let newImage = null;
  let oldPublicId = null;
  if (value.image) {
    newImage = await uploadImage(value.image);
    imageUrl = newImage.url;
    publicId = newImage.publicId;
    oldPublicId = existing.image_public_id;
  } else if (value.removeImage && existing.image_url) {
    imageUrl = null;
    publicId = null;
    oldPublicId = existing.image_public_id;
  }

  let rows;
  try {
    rows = await db.query(
      `UPDATE bases SET title = $2, town_hall_level = $3, category = $4, description = $5, base_link = $6,
         image_url = $7, image_public_id = $8, user_id = COALESCE(user_id, $9::uuid), updated = now()
       WHERE id = $1 RETURNING ${COLS}`, // "updated" is refreshed on every successful edit; a logged-in editor claims an unowned base
      [id, value.title, value.townHallLevel, value.category, value.description, value.baseLink, imageUrl, publicId,
       client.user ? client.user.id : null]
    );
  } catch (err) {
    if (newImage) await destroyImage(newImage.publicId);
    if (err && err.code === '23505') throw duplicateError();
    throw err;
  }
  if (!rows.length) throw new HttpError(404, 'NOT_FOUND', 'Base not found.');
  if (oldPublicId) await destroyImage(oldPublicId);
  return ok(toPublic(rows[0]));
}

async function countView(db, idRaw, client) {
  const id = parseId(idRaw);
  await rateLimit(db, 'view', client.ipHash);

  // One atomic statement: log the visit (at most once per visitor per 6h) and bump views only if it was logged.
  let rows;
  try {
    rows = await db.query(
      `WITH hit AS (
         INSERT INTO view_log (base_id, visitor_hash) VALUES ($1, $2)
         ON CONFLICT (base_id, visitor_hash) DO UPDATE SET created_at = now()
           WHERE view_log.created_at < now() - interval '6 hours'
         RETURNING 1
       )
       UPDATE bases SET views = views + (SELECT COUNT(*) FROM hit)::int
       WHERE id = $1
       RETURNING views, (SELECT COUNT(*) FROM hit)::int AS counted`,
      [id, client.visitorHash]
    );
  } catch (err) {
    if (err && err.code === '23503') throw new HttpError(404, 'NOT_FOUND', 'Base not found.');
    throw err;
  }
  if (!rows.length) throw new HttpError(404, 'NOT_FOUND', 'Base not found.');
  return ok({ views: rows[0].views, counted: rows[0].counted > 0 });
}

async function rateBase(db, event, idRaw, client) {
  const id = parseId(idRaw);
  await rateLimit(db, 'rate', client.ipHash);
  if (REQUIRE_LOGIN) requireUser(client);
  // Logged-in visitors get one rating per account; anonymous ones one per IP+User-Agent fingerprint.
  const voter = client.user ? hmac('user:' + client.user.id) : client.visitorHash;
  const body = parseBody(event);

  const rating = body.rating;
  if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) {
    throw new HttpError(400, 'INVALID_RATING', 'Rating must be a whole number from 1 to 5.', { rating: 'Rating must be a whole number from 1 to 5.' });
  }

  let up;
  try {
    up = await db.query(
      `INSERT INTO ratings (base_id, voter_hash, value) VALUES ($1, $2, $3)
       ON CONFLICT (base_id, voter_hash) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       RETURNING (xmax = 0) AS inserted`,
      [id, voter, rating]
    );
  } catch (err) {
    if (err && err.code === '23503') throw new HttpError(404, 'NOT_FOUND', 'Base not found.');
    throw err;
  }

  // Recompute from the source of truth so the average can never drift.
  const agg = await db.query(
    `UPDATE bases b SET rating_average = COALESCE(s.avg, 0), rating_count = s.cnt
     FROM (SELECT AVG(value)::numeric(3,2) AS avg, COUNT(*)::int AS cnt FROM ratings WHERE base_id = $1) s
     WHERE b.id = $1 RETURNING b.rating_average, b.rating_count`,
    [id]
  );
  const r = agg[0];
  return ok({ ratingAverage: round1(r.rating_average), ratingCount: r.rating_count, yourRating: rating, replacedPrevious: !up[0].inserted });
}

/* ------------------------------------------------------------------ */
/* Router                                                              */
/* ------------------------------------------------------------------ */

function routePath(event) {
  let p = event.path || '/';
  p = p.replace(/^\/\.netlify\/functions\/server/, '').replace(/^\/api/, '');
  return p.replace(/\/+$/, '') || '/';
}

const methodNotAllowed = (allowed) =>
  new HttpError(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.', null, { Allow: allowed.join(', ') });

async function route(event) {
  const method = (event.httpMethod || 'GET').toUpperCase();
  const parts = routePath(event).split('/').filter(Boolean);

  if (method === 'OPTIONS') return { statusCode: 204, headers: { Allow: 'GET, POST, PUT, OPTIONS' }, body: '' };

  const db = await getDb();
  const client = clientFingerprint(event);
  client.user = await getSessionUser(db, event);

  if (parts[0] === 'auth' && parts.length === 2) {
    const needs = { 'request-otp': 'POST', 'verify-otp': 'POST', logout: 'POST', me: 'GET' };
    if (!needs[parts[1]]) throw new HttpError(404, 'NOT_FOUND', 'Endpoint not found.');
    if (method !== needs[parts[1]]) throw methodNotAllowed([needs[parts[1]]]);
    if (parts[1] === 'request-otp') return requestOtp(db, event, client);
    if (parts[1] === 'verify-otp') return verifyOtp(db, event, client);
    if (parts[1] === 'logout') return logout(db, event);
    return me(client);
  }
  if (parts[0] === 'me' && parts[1] === 'bases' && parts.length === 2) {
    if (method !== 'GET') throw methodNotAllowed(['GET']);
    return myBases(db, client);
  }
  if (parts.length === 1 && parts[0] === 'health') {
    if (method !== 'GET') throw methodNotAllowed(['GET']);
    return health(db);
  }
  if (parts.length === 1 && parts[0] === 'meta') {
    if (method !== 'GET') throw methodNotAllowed(['GET']);
    return getMeta(db);
  }
  if (parts[0] === 'bases') {
    if (parts.length === 1) {
      if (method === 'GET') return listBases(db, event);
      if (method === 'POST') return createBase(db, event, client);
      throw methodNotAllowed(['GET', 'POST']);
    }
    if (parts.length === 2) {
      if (method === 'GET') return getBase(db, parts[1], client);
      if (method === 'PUT') return updateBase(db, event, parts[1], client);
      throw methodNotAllowed(['GET', 'PUT']);
    }
    if (parts.length === 3) {
      if (parts[2] === 'view') {
        if (method !== 'POST') throw methodNotAllowed(['POST']);
        return countView(db, parts[1], client);
      }
      if (parts[2] === 'rate') {
        if (method !== 'POST') throw methodNotAllowed(['POST']);
        return rateBase(db, event, parts[1], client);
      }
      if (parts[2] === 'related') {
        if (method !== 'GET') throw methodNotAllowed(['GET']);
        return relatedBases(db, parts[1]);
      }
    }
  }
  throw new HttpError(404, 'NOT_FOUND', 'Endpoint not found.');
}

exports.handler = async (event, context) => {
  if (context) context.callbackWaitsForEmptyEventLoop = false;
  try {
    return await route(event);
  } catch (err) {
    if (err instanceof HttpError) {
      const error = { code: err.code, message: err.message };
      if (err.fields) error.fields = err.fields;
      return json(err.status, { success: false, error }, err.headers);
    }
    const name = (err && err.name) || '';
    console.error('Unhandled error:', name, err && err.code, err && err.message);
    if (name === 'NeonDbError' || /fetch failed|ECONN|ETIMEDOUT|ENOTFOUND/i.test((err && err.message) || '')) {
      return json(503, { success: false, error: { code: 'DB_UNAVAILABLE', message: 'The database is temporarily unavailable. Please try again shortly.' } });
    }
    return json(500, { success: false, error: { code: 'INTERNAL_ERROR', message: 'Something went wrong on our side. Please try again.' } });
  }
};
