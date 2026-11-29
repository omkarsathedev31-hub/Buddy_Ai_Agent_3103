# Buddy AI Agent — Cloudflare Free Deployment & Data Migration Guide

Zero hosting budget architecture:
1. **Frontend (React + Vite)** -> **Cloudflare Pages** (`dist/`, SPA fallback via `public/_redirects`)
2. **Backend API (TypeScript Web-Standard Router)** -> **Cloudflare Workers** (`server/worker.ts`, `wrangler.jsonc`)
3. **Database (SQLite-compatible)** -> **Cloudflare D1** (`buddy-ai-agent-db`, ID `82e419cd-236a-41cd-a27e-2a7e9feeaddb`, binding `DB`, schema `migrations/`)
4. **Google Gemini API Key & Secrets** -> **Cloudflare Worker Encrypted Secrets** (`wrangler secret put`)
5. **Local Development** -> `npm run dev` (Node HTTP + Vite + local SQLite on port `3000`)

---

## 1. Pre-Configured Cloudflare Resources (`wrangler.jsonc`)

- **Worker Name**: `buddy-ai-agent-api`
- **Worker Entrypoint**: `server/worker.ts` (`compatibility_flags: ["nodejs_compat"]`)
- **D1 Binding**: `DB`
- **D1 Database Name**: `buddy-ai-agent-db`
- **D1 Database ID**: `82e419cd-236a-41cd-a27e-2a7e9feeaddb`
- **D1 Migrations Directory**: `migrations/` (`0001_initial_schema.sql` + `0002_user_preferences_and_auth_indexes.sql`, all 21 tables + 15 indexes)
- **Worker Vars**:
  - `NODE_ENV=production`
  - `GEMINI_MODEL=gemini-2.5-flash`
  - `GEMINI_FALLBACK_MODEL=gemini-2.5-flash-lite`
  - `APP_URL=https://buddy-ai-agent.pages.dev`
  - `ALLOWED_ORIGINS=https://buddy-ai-agent.pages.dev,https://*.buddy-ai-agent.pages.dev`

> If your Cloudflare Pages project uses a different `*.pages.dev` name or custom domain, update `APP_URL` and `ALLOWED_ORIGINS` in `wrangler.jsonc` (or in the Cloudflare Worker dashboard) before deploying.

---

## 2. Local Verification Before Deploying

```bash
npm install
npm run lint
npm run typecheck:worker
npm test
npm run worker:check
npm run build
```

---

## 3. Authenticate Wrangler & Apply D1 Schema Migrations

1. Authenticate Wrangler with your Cloudflare account:
   ```bash
   npx wrangler login
   ```
2. Apply the D1 migrations (`migrations/0001_initial_schema.sql` and `migrations/0002_user_preferences_and_auth_indexes.sql`) to your remote database `buddy-ai-agent-db`:
   ```bash
   npm run db:migrate:remote
   ```
   Equivalent direct Wrangler command:
   ```bash
   npx wrangler d1 migrations apply buddy-ai-agent-db --remote
   ```
   (For local Wrangler D1 testing, run `npm run db:migrate:local`.)

---

## 4. Migrate Existing SQLite Data (Preserving User Accounts & History)

If you have an existing SQLite database (`data/buddy-elder.db` or downloaded backup) from a prior deployment, export and import all 21 tables non-destructively (`readOnly` SQLite open + idempotent `INSERT OR IGNORE` + automated 21-table row-count parity verification):

```bash
# 1. Keep a safe local backup first
cp /path/to/buddy-elder.db ./buddy-elder.backup.db

# 2. Export SQLite -> D1 SQL dump + JSON row-count manifest
npm run db:migrate:sqlite-to-d1 -- --source ./buddy-elder.backup.db --out ./data/d1-data-import.sql

# 3. Import into remote D1 ("buddy-ai-agent-db") and verify 100% row-count parity
npm run db:migrate:sqlite-to-d1 -- --source ./buddy-elder.backup.db --apply-remote
```

To re-verify row counts later without re-importing:
```bash
npm run db:migrate:sqlite-to-d1 -- --source ./buddy-elder.backup.db --verify-only --apply-remote
```

---

## 5. Set Encrypted Cloudflare Worker Secrets & Deploy Backend

Never commit API keys or expose secrets in `VITE_*` variables. Set them as encrypted Worker secrets:

```bash
# Required: Google Gemini API key
npx wrangler secret put GEMINI_API_KEY

# Required for persistent sessions across Worker restarts (32+ random chars recommended)
npx wrangler secret put JWT_SECRET

# Recommended: Admin Console passcode
npx wrangler secret put ADMIN_PASSCODE

# Optional: Verified Buddy Messaging phone number in E.164 format (+<country><number>)
npx wrangler secret put BUDDY_MESSAGING_NUMBER
```

