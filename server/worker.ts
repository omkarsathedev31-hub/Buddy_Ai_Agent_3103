import { createApiRouter } from './app.ts';
import { D1DbClient, type D1DatabaseLike } from './d1-db.ts';
import { runWithDb } from './db.ts';
import { runWithRuntimeEnv } from './env.ts';

export interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
}

export interface WorkerEnv {
  DB?: D1DatabaseLike;
  GEMINI_API_KEY?: string;
  GOOGLE_GEMINI_API_KEY?: string;
  GEMINI_MODEL?: string;
  GEMINI_FALLBACK_MODEL?: string;
  JWT_SECRET?: string;
  ADMIN_PASSCODE?: string;
  APP_URL?: string;
  ALLOWED_ORIGINS?: string;
  CF_PAGES_URL?: string;
  BUDDY_MESSAGING_NUMBER?: string;
  GOOGLE_GEMINI_BASE_URL?: string;
  NODE_ENV?: string;
}

let cachedRouter: ReturnType<typeof createApiRouter> | null = null;

function getWorkerRouter() {
  if (!cachedRouter) {
    cachedRouter = createApiRouter();
  }
  return cachedRouter;
}

export function createWorkerHandler() {
  return {
    async fetch(
      request: Request,
      env: WorkerEnv = {},
      _ctx?: WorkerExecutionContext
    ): Promise<Response> {
      const router = getWorkerRouter();
      const runtimeEnv: Record<string, unknown> = {
        NODE_ENV: 'production',
        ...(env as Record<string, unknown>),
      };

      return runWithRuntimeEnv(runtimeEnv, async () => {
        if (env.DB) {
          const d1Client = new D1DbClient(env.DB);
          return runWithDb(d1Client, () => router.handle(request));
        }
        return router.handle(request);
      });
    },
  };
}

export default createWorkerHandler();
