# Buddy Elder AI — Vercel + Neon PostgreSQL Deployment Guide

This guide deploys **Buddy Elder AI** (React + Vite frontend and TypeScript `/api/*` backend) as a **single unified Vercel project** backed by **Neon PostgreSQL**, with same-origin API routing on one domain.

---

## 1. Architecture Overview

| Layer | Technology | Entry / Location |
| --- | --- | --- |
| Frontend SPA | React 19 + Vite + Tailwind CSS | `src/` -> built to `dist/` |
| Backend API | Vercel Node.js 22 Serverless Functions | `api/index.ts` (`/api/*`) + `api/health.ts` (`/api/health`) -> `server/vercel-handler.ts` -> `server/app.ts` |
| Database (Prod) | Neon PostgreSQL (`pg.Pool`) | `server/pg-db.ts` via `DATABASE_URL` |
| Database (Local Dev Fallback) | Node.js `node:sqlite` (only when `DATABASE_URL` is unset & not on Vercel) | `server/sqlite-db.ts` |
| SQL Migrations | Idempotent PostgreSQL migrations | `migrations/0001_initial_schema.sql`, `migrations/0002_user_preferences_and_auth_indexes.sql` |
| Routing & Headers | Vercel Rewrites + Security / `no-store` Headers | `vercel.json` |

All frontend requests use relative same-origin `/api/*` paths (e.g. `POST /api/auth/login`), routed directly by `vercel.json` (`source: "/api/(.*)"` -> `destination: "/api"`) to `api/index.ts` (with `api/health.ts` served directly at `/api/health`) — eliminating cross-origin cookie issues, SPA HTML interception, and HTTP 405 errors.

---

## 2. Vercel Build & Project Settings

In **Vercel -> Project Settings -> Build and Deployment** (`vercel.json` supplies these automatically):

| Setting | Value |
| --- | --- |
| Framework Preset | `Vite` |
| Root Directory | `./` (repository root) |
| Install Command | `npm install` (or `npm ci`) |
| Build Command | `npm run build` |
| Output Directory | `dist` |
| Node.js Version | `22.x` |
| Serverless Function Timeout | `30` seconds (`api/index.ts`) |

---

## 3. Required Environment Variables

Add these in **Vercel -> Project Settings -> Environment Variables** (select **Production** and **Preview** as needed). Never prefix server secrets with `VITE_`.

| Variable | Required | Description |
| --- | --- | --- |
| `DATABASE_URL` | **Yes** | Pooled Neon PostgreSQL connection string (`postgresql://USER:PASSWORD@ep-...-pooler...neon.tech/neondb?sslmode=require`) |
| `JWT_SECRET` | **Yes** | Random secret for HS256 JWT signing (`openssl rand -hex 32`) |
| `GEMINI_API_KEY` | **Yes** | Google Gemini API key (server-side only; never commit or expose to client) |
| `GEMINI_MODEL` | Optional | Primary Gemini model (default: `gemini-2.5-flash`) |
| `GEMINI_FALLBACK_MODEL` | Optional | Fallback Gemini model (default: `gemini-2.5-flash-lite`) |
| `ADMIN_PASSCODE` | Optional | Passcode for Admin Console operations |
| `BUDDY_MESSAGING_NUMBER` | Optional | WhatsApp/SMS E.164 onboarding number (e.g. `+14155550199`) |
| `APP_URL` | Optional | Explicit production URL when using a custom domain (e.g. `https://buddy.example.com`) |
| `ALLOWED_ORIGINS` | Optional | Extra comma-separated CORS origins or scoped preview patterns (e.g. `https://buddy-elder-ai-*.vercel.app`). Never use `*` or `*.vercel.app`. |
| `VITE_API_BASE_URL` | Optional | **Leave unset** (or set to `/api`) for unified same-origin Vercel hosting. |

> **Note:** On Vercel (`VERCEL=1`), if `DATABASE_URL` is missing, the API refuses to write to the ephemeral filesystem and returns clean JSON `503` responses with code `DATABASE_NOT_PERSISTENT`.

---

## 4. Database Migrations (Neon PostgreSQL)

### Run schema migrations against Neon

Migrations are **non-destructive** (`CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`, guarded against `DROP TABLE` / `TRUNCATE TABLE`, and tracked in `schema_migrations`).

```bash
export DATABASE_URL="postgresql://USER:PASSWORD@ep-name-pooler.region.aws.neon.tech/neondb?sslmode=require"

# Check which migrations are pending (read-only)
npm run db:migrate:status

# Preview migrations without applying
npx tsx scripts/migrate-postgres.ts --dry-run

# Apply migrations (creates all 21 tables and 15 indexes safely)
npm run db:migrate
```

### Migrate existing SQLite data to Neon (optional, non-destructive)

If you have existing users/conversations in a local SQLite database (e.g. `data/buddy-elder.db`):

