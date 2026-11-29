# Clash Base Vault

Browse, share, rate and copy Clash of Clans base layouts.
Vanilla HTML/CSS/JS frontend, **one** Netlify Function (`netlify/functions/server.js`), **Neon Postgres**, optional **Cloudinary** images and optional **email OTP login/register** (via Brevo).

```
clash-bases/
├── public/index.html            # all frontend JS lives in a <script> tag here
├── public/style.css
├── netlify/functions/server.js  # the ENTIRE backend
├── netlify.toml
├── package.json
├── .env.example
└── README.md
```

## 1. Install

```bash
npm install
```
Requires Node 20+.

## 2. Create the Neon database

1. Sign up at <https://neon.tech> and click **Create project** (pick the AWS Singapore region).
2. On the project dashboard click **Connect**, copy the connection string (it includes the password and `?sslmode=require`).
3. That is your `DATABASE_URL`. No IP allowlist is needed.

Tables (`bases`, `ratings`, `view_log`, `rate_limits`, `users`, `otp_codes`, `sessions`) and indexes are created automatically on the first request. Neon's free plan suspends the database when idle, so the first request after a pause can take about a second longer.

## 3. Environment variables (local)

```bash
cp .env.example .env
```
Fill in `DATABASE_URL` and `APP_SECRET` (generate with `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"`). Never commit `.env`.

## 4. Cloudinary (optional image uploads)

Create a free account at <https://cloudinary.com>, then copy Cloud name, API key and API secret into `.env`. If any is missing, the upload field is hidden. Images are resized to max 1280 px in the browser first (Netlify's request limit is about 6 MB).

## 5. Email OTP login (Brevo)

Login and register are one flow: enter your email, receive a 6-digit code, enter it. A new email automatically creates an account.

1. Sign up at <https://www.brevo.com> (free plan: 300 emails/day).
2. **Senders, Domains & Dedicated IPs → Senders → Add a sender**: use your own email and confirm it through the verification email.
3. **SMTP & API → API Keys → Generate a new API key**.
4. Put `BREVO_API_KEY`, `MAIL_FROM_EMAIL` (the verified sender) and `MAIL_FROM_NAME` in `.env`.

Without Brevo settings, login is off on the live site. Under `netlify dev` only, the code is printed in the terminal so you can test without email.

Set `REQUIRE_LOGIN=true` to require an account for sharing and rating. Default is `false` (everyone can still share and rate anonymously).

## 6. Run locally

```bash
npm run dev       # npx netlify-cli dev
```
Open <http://localhost:8888>.

## 7. Deploy to Netlify

Push to GitHub, then Netlify → **Add new site → Import an existing project**. No build command. `netlify.toml` already sets the publish and functions directories. Or: `npx netlify-cli deploy --prod`.

## 8. Netlify environment variables

**Site configuration → Environment variables**: add everything from `.env.example` that you use (`DATABASE_URL`, `APP_SECRET`, Brevo, Cloudinary, `REQUIRE_LOGIN`). Include the **Functions** scope, then redeploy.

## 9. Test

```bash
BASE=http://localhost:8888        # or https://YOUR-SITE.netlify.app
curl $BASE/api/health
curl $BASE/api/meta
curl "$BASE/api/bases?sort=views&category=War%20Base&townHall=12&page=1"
curl -X POST $BASE/api/bases -H "Content-Type: application/json" -d '{"title":"My TH12 War Base","townHallLevel":12,"category":"War Base","baseLink":"https://link.clashofclans.com/en?action=OpenLayout&id=TH12%3AWB%3AEXAMPLE"}'
```

| Method | Route | Purpose |
|---|---|---|
| GET | `/api/health` | DB ping |
| GET | `/api/meta` | Categories, Town Hall counts, `imageUploads`, `auth`, `requireLogin` |
| GET | `/api/bases` | `search, townHall, category, sort (newest\|views\|rating\|updated), page, limit` |
| POST | `/api/bases` | Submit a base |
| GET | `/api/bases/:id` | Details (includes `isOwner`; does not change views) |
| PUT | `/api/bases/:id` | Update: logged-in owner, or `X-Edit-Token` header |
| POST | `/api/bases/:id/view` | Count a view |
| POST | `/api/bases/:id/rate` | `{ "rating": 1-5 }` |
| GET | `/api/bases/:id/related` | Related bases |
| POST | `/api/auth/request-otp` | `{ "email" }` sends a code |
| POST | `/api/auth/verify-otp` | `{ "email", "code" }` logs in / registers, sets cookie |
| POST | `/api/auth/logout` | Ends the session |
| GET | `/api/auth/me` | Current user or `null` |
| GET | `/api/me/bases` | Bases of the logged-in user |

Responses are `{ "success": true, "data": … }` or `{ "success": false, "error": { "code", "message", "fields?" } }`.

## 10. How it works

- **OTP login:** the code is 6 digits from a cryptographic RNG, valid 10 minutes, single use, and only an HMAC of it is stored. Max 5 wrong attempts per code, 60 s between requests, and per-IP and per-email hourly limits. A successful login creates a session: a random 256-bit token in an `HttpOnly`, `SameSite=Lax` cookie (`Secure` on HTTPS), stored server-side as a SHA-256 hash, valid 30 days. Mutating requests must be `application/json`.
- **Ownership:** bases shared while logged in belong to the account (see **My Bases**) and can be edited without a token. Anonymous bases still get a one-time edit token (only its SHA-256 hash is stored; the link is `#/edit/<id>/<token>`, in the URL fragment). If you log in and edit an anonymous base with its token, it is claimed by your account.
- **Views:** counted once per visitor per base per 6 hours, in one atomic SQL statement. Gallery cards never count views.
- **Ratings:** whole numbers 1-5, validated on the server. Logged-in users get one rating per account; anonymous visitors one per IP + User-Agent fingerprint. Averages are recomputed from the `ratings` table.
- **Updated:** set on creation and refreshed on every successful edit, not on views or ratings.

## 11. Limitations

- Anonymous ratings and views use IP + User-Agent, so they are approximate (shared networks collide, rotating IPs can stuff). A person can rate once anonymously and once logged in. Add a CAPTCHA for stronger protection.
- Emails are stored in plain text (needed to send codes). Only the owner of the database can see them. Add a privacy note before launching publicly.
- Rate limits are fixed windows in Postgres and stop casual abuse, not distributed attacks. Consider Netlify/Cloudflare WAF rules too.
- No moderation or delete feature. Remove bases manually in the Neon SQL Editor (`DELETE FROM bases WHERE id = '...'`) and in Cloudinary.
- Share links use `#/base/<id>`, so social sites show no rich previews.
- Fan project, not affiliated with Supercell.
