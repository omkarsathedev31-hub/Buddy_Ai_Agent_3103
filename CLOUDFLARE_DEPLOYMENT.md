# Buddy Elder AI — Cloudflare Workers + D1 Deployment Guide

This repository runs as a **unified full-stack Cloudflare Worker** (`buddy-ai-agent2`) defined in `wrangler.jsonc`:
- **Backend API (`/api/*`)**: `main: "server/app.ts"` (`ExportedHandler<WorkerEnv>`) routed first via `run_worker_first: ["/api", "/api/*"]`.
- **Database**: Existing Cloudflare D1 database **`buddy-ai-agent-db`** (`82e419cd-236a-41cd-a27e-2a7e9feeaddb`) bound as **`DB`** (`env.DB.prepare(...).all()`).
- **Frontend**: React + Vite production bundle in `./dist`, served via Cloudflare Workers Static Assets (`binding: "ASSETS"`, `not_found_handling: "single-page-application"`), using **same-origin `/api/*` requests** (no separate `VITE_API_BASE_URL` needed when deployed together).

---

## 1. Connect the GitHub Repository

1. Push your local changes (never directly modifying `main`) to your GitHub repository:
   ```bash
   git checkout -b cloudflare/d1-migration
   git add .
   git commit -m "Migrate Buddy Elder AI backend to Cloudflare Workers + D1"
   git push -u origin cloudflare/d1-migration
   ```
2. In **Cloudflare Dashboard -> Workers & Pages -> Create / `buddy-ai-agent2` -> Settings -> Builds & deployments**, connect your GitHub repository.
3. Ensure **Build command** is `npm run build` and **Deploy command** is `npx wrangler deploy` (so Cloudflare deploys the Worker script in `wrangler.jsonc` + `./dist` assets together, never static-assets-only).

---

## 2. Select the Correct Migration Branch

- For Cloudflare Git builds or GitHub Actions verification before merging, select branch **`cloudflare/d1-migration`** as your preview/deployment branch.
- Do **not** merge to `main` until health checks, D1 migrations, and login/signup tests pass on the Worker preview.

---

## 3. Install Dependencies

```bash
npm ci
```
*(Or `npm install` for local development.)*

---

## 4. Build the React Frontend

Build the Vite SPA into `./dist` (the directory referenced by `assets.directory` in `wrangler.jsonc`):

```bash
npm run build
```

You can verify both TypeScript targets and the full Wrangler bundle without uploading:

```bash
npm run lint
npm run typecheck:worker
npm run worker:check
npm test
```

---

## 5. Deploy the Actual Worker (Frontend + Backend Together)

Authenticate Wrangler once, then build `./dist` and deploy the unified Worker (`server/app.ts` + `./dist` assets):

```bash
npx wrangler login
npm run worker:deploy
```

`npm run worker:deploy` executes `npm run build && wrangler deploy`. It deploys `server/app.ts` as the Worker script so **Bindings** and **Secrets** are enabled (preventing *"Bindings cannot be added to a Worker that only has static assets"*).

---

## 6. Connect the Existing D1 Database (`buddy-ai-agent-db`)

`wrangler.jsonc` already connects your existing D1 database without creating a new database:
- **Binding name**: `DB`
- **Database name**: `buddy-ai-agent-db`
- **Database ID**: `82e419cd-236a-41cd-a27e-2a7e9feeaddb`
- **Migrations directory**: `migrations`

Verify the database in your Cloudflare account:

```bash
npx wrangler d1 list
```

In **Cloudflare Dashboard -> Workers & Pages -> `buddy-ai-agent2` -> Settings -> Bindings**, confirm **D1 database** variable name **`DB`** is linked to **`buddy-ai-agent-db`**.

---

## 7. Configure Required Cloudflare Secrets

Never store secrets in `wrangler.jsonc`, `.env`, `VITE_*` variables, or GitHub commits. Set encrypted Worker secrets via Wrangler (or **Dashboard -> Settings -> Variables and Secrets**):

```bash
# Required for Ask Buddy & AI Scam Checker
npx wrangler secret put GEMINI_API_KEY

# Required for persistent JWT signing & session validation across Worker restarts
npx wrangler secret put JWT_SECRET

# Recommended for Admin Console login/claim
npx wrangler secret put ADMIN_PASSCODE

# Optional: verified Buddy Messaging number in E.164 format (+<country><number>)
npx wrangler secret put BUDDY_MESSAGING_NUMBER
```

For local `npx wrangler dev` testing only, copy `.dev.vars.example` to `.dev.vars` (git-ignored).

---

## 8. Apply Verified Database Migrations Safely

**Never drop or reset your existing D1 database.** Test against a separate disposable local D1 state first, back up existing remote data if needed, and then apply additive migrations (`migrations/0001_initial_schema.sql` and `migrations/0002_user_preferences_and_auth_indexes.sql`, which create all 21 tables before their indexes):

```bash
# 1. Verify migrations cleanly on a disposable local D1 state first
npm run db:migrate:local

# 2. Optional safety backup of existing remote D1 data before migrating
npx wrangler d1 export buddy-ai-agent-db --remote --output ./buddy-ai-agent-db-backup.sql

# 3. Inspect pending migrations and apply non-destructively to production D1
npx wrangler d1 migrations list buddy-ai-agent-db --remote
npm run db:migrate:remote
```

If migrating historical data from an existing Node SQLite file (`data/buddy-elder.db`), export with idempotent `INSERT OR IGNORE` and verify 21-table row-count parity:

```bash
npm run db:migrate:sqlite-to-d1 -- --source ./data/buddy-elder.db --apply-remote
```

---

## 9. Test the Deployed Health Endpoints

Replace `<your-subdomain>` with the `*.workers.dev` URL printed by `npx wrangler deploy`:

```bash
curl -s https://buddy-ai-agent2.<your-subdomain>.workers.dev/api/health
curl -s https://buddy-ai-agent2.<your-subdomain>.workers.dev/api/health/db
```

Expected JSON (`HTTP 200`):
- `/api/health`: `"ok": true`, `"workerRunning": true`, `"runtime": "cloudflare-workers"`, `"database.engine": "d1"`, `"database.d1BindingPresent": true`, `"database.ok": true`.
- `/api/health/db`: `"ok": true`, `"connected": true`, `"schemaReady": true`, `"tableCount": 21`, `"missingTables": []`.

---

## 10. Test Signup, Login, and Logout End-to-End

1. Open `https://buddy-ai-agent2.<your-subdomain>.workers.dev/` in a browser and confirm the React UI loads and refreshes cleanly on client routes.
2. **Sign up** a new account (`POST /api/auth/register` -> `201`, never `405` or HTML).
3. **Refresh the page** and verify the session persists (`GET /api/auth/session` -> `200`, `authenticated: true`).
4. **Log out** (`POST /api/auth/logout` -> `200`) and **Log back in** (`POST /api/auth/login` -> `200`).
5. Confirm AI features, Learn Tech, Scam Checker, Check-Ins, Caregiver Links, Reminders, and Settings operate normally, and unmatched `/api/*` paths return JSON `404`.