### Cloudflare Dashboard Settings (Worker `buddy-ai-agent-api`)
In **Cloudflare Dashboard -> Workers & Pages -> `buddy-ai-agent-api` -> Settings**:
- **Bindings -> D1 database**: Variable name `DB` -> Database `buddy-ai-agent-db` (`82e419cd-236a-41cd-a27e-2a7e9feeaddb`).
- **Variables and Secrets (Secrets — encrypted)**: `GEMINI_API_KEY`, `JWT_SECRET` (32+ chars), `ADMIN_PASSCODE`, and optional `BUDDY_MESSAGING_NUMBER`.
- **Variables and Secrets (Plaintext vars)**: `NODE_ENV=production`, `GEMINI_MODEL=gemini-2.5-flash`, `GEMINI_FALLBACK_MODEL=gemini-2.5-flash-lite`, `APP_URL`, and `ALLOWED_ORIGINS` (include your exact `*.pages.dev` and preview URLs).

Deploy the Cloudflare Worker backend:
```bash
npm run worker:deploy
```
Note the live Worker URL printed by Wrangler, e.g. `https://buddy-ai-agent-api.<your-subdomain>.workers.dev`.

Verify the Worker health endpoint returns JSON `200`:
```bash
curl -s https://buddy-ai-agent-api.<your-subdomain>.workers.dev/api/health
```
Confirm `ok: true`, `database.engine: "d1"`, `database.ok: true`, `ai.configured: true`, and `ai.model: "gemini-2.5-flash"`.

---

## 6. Build & Deploy Frontend to Cloudflare Pages

### Option A: Direct Wrangler CLI Deploy
Replace `<your-subdomain>` with your actual Worker subdomain from Step 5 (never omit `VITE_API_BASE_URL` and never point it to `*.pages.dev`):
```bash
VITE_API_BASE_URL=https://buddy-ai-agent-api.<your-subdomain>.workers.dev npm run pages:build
npx wrangler pages deploy dist --project-name buddy-ai-agent
```
(If your Pages project is named `buddy-ai-agent-3103`, pass `--project-name buddy-ai-agent-3103`; `wrangler.jsonc` already allows both `buddy-ai-agent.pages.dev` and `buddy-ai-agent-3103.pages.dev` and their preview subdomains in `ALLOWED_ORIGINS`.)

### Option B: Cloudflare Pages Git Integration (Dashboard)
- **Framework preset**: Vite (or None)
- **Build command**: `npm run build`
- **Build output directory**: `dist`
- **Environment variable (Production & Preview — trigger a new deploy after saving)**:
  - `VITE_API_BASE_URL` = `https://buddy-ai-agent-api.<your-subdomain>.workers.dev`

### Same-Origin Pages Fallback (`functions/api/[[path]].ts`)
- `functions/api/[[path]].ts` prevents Cloudflare Pages static hosting from returning `HTTP 405 Method Not Allowed` if any `/api/*` request lands on the Pages domain.
- In Cloudflare Pages **Settings -> Functions / Bindings**, you may optionally add either a **Service Binding** named `API` pointing to Worker `buddy-ai-agent-api` or a Pages environment variable `BACKEND_API_URL=https://buddy-ai-agent-api.<your-subdomain>.workers.dev` so same-origin `/api/*` requests also proxy seamlessly to your Worker.
- SPA navigation fallback is pre-configured via `public/_redirects` (`/* /index.html 200`), which `vite build` copies into `dist/_redirects`.

---

## 7. Post-Deploy Verification Checklist
1. Open your Cloudflare Pages URL (`https://buddy-ai-agent.pages.dev` or `https://buddy-ai-agent-3103.pages.dev`) and inspect `GET <worker-url>/api/health` -> HTTP `200` JSON with `database.engine === "d1"`.
2. Verify `OPTIONS` preflight + `POST <worker-url>/api/auth/login` returns `200` (valid credentials) or `401` (invalid credentials), never `405`.
3. Register a new account (or log in as a migrated user with original credentials) and test forgot-password/logout flows.
4. Refresh the browser -> verify `/api/auth/session` returns `authenticated: true`.
5. Open every protected feature: Ask Buddy (`/api/ai/conversations`), Learn Tech (`/api/lessons`), Is This Safe? (`/api/scam/analyze`), Daily Check-In (`/api/checkins`), Reminders (`/api/reminders`), Settings (`/api/settings`), and Admin Console (`/api/admin/overview`).
6. Confirm unmatched `/api/*` paths return JSON `404` (never HTML) and responses carry proper CORS headers for your Pages origin.
