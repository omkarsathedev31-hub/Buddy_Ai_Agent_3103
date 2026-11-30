# Buddy AI Agent — Cloudflare Free Deployment & Data Migration Guide

Unified zero-budget architecture (`buddy-ai-agent2`):
1. **Unified Cloudflare Worker (`buddy-ai-agent2`)** -> `main: "server/app.ts"` (`wrangler.jsonc`, `compatibility_flags: ["nodejs_compat"]`)
   - **Backend `/api/*` (`run_worker_first`)**: Web-Standard `ExportedHandler` in `server/app.ts` wired to Cloudflare D1 (`env.DB`) and encrypted Worker secrets (`wrangler secret put`).
   - **Frontend (`./dist`)**: Built React + Vite app served by **Cloudflare Workers Static Assets** (`assets.binding: "ASSETS"`, `not_found_handling: "single-page-application"`).
2. **Database (SQLite-compatible)** -> **Cloudflare D1** (`buddy-ai-agent-db`, ID `82e419cd-236a-41cd-a27e-2a7e9feeaddb`, binding `DB`, migrations in `migrations/`)
3. **Google Gemini API Key & Secrets** -> **Cloudflare Worker Encrypted Secrets** (`wrangler secret put`)
4. **Local Development** -> `npm run dev` (Node HTTP + Vite + local SQLite on port `3000`)

---

## 1. Pre-Configured Cloudflare Resources (`wrangler.jsonc`)

- **Worker Name**: `buddy-ai-agent2`
- **Worker Entrypoint (`main`)**: `server/app.ts`
- **Static Assets**: `directory: "./dist"`, `binding: "ASSETS"`, `not_found_handling: "single-page-application"`, `run_worker_first: ["/api", "/api/*"]`
- **D1 Binding**: `DB`
- **D1 Database Name**: `buddy-ai-agent-db`
- **D1 Database ID**: `82e419cd-236a-41cd-a27e-2a7e9feeaddb` (Verify in `npx wrangler d1 list` or **Cloudflare Dashboard -> Storage & Databases -> D1 SQL Database**)
- **D1 Migrations Directory**: `migrations/` (`0001_initial_schema.sql` + `0002_user_preferences_and_auth_indexes.sql`, all 21 tables + 15 indexes)

---

## 2. Local Verification Before Deploying

```bash
npm install
npm run lint
npm run typecheck:worker
npm run worker:check
npm test
```

---

## 3. Authenticate Wrangler & Apply D1 Schema Migrations

1. Authenticate Wrangler with your Cloudflare account:
   ```bash
   npx wrangler login
   ```
2. Verify your existing D1 database ID (do not create a new database):
   ```bash
   npx wrangler d1 list
   ```
3. Apply the D1 migrations (`migrations/0001_initial_schema.sql` and `migrations/0002_user_preferences_and_auth_indexes.sql`) to your remote database `buddy-ai-agent-db`:
   ```bash
   npx wrangler d1 migrations list buddy-ai-agent-db --remote
   npx wrangler d1 migrations apply buddy-ai-agent-db --remote
   ```
   *(Equivalent npm script: `npm run db:migrate:remote`; for local Wrangler D1 testing: `npm run db:migrate:local`.)*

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

## 5. Set Encrypted Worker Secrets & Deploy Full-Stack Worker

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

### Cloudflare Dashboard Settings (Worker `buddy-ai-agent2`)
In **Cloudflare Dashboard -> Workers & Pages -> `buddy-ai-agent2` -> Settings**:
- **Build configuration** (if using Cloudflare Git deploys): Build command `npm run build`, Deploy command `npx wrangler deploy` (do **not** deploy `dist` alone without `wrangler.jsonc` / `main: "server/app.ts"`).
- **Bindings -> D1 database**: Variable name `DB` -> Database `buddy-ai-agent-db` (`82e419cd-236a-41cd-a27e-2a7e9feeaddb`).
- **Variables and Secrets (Secrets — encrypted)**: `GEMINI_API_KEY`, `JWT_SECRET`, `ADMIN_PASSCODE`, and optional `BUDDY_MESSAGING_NUMBER`.
- **Variables and Secrets (Plaintext vars)**: `NODE_ENV=production`, `GEMINI_MODEL=gemini-2.5-flash`, `GEMINI_FALLBACK_MODEL=gemini-2.5-flash-lite`.

Build the React/Vite frontend (`dist/`) and deploy the unified full-stack Worker (backend + static assets):
```bash
npm run build
npx wrangler deploy
```
*(Or run `npm run worker:deploy`.)*

Verify both the Worker health and D1 connection test endpoints return JSON `200`:
```bash
curl -s https://buddy-ai-agent2.<your-subdomain>.workers.dev/api/health
curl -s https://buddy-ai-agent2.<your-subdomain>.workers.dev/api/health/db
```
Confirm:
- `/api/health`: `ok: true`, `database.engine: "d1"`, `database.ok: true`, `ai.configured: true`, `ai.model: "gemini-2.5-flash"`.
- `/api/health/db`: `ok: true`, `connected: true`, `engine: "d1"`, `tableCount: 21`.

---

## 6. Post-Deploy Verification Checklist
1. Open `https://buddy-ai-agent2.<your-subdomain>.workers.dev/` and confirm the React/Vite UI loads and SPA client routes work on page refresh.
2. Confirm `GET /api/health` and `GET /api/health/db` return JSON `200` with `database.engine === "d1"`.
3. Test registration, login (`POST /api/auth/login` -> `200` / `401`, never `405`), forgot-password, logout, and browser reload session persistence (`/api/auth/session`).
4. Open Ask Buddy (`/api/ai/conversations`), Learn Tech (`/api/lessons`), Is This Safe? (`/api/scam/analyze`), Daily Check-In (`/api/checkins`), Reminders (`/api/reminders`), Settings (`/api/settings`), and Admin Console (`/api/admin/overview`).
5. Confirm unmatched `/api/*` paths return JSON `404` (never HTML).
