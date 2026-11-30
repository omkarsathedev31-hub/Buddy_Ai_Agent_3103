# Buddy AI Agent (Buddy Elder AI)

Full-stack React + Vite + TypeScript application powered by **Cloudflare Workers**, **Workers Static Assets**, **Cloudflare D1 (`buddy-ai-agent-db`)**, and **Google Gemini**.

## Architecture

- **Unified Full-Stack Worker (`buddy-ai-agent2`)**: Configured in `wrangler.jsonc` with `"main": "server/app.ts"`.
  - `/api/*` requests are routed directly (`run_worker_first`) to the backend Worker `ExportedHandler` (`server/app.ts`) using `env.DB` (Cloudflare D1) and encrypted Worker secrets (`GEMINI_API_KEY`, `JWT_SECRET`, `ADMIN_PASSCODE`).
  - Frontend SPA routes and built Vite assets (`./dist`) are served through Cloudflare Workers Static Assets (`ASSETS` binding with `single-page-application` fallback).
- **Database**: Cloudflare D1 (`buddy-ai-agent-db`, binding `DB`, non-destructive migrations in `migrations/`). Local Node development (`npm run dev`) uses local SQLite (`data/buddy-elder.db`).

---

## Local Development

```bash
npm install
cp .env.example .env   # Add GEMINI_API_KEY and JWT_SECRET for local dev
npm run dev            # Runs Node server + Vite frontend on http://localhost:3000
```

Run checks and tests locally:
```bash
npm run lint
npm run typecheck:worker
npm run worker:check
npm test
```

---

## Cloudflare Full-Stack Deployment (`buddy-ai-agent2`)

### 1. Authenticate & Verify Your Existing D1 Database ID
```bash
npx wrangler login
npx wrangler d1 list
```
Confirm `buddy-ai-agent-db` matches `database_id` in `wrangler.jsonc` (also visible in **Cloudflare Dashboard -> Storage & Databases -> D1 SQL Database -> `buddy-ai-agent-db`**).

### 2. Apply Non-Destructive D1 Schema Migrations
```bash
npx wrangler d1 migrations list buddy-ai-agent-db --remote
npx wrangler d1 migrations apply buddy-ai-agent-db --remote
```

### 3. Set Encrypted Cloudflare Worker Secrets
Never put secrets in `wrangler.jsonc`, `.env`, or `VITE_*` variables:
```bash
npx wrangler secret put GEMINI_API_KEY
npx wrangler secret put JWT_SECRET
npx wrangler secret put ADMIN_PASSCODE
# Optional:
npx wrangler secret put BUDDY_MESSAGING_NUMBER
```

### 4. Build Frontend & Deploy Unified Worker (API + Static Assets)
```bash
npm run build
npx wrangler deploy
```
*(Or run `npm run worker:deploy`, which runs `npm run build && wrangler deploy`.)*

### 5. Verify Live Endpoints
Replace `<your-subdomain>` with the `*.workers.dev` URL printed by `wrangler deploy`:
```bash
curl -s https://buddy-ai-agent2.<your-subdomain>.workers.dev/api/health
curl -s https://buddy-ai-agent2.<your-subdomain>.workers.dev/api/health/db
```
Confirm:
- `/api/health` returns JSON `200` with `"ok": true`, `"database.engine": "d1"`, `"database.ok": true`, and `"ai.configured": true`.
- `/api/health/db` returns JSON `200` with `"connected": true`, `"engine": "d1"`, and `"tableCount": 21`.
- Opening `https://buddy-ai-agent2.<your-subdomain>.workers.dev/` loads the React UI and same-origin `/api/*` auth/AI/data flows work without CORS or HTTP 405 errors.

See [`README-CLOUDFLARE.md`](./README-CLOUDFLARE.md) for SQLite-to-D1 data export/parity migration and optional Cloudflare Pages setup.