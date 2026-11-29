# Buddy Elder AI — Cloudflare Free Deployment & Data Migration Guide

Zero hosting budget architecture:
1. **Frontend (React + Vite)** -> **Cloudflare Pages** (`dist/`, SPA fallback via `public/_redirects`)
2. **Backend API (Web-Standard Router)** -> **Cloudflare Workers** (`server/worker.ts`, `wrangler.jsonc`)
3. **Database (SQLite compatible)** -> **Cloudflare D1** (`migrations/0001_initial_schema.sql`)
4. **Google Gemini API Key & Secrets** -> **Cloudflare Worker Encrypted Secrets** (`wrangler secret put`)
5. **Local Development** -> `npm run dev` (Node HTTP + Vite + local SQLite on port `3000`)

---

## 1. Prerequisites (Free Cloudflare Account)

1. Install dependencies:
   ```bash
   npm install
   ```
2. Authenticate Wrangler with your Cloudflare account:
   ```bash
   npx wrangler login
   ```
3. Verify zero errors before provisioning:
   ```bash
   npm run lint
   npm run typecheck:worker
   npm test
   npm run worker:check
   ```

---

## 2. Create & Initialize Cloudflare D1 Database

1. Create the D1 database on Cloudflare:
   ```bash
   npx wrangler d1 create buddy-elder-ai-db
   ```
2. Copy the printed `database_id` into `wrangler.jsonc` under `d1_databases[0].database_id` (replacing `REPLACE_WITH_YOUR_D1_DATABASE_ID`).
3. Apply the schema migration (`migrations/0001_initial_schema.sql`) to remote D1:
   ```bash
   npm run db:migrate:remote
   ```
   (For local Wrangler testing, run `npm run db:migrate:local`.)

---

## 3. Migrate Existing SQLite Data Without Losing Accounts or History

Before deleting or retiring any legacy host volume, back up and export your existing SQLite database (`data/buddy-elder.db` or `/data/buddy-elder.db`) into D1 safely (non-destructive; the source SQLite file is opened read-only and never modified):

1. Keep a local backup copy of your source database:
   ```bash
   cp /path/to/buddy-elder.db ./buddy-elder.backup.db
   ```
2. Export all 20 tables in FK-safe order (`INSERT OR IGNORE`) and generate a row-count manifest:
   ```bash
   npm run db:migrate:sqlite-to-d1 -- --source ./buddy-elder.backup.db --out ./data/d1-data-import.sql
   ```
3. Import into remote Cloudflare D1 and automatically verify 100% row-count parity across all 20 tables:
   ```bash
   npm run db:migrate:sqlite-to-d1 -- --source ./buddy-elder.backup.db --apply-remote
   ```
   To re-verify counts later without re-importing:
   ```bash
   npm run db:migrate:sqlite-to-d1 -- --source ./buddy-elder.backup.db --verify-only --apply-remote
   ```

### Rollback & Recovery
- If any row-count mismatch occurs during import, your original `buddy-elder.backup.db` remains untouched.
- Re-run `npm run db:migrate:sqlite-to-d1 -- --source ./buddy-elder.backup.db --apply-remote` (uses idempotent `INSERT OR IGNORE`), or inspect the generated `./data/d1-data-import-counts.json` manifest to see exact expected per-table counts.

---

## 4. Configure Worker Encrypted Secrets & CORS

Set required secrets in Cloudflare Workers (never commit keys or put `GEMINI_API_KEY` in `VITE_*` variables):

```bash
# Required: Google Gemini API key
npx wrangler secret put GEMINI_API_KEY

# Required for persistent sessions across Worker restarts: generate >= 32 random chars
npx wrangler secret put JWT_SECRET

# Recommended: Admin Console passcode
npx wrangler secret put ADMIN_PASSCODE

# Optional: Verified Buddy Messaging phone number in E.164 format (+<country><number>)
npx wrangler secret put BUDDY_MESSAGING_NUMBER
```

Update `wrangler.jsonc` `vars` (or Worker dashboard Variables) with your Cloudflare Pages domain(s) before deploying so CORS allows browser cookies and credentials safely without wildcard `*`:

```jsonc
"vars": {
  "NODE_ENV": "production",
  "GEMINI_MODEL": "gemini-2.5-flash",
  "GEMINI_FALLBACK_MODEL": "gemini-2.5-flash-lite",
  "APP_URL": "https://buddy-elder-ai.pages.dev",
  "ALLOWED_ORIGINS": "https://buddy-elder-ai.pages.dev,https://*.buddy-elder-ai.pages.dev"
}
```

Deploy the Worker API:
```bash
npm run worker:deploy
```
Note the live Worker URL printed by Wrangler, e.g. `https://buddy-elder-ai-api.<your-subdomain>.workers.dev`.

Verify Worker health:
```bash
curl -s https://buddy-elder-ai-api.<your-subdomain>.workers.dev/api/health
```
Confirm `ok: true`, `database.engine: "d1"`, `ai.configured: true`, `ai.model: "gemini-2.5-flash"`.

---

## 5. Deploy Frontend to Cloudflare Pages

### Option A: Cloudflare Pages Git Integration (Dashboard)
- **Framework preset**: Vite (or None)
- **Build command**: `npm run build`
- **Build output directory**: `dist`
- **Environment variable (Production & Preview)**:
  - `VITE_API_BASE_URL` = `https://buddy-elder-ai-api.<your-subdomain>.workers.dev`

### Option B: Direct Wrangler Pages CLI Deploy
```bash
VITE_API_BASE_URL=https://buddy-elder-ai-api.<your-subdomain>.workers.dev npm run pages:build
npx wrangler pages deploy dist --project-name buddy-elder-ai
```

SPA navigation fallback is pre-configured via `public/_redirects` (`/* /index.html 200`), which Vite copies into `dist/_redirects`.

---

## 6. Post-Deploy End-to-End Verification Checklist
1. Open your Cloudflare Pages URL (`https://buddy-elder-ai.pages.dev`) and inspect `GET <worker>/api/health` -> JSON `200`, `database.engine === "d1"`.
2. Register a new account (or sign in as a migrated SQLite user using the original email & password).
3. Refresh the browser -> verify session remains active (`/api/auth/session` returns `authenticated: true`).
4. Open every protected route: Ask Buddy (`/api/ai/conversations`), Learn Tech (`/api/lessons`), Is This Safe? (`/api/scam/analyze`), Daily Check-In (`/api/checkins`), Reminders (`/api/reminders`), Settings (`/api/settings`), and Admin Console (`/api/admin/overview`).
5. Confirm invalid credentials return `401`, unmatched `/api/*` paths return JSON `404` (never HTML), and all responses include proper CORS headers matching your Pages origin.
