import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const httpDir = join(root, 'backend', 'http');
const appSource = readFileSync(join(root, 'src', 'backend', 'app.ts'), 'utf8');

const ROUTE_FILES: Record<string, string> = {
  'GET /v1/executors': 'backend/http/executors/list-executors.http',
  'POST /v1/workflows/run': 'backend/http/workflows/run-workflow.http',
  'GET /v1/workflows/:id': 'backend/http/workflows/get-workflow.http',
  'POST /v1/pipelines/define': 'backend/http/pipelines/define-pipeline.http',
  'GET /v1/pipelines': 'backend/http/pipelines/list-pipelines.http',
  'GET /v1/pipelines/:id': 'backend/http/pipelines/get-pipeline.http',
  'POST /v1/pipelines/:id/run': 'backend/http/pipelines/run-pipeline.http',
  'GET /v1/pipelines/runs': 'backend/http/pipelines/list-pipeline-runs.http',
  'GET /v1/pipelines/runs/:id': 'backend/http/pipelines/get-pipeline-run.http',
  'GET /v1/schedules': 'backend/http/schedules/list-schedules.http',
  'GET /v1/rsi/audit': 'backend/http/rsi/list-rsi-audit.http',
  'GET /v1/rsi/policy': 'backend/http/rsi/get-rsi-policy.http',
  'POST /v1/rsi/drill': 'backend/http/rsi/run-rsi-drill.http',
};

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walk(full));
    else if (full.endsWith('.http')) out.push(full);
  }
  return out;
}

function walkSource(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkSource(full));
    else if (/\.(ts|tsx|js|mjs)$/.test(full)) out.push(full);
  }
  return out;
}

function routes(): Array<{ method: string; path: string }> {
  const list: Array<{ method: string; path: string }> = [];
  const pattern = /method:\s*'(GET|POST|PATCH|DELETE)',\s*\n\s*path:\s*'([^']+)'/g;
  let match;
  while ((match = pattern.exec(appSource)) !== null) {
    list.push({ method: match[1] as string, path: match[2] as string });
  }
  return list;
}

describe('backend contracts', () => {
  it('does not reference any external plugin framework (Cordis) in dependencies or imports', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = Object.keys({ ...pkg.dependencies, ...pkg.devDependencies });
    expect(deps.filter((name) => /cordis/i.test(name))).toEqual([]);
    for (const dir of ['src', 'tests', 'web/src']) {
      for (const file of walkSource(join(root, dir))) {
        const text = readFileSync(file, 'utf8');
        expect(text, `${file} must not import cordis`).not.toMatch(/@deepseek-ai\/cordis|from\s+['"]cordis['"]|require\(['"]cordis['"]\)/i);
      }
    }
  });

  it('every backend route has a dedicated .http file', () => {
    const all = routes();
    expect(all.length).toBeGreaterThanOrEqual(3);
    for (const route of all) {
      const file = ROUTE_FILES[`${route.method} ${route.path}`];
      expect(file, `${route.method} ${route.path} needs a mapping`).toBeTruthy();
      const full = join(root, file as string);
      expect(statSync(full, { throwIfNoEntry: false }), `${file} must exist`).toBeTruthy();
    }
    expect(Object.keys(ROUTE_FILES).sort()).toEqual(
      all.map((route) => `${route.method} ${route.path}`).sort(),
    );
  });

  it('every .http file has normal and error cases, names, status and body expectations', () => {
    const files = walk(httpDir);
    expect(files.length).toBe(Object.keys(ROUTE_FILES).length);
    for (const full of files) {
      const rel = relative(root, full);
      const text = readFileSync(full, 'utf8');
      expect(text, `${rel} normal case`).toMatch(/^### Case: normal - .+ - \d{3}$/m);
      expect(text, `${rel} error case`).toMatch(/^### Case: error - .+ - \d{3}$/m);
      const cases = (text.match(/^### Case:/gm) ?? []).length;
      expect(text.match(/^# @name \w+/gm) ?? [], `${rel} @name`).toHaveLength(cases);
      expect(text.match(/^# Expected-Status: \d{3}$/gm) ?? [], `${rel} Expected-Status`).toHaveLength(cases);
      expect(text.match(/^# Expected-Body: .+$/gm) ?? [], `${rel} Expected-Body`).toHaveLength(cases);
      expect(text).toMatch(/^@baseUrl = http:\/\/localhost:8080$/m);
      expect(text).toMatch(/^@token = \{\{\$dotenv API_TOKEN\}\}$/m);
    }
  });

  it('contract files contain no hardcoded secrets and use lowerCamelCase JSON', () => {
    for (const full of walk(httpDir)) {
      const text = readFileSync(full, 'utf8');
      expect(text).not.toMatch(/Authorization:\s*Bearer\s+(?!\{\{)[A-Za-z0-9._-]{8,}/i);
      expect(text).not.toMatch(/(?:api[_-]?token|password|secret)\s*[=:]\s*(?!\{\{|<)[^\s"']{6,}/i);
      for (const match of text.matchAll(/^# Expected-Body:\s*(\{.*\})\s*$/gm)) {
        const parsed = JSON.parse(match[1] as string) as unknown;
        const keys: string[] = [];
        const visit = (value: unknown): void => {
          if (Array.isArray(value)) value.forEach(visit);
          else if (value && typeof value === 'object') {
            for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
              keys.push(key);
              visit(item);
            }
          }
        };
        visit(parsed);
        for (const key of keys) expect(key, `key ${key} in ${full}`).toMatch(/^[a-z][A-Za-z0-9]*$/);
      }
    }
  });

  it('write endpoints with a normal case declare JSON content type and a valid body', () => {
    for (const full of walk(httpDir)) {
      const text = readFileSync(full, 'utf8');
      for (const block of text.split(/^### /m).slice(1)) {
        if (!/^Case: normal - /.test(block)) continue;
        if (!/^(POST|PUT|PATCH)\b/m.test(block)) continue;
        expect(block).toMatch(/^Content-Type: application\/json$/m);
        const body = block.split('\n\n')[1]?.split('\n# ')[0]?.trim();
        expect(body).toBeTruthy();
        expect(() => JSON.parse(body as string)).not.toThrow();
      }
    }
  });
});
