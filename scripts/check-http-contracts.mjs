#!/usr/bin/env node
// Validates that every backend endpoint has a .http contract file with normal
// and error cases, no hardcoded secrets, and lowerCamelCase JSON fields.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const httpDir = join(root, 'backend', 'http');
const appSource = readFileSync(join(root, 'src', 'backend', 'app.ts'), 'utf8');
const failures = [];

/** Collect route method+path pairs from createRoutes(). */
function extractRoutes() {
  const routes = [];
  const pattern = /method:\s*'(GET|POST|PATCH|DELETE)',\s*\n\s*path:\s*'([^']+)'/g;
  let match;
  while ((match = pattern.exec(appSource)) !== null) {
    routes.push({ method: match[1], path: match[2] });
  }
  return routes;
}

/**
 * Route -> contract file mapping. Every backend endpoint must be listed here
 * and have a dedicated file named `<method>-<action>.http` (kebab-case).
 */
const ROUTE_FILES = {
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

function walkHttpFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...walkHttpFiles(full));
    else if (full.endsWith('.http')) out.push(full);
  }
  return out;
}

function collectKeys(value, keys = []) {
  if (Array.isArray(value)) {
    for (const item of value) collectKeys(item, keys);
  } else if (value && typeof value === 'object') {
    for (const [key, item] of Object.entries(value)) {
      keys.push(key);
      collectKeys(item, keys);
    }
  }
  return keys;
}

const routes = extractRoutes();
if (routes.length === 0) failures.push('no backend routes found in src/backend/app.ts');

const expectedFiles = new Map();
for (const route of routes) {
  const key = `${route.method} ${route.path}`;
  const file = ROUTE_FILES[key];
  if (!file) {
    failures.push(`no contract file mapping for route: ${key} (add it to ROUTE_FILES)`);
    continue;
  }
  const full = join(root, file);
  expectedFiles.set(full, route);
  if (!statSync(full, { throwIfNoEntry: false })) {
    failures.push(`missing contract file for ${key}: expected ${file}`);
  }
}
for (const key of Object.keys(ROUTE_FILES)) {
  if (!routes.some((route) => `${route.method} ${route.path}` === key)) {
    failures.push(`stale contract mapping for route: ${key}`);
  }
}

const secretPatterns = [
  /Authorization:\s*Bearer\s+(?!\{\{)[A-Za-z0-9._-]{8,}/i,
  /(?:api[_-]?token|password|secret)\s*[=:]\s*(?!\{\{|<)[^\s"']{6,}/i,
];

for (const full of walkHttpFiles(httpDir)) {
  const rel = relative(root, full);
  const text = readFileSync(full, 'utf8');
  if (!expectedFiles.has(full)) failures.push(`${rel}: no matching backend route (orphan contract file)`);
  if (!/# Case: normal\b/.test(text)) failures.push(`${rel}: missing "# Case: normal"`);
  if (!/# Case: error\b/.test(text)) failures.push(`${rel}: missing "# Case: error"`);
  const normalHeaders = (text.match(/^### Case: normal - .+ - \d{3}$/gm) ?? []).length;
  const errorHeaders = (text.match(/^### Case: error - .+ - \d{3}$/gm) ?? []).length;
  if (normalHeaders < 1) failures.push(`${rel}: needs at least one "### Case: normal - <desc> - <status>"`);
  if (errorHeaders < 1) failures.push(`${rel}: needs at least one "### Case: error - <desc> - <status>"`);
  const cases = (text.match(/^### Case:/gm) ?? []).length;
  const named = (text.match(/^# @name \w+/gm) ?? []).length;
  if (named !== cases) failures.push(`${rel}: every case needs "# @name" (${cases} cases, ${named} names)`);
  const statusChecks = (text.match(/^# Expected-Status: \d{3}$/gm) ?? []).length;
  if (statusChecks < cases) failures.push(`${rel}: every case needs "# Expected-Status: <code>"`);
  const bodyChecks = (text.match(/^# Expected-Body: .+$/gm) ?? []).length;
  if (bodyChecks < cases) failures.push(`${rel}: every case needs "# Expected-Body: <json>"`);
  for (const pattern of secretPatterns) {
    if (pattern.test(text)) failures.push(`${rel}: possible hardcoded secret (${pattern})`);
  }
  if (!/^@baseUrl = http:\/\/localhost:8080$/m.test(text)) {
    failures.push(`${rel}: missing "@baseUrl = http://localhost:8080"`);
  }
  if (!/@token = \{\{\$dotenv API_TOKEN\}\}/.test(text)) {
    failures.push(`${rel}: missing "@token = {{$dotenv API_TOKEN}}"`);
  }
  const authHeaders = (text.match(/^Authorization: Bearer \{\{token\}\}$/gm) ?? []).length;
  if (authHeaders < cases) failures.push(`${rel}: every request needs "Authorization: Bearer {{token}}"`);

  for (const match of text.matchAll(/^# Expected-Body:\s*(\{.*\})\s*$/gm)) {
    let parsed;
    try {
      parsed = JSON.parse(match[1]);
    } catch {
      failures.push(`${rel}: Expected-Body is not valid JSON: ${match[1].slice(0, 80)}`);
      continue;
    }
    for (const key of collectKeys(parsed)) {
      if (!/^[a-z][A-Za-z0-9]*$/.test(key)) {
        failures.push(`${rel}: JSON key "${key}" is not lowerCamelCase`);
      }
    }
  }

  for (const block of text.split(/^### /m).slice(1)) {
    const header = block.split('\n')[0] ?? '';
    if (!/^Case: normal - /.test(header)) continue;
    const method = /^(POST|PUT|PATCH)\b/m.exec(block);
    if (!method) continue;
    if (!/^Content-Type: application\/json$/m.test(block)) {
      failures.push(`${rel}: write request lacks "Content-Type: application/json"`);
    }
    const body = block.split('\n\n')[1]?.split('\n# ')[0]?.trim();
    if (!body) {
      failures.push(`${rel}: write request lacks a JSON body`);
      continue;
    }
    try {
      JSON.parse(body);
    } catch {
      failures.push(`${rel}: write request body is not valid JSON`);
    }
  }

  const hasWrite = /^(POST|PATCH|PUT|DELETE)\b/m.test(text);
  if (hasWrite && !/^# Expected-Status: 400$/m.test(text)) {
    failures.push(`${rel}: write endpoint needs a 400 validation error case`);
  }
  // A read endpoint backed by :id must cover 404.
  if (/:id/.test(expectedFiles.get(full)?.path ?? '') && !/^# Expected-Status: 404$/m.test(text)) {
    failures.push(`${rel}: resource read endpoint needs a 404 error case`);
  }
}

if (failures.length > 0) {
  console.error('HTTP contract check failed:');
  for (const failure of failures) console.error(`  - ${failure}`);
  process.exit(1);
}

console.log(`HTTP contract check passed: ${routes.length} route(s), ${walkHttpFiles(httpDir).length} .http file(s).`);