```bash
# Option A: Export a safe SQL file (uses INSERT ... ON CONFLICT DO NOTHING)
npm run db:migrate:sqlite-to-postgres -- --source ./data/buddy-elder.db --out ./data/postgres-data-import.sql

# Option B: Import directly via parameterized queries + verify 21-table row-count parity
npm run db:migrate:sqlite-to-postgres -- --source ./data/buddy-elder.db --apply

# Verify row-count parity only (read-only)
npm run db:migrate:sqlite-to-postgres -- --source ./data/buddy-elder.db --verify-only
```

Existing `scrypt` password hashes (`salt:keyHex`) are preserved verbatim, so existing users can sign in with their current passwords immediately.

---

## 5. Pushing to GitHub

If your local folder is not yet initialized as a Git repository:

```bash
git init
git branch -M main
git add .
git status   # Confirm .env and *.db files are NOT staged
git commit -m "Migrate Buddy Elder AI to unified Vercel + Neon PostgreSQL deployment"
git remote add origin https://github.com/omkarsathedev31-hub/Buddy_Ai_Agent_3103.git
git push -u origin main
```

---

## 6. Deploying to Vercel

### Option A: Vercel Dashboard (Recommended)
1. Go to [vercel.com/new](https://vercel.com/new) and import your GitHub repository.
2. Confirm **Framework Preset** = `Vite`, **Build Command** = `npm run build`, **Output Directory** = `dist`, **Node.js** = `22.x`.
3. Add the required Environment Variables (`DATABASE_URL`, `JWT_SECRET`, `GEMINI_API_KEY`, etc.).
4. Click **Deploy**.
5. Run `npm run db:migrate` once against your Neon `DATABASE_URL` (if not already run).

### Option B: Vercel CLI
```bash
npm i -g vercel
vercel login
vercel link
vercel env add DATABASE_URL production
vercel env add JWT_SECRET production
vercel env add GEMINI_API_KEY production
vercel --prod
```

---

## 7. Post-Deployment Verification Checklist

Replace `https://YOUR-APP.vercel.app` with your live Vercel domain:

```bash
# 1. API health (expect HTTP 200, engine: "postgres", runtime: "vercel-serverless")
curl -i https://YOUR-APP.vercel.app/api/health

# 2. Database schema health (expect HTTP 200, schemaReady: true, missingTables: [])
curl -i https://YOUR-APP.vercel.app/api/health/db

# 3. Protected AI conversations route returns JSON 401 when signed out (not HTML 200)
curl -i https://YOUR-APP.vercel.app/api/ai/conversations

# 4. Unknown API route returns JSON 404 (not HTML)
curl -i https://YOUR-APP.vercel.app/api/does-not-exist

# 5. SPA deep-link route refresh returns index.html (HTTP 200)
curl -I https://YOUR-APP.vercel.app/dashboard
```

Then verify in the browser:
1. Open the app, sign up a senior or caregiver account, and sign in (`POST /api/auth/login` -> `200`).
2. Refresh the page — session persists (`GET /api/auth/session` -> `200`).
3. Create a check-in / reminder and send a Buddy AI chat message.
4. Click **Sign Out** (`POST /api/auth/logout` -> `200`) and confirm protected views require sign-in again.

---

## 8. Troubleshooting

| Symptom | Cause | Fix |
| --- | --- | --- |
| `/api/*` returns HTTP 200 HTML (`index.html`) | Stale rewrite targeting `/api/index?__path=$1`, missing `api/` folder in repo, or Vercel **Root Directory** pointing to a subfolder | Confirm **Root Directory** is `./`, `api/index.ts` + `api/health.ts` + `vercel.json` are committed, redeploy with **Clear build cache**, and verify `/api` and `/api/health` appear under **Vercel -> Deployments -> Functions** |
| `503 JWT_SECRET_MISSING` | `JWT_SECRET` is unset, placeholder, or shorter than 16 chars in Vercel env vars | Run `openssl rand -hex 32`, add as `JWT_SECRET` in **Vercel -> Settings -> Environment Variables** for both **Production** and **Preview**, then redeploy |
| `401 SESSION_NOT_FOUND` (`jwt_invalid_signature`) | `JWT_SECRET` was changed/rotated or differs between Production and Preview | Ensure one permanent `JWT_SECRET` is saved across deployments, redeploy, and sign in again |
| `503 DATABASE_NOT_PERSISTENT` | `DATABASE_URL` missing in Vercel env vars | Add Neon `DATABASE_URL` in Vercel Settings and redeploy |
| `503 DATABASE_SCHEMA_MISSING` | Migrations haven't been run on Neon yet | Run `npm run db:migrate` with `DATABASE_URL` set |
| `503 DATABASE_UNAVAILABLE` | Neon connection error / bad password / SSL issue | Copy the pooled `postgresql://...?sslmode=require` URL from Neon Console |
| `429 AI_QUOTA_EXHAUSTED` | Gemini API quota limit reached | Check Gemini billing/quota; user messages remain saved and auth stays active |
| `401` after page refresh | Missing `JWT_SECRET` or cookies blocked | Verify `GET /api/health` shows `auth.jwtSecretConfigured: true` and `GET /api/auth/me` returns `200` after sign-in |
