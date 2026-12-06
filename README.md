# Buddy Elder AI

Buddy Elder AI is a warm, elder-friendly AI companion and caregiver coordination web application with multilingual support (`English`, `Hindi`, `Marathi`, and `Hinglish`), scam protection, daily wellness check-ins, reminders, digital literacy lessons, and family caregiver dashboards.

## Stack

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS
- **Backend:** Unified TypeScript HTTP API (`server/app.ts`) running as a Vercel Node.js 22 Serverless Function (`api/index.ts`) in production and via `server.ts` in local development
- **Database:** Neon PostgreSQL (`DATABASE_URL` via pooled `pg` client) in production, with automatic local `node:sqlite` fallback during local development when `DATABASE_URL` is unset
- **AI:** Server-side Google Gemini API (`@google/genai`) with primary + fallback model handling
- **Auth:** `scrypt` password hashing, HS256 JWT + SHA-256 hashed session records, `HttpOnly` cookies, and password reset tokens

## Quick Start (Local Development)

```bash
# 1. Install dependencies
npm install

# 2. Create local env file from template
cp .env.example .env
# Add GEMINI_API_KEY (and optional DATABASE_URL for Neon; otherwise local SQLite is used)

# 3. Start full-stack dev server (http://localhost:3000)
npm run dev
```

## Available Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start local Node + Vite full-stack server on port `3000` |
| `npm run build` | Build production frontend SPA into `dist/` |
| `npm run start` | Run Node server serving built `dist/` and `/api/*` |
| `npm run check:api` | Bundle `api/index.ts` and `api/health.ts` with `esbuild` to verify serverless compatibility |
| `npm run lint` | Run TypeScript type check (`tsc --noEmit`) |
| `npm test` | Run Gemini, API, and Vercel + PostgreSQL (`PGlite`) integration tests |
| `npm run db:migrate` | Apply idempotent SQL migrations in `migrations/` to `DATABASE_URL` |
| `npm run db:migrate:status` | Show applied vs. pending PostgreSQL migrations |
| `npm run db:migrate:sqlite-to-postgres` | Export or apply existing SQLite data to Neon (`ON CONFLICT DO NOTHING`) |

## Project Structure

```text
.
├── api/
│   ├── health.ts                 # Direct Vercel Function entry (/api/health)
│   └── index.ts                  # Shared Vercel Function entry (/api & /api/*)
├── migrations/
│   ├── 0001_initial_schema.sql
│   └── 0002_user_preferences_and_auth_indexes.sql
├── public/                       # Static public assets
├── scripts/
│   ├── migrate-postgres.ts       # PostgreSQL migration runner
│   └── migrate-sqlite-to-postgres.ts
├── server/
│   ├── ai.ts                     # Server-side Gemini client & fallback logic
│   ├── app.ts                    # Shared API router, CORS, health, auth & feature routes
│   ├── auth.ts                   # scrypt hashing, HS256 JWT, session cookies
│   ├── db.ts                     # Runtime DB selector (PostgreSQL / local SQLite fallback)
│   ├── db-types.ts               # Shared DB interface & error types
│   ├── env.ts                    # Environment helpers & validation
│   ├── env-file.ts               # Local .env loader
│   ├── node-app.ts               # Node HTTP adapter for local dev & tests
│   ├── pg-db.ts                  # Serverless-safe pg.Pool & ? -> $N SQL lexer
│   ├── router.ts                 # Lightweight Web Request/Response router
│   ├── sqlite-db.ts              # Local dev SQLite adapter (disabled on Vercel)
│   └── vercel-handler.ts         # Vercel rewrite normalizer & serverless handler
├── src/                          # React + Vite frontend
│   └── lib/api.ts                # Same-origin /api fetch client
├── tests/
│   ├── api.test.ts               # Core API, auth, CORS & feature tests
│   ├── gemini.test.ts            # Gemini integration & quota-handling tests
│   └── vercel.test.ts            # Vercel handler & real PostgreSQL (PGlite) tests
├── server.ts                     # Local full-stack dev/preview server
├── vercel.json                   # Vercel build config, /api rewrites, SPA fallback & headers
├── .env.example                  # Environment variable template (no secrets)
└── VERCEL_DEPLOYMENT.md          # Complete Vercel + Neon deployment walkthrough
```

## Deployment

See **[VERCEL_DEPLOYMENT.md](./VERCEL_DEPLOYMENT.md)** for full step-by-step instructions on configuring Neon PostgreSQL, running `npm run db:migrate`, setting environment variables, pushing to GitHub, and deploying to Vercel.