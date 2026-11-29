import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';
import {
  isPlaceholderValue,
  setEnvLoadReport,
  type EnvLoadReport,
  type EnvValueSource,
} from './env.ts';

let envLoaded = false;

const FILE_PREFERRED_KEYS = new Set([
  'GEMINI_API_KEY',
  'GOOGLE_GEMINI_API_KEY',
  'GEMINI_MODEL',
  'GEMINI_FALLBACK_MODEL',
]);

function readEnvFile(file: string): { exists: boolean; values: Record<string, string> } {
  try {
    if (!fs.existsSync(file)) return { exists: false, values: {} };
    const text = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    return { exists: true, values: dotenv.parse(text) };
  } catch {
    return { exists: false, values: {} };
  }
}

export function shouldPreferEnvFiles(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV !== 'production';
}

export function applyEnvFiles(opts: {
  cwd: string;
  env: NodeJS.ProcessEnv;
  preferFiles: boolean;
}): EnvLoadReport {
  const { cwd, env, preferFiles } = opts;
  const report: EnvLoadReport = { directory: cwd, filesRead: [], overridden: [], conflicts: [], sources: {} };

  const local = readEnvFile(path.resolve(cwd, '.env.local'));
  const base = readEnvFile(path.resolve(cwd, '.env'));
  if (local.exists) report.filesRead.push('.env.local');
  if (base.exists) report.filesRead.push('.env');

  const merged = new Map<string, { value: string; source: EnvValueSource }>();
  for (const [key, value] of Object.entries(base.values)) {
    merged.set(key, { value, source: '.env' });
  }
  for (const [key, value] of Object.entries(local.values)) {
    const existing = merged.get(key);
    if (
      FILE_PREFERRED_KEYS.has(key) &&
      isPlaceholderValue(value) &&
      existing &&
      !isPlaceholderValue(existing.value)
    ) {
      continue;
    }
    merged.set(key, { value, source: '.env.local' });
  }

  for (const [key, { value, source }] of merged) {
    const inherited = env[key];
    const hasInherited = !isPlaceholderValue(inherited);
    const managed = FILE_PREFERRED_KEYS.has(key);

    if (!hasInherited) {
      env[key] = value;
      if (managed) report.sources[key] = source;
      continue;
    }

    if (!managed) continue;

    report.sources[key] = 'process';
    if (inherited !== value && !isPlaceholderValue(value)) {
      if (preferFiles) {
        env[key] = value;
        report.sources[key] = source;
        report.overridden.push(key);
      } else {
        report.conflicts.push(key);
      }
    }
  }

  return report;
}

export function resolveEnvDirectory(candidates: string[]): string {
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, '.env')) || fs.existsSync(path.join(dir, '.env.local'))) return dir;
  }
  return candidates[0] ?? process.cwd();
}

function getProjectRoot(): string | null {
  try {
    return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  } catch {
    return null;
  }
}

export function loadServerEnv(): void {
  if (envLoaded) return;
  envLoaded = true;

  const root = getProjectRoot();
  const report = applyEnvFiles({
    cwd: resolveEnvDirectory(root ? [root, process.cwd()] : [process.cwd()]),
    env: process.env,
    preferFiles: shouldPreferEnvFiles(process.env),
  });
  setEnvLoadReport(report);

  for (const key of report.overridden) {
    console.warn(
      `[Buddy Env] ${key} from ${report.sources[key]} replaced a different value inherited from your shell/OS environment. ` +
        `Remove the stale ${key} variable from your shell/OS to silence this notice.`
    );
  }
  for (const key of report.conflicts) {
    console.warn(
      `[Buddy Env] ${key} is set in the host/process environment and differs from your .env file; the host value is being used.`
    );
  }
}

loadServerEnv();
