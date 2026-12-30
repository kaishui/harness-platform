import { readFileSync, statSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { dirname, extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { PluginHostImpl } from '../kernel/plugin-host.js';
import { EXECUTOR_REGISTRY_SERVICE } from '../executor/registry.js';
import type { ExecutorRegistryService } from '../executor/types.js';
import { WORKFLOW_SERVICE, type WorkflowDefinition, type WorkflowEngineService } from '../workflow/types.js';
import { WorkflowValidationError } from '../workflow/engine.js';
import {
  PIPELINE_KERNEL_SERVICE,
  type PipelineKernelService,
  type DefinePipelineRequest,
} from '../pipeline/types.js';
import { PipelineError } from '../pipeline/kernel.js';
import { SCHEDULE_SERVICE, type ScheduleService } from '../finance/schedule.js';
import { AUDIT_KINDS } from '../rsi/audit-log.js';
import { DRILL_SCENARIOS, runRsiDrill, type DrillScenario } from '../rsi/drill.js';
import {
  RSI_APPROVAL_SERVICE,
  RSI_AUDIT_LOG_SERVICE,
  RSI_SANDBOX_POLICY_SERVICE,
  RSI_TOOL_GUARD_SERVICE,
  type ApprovalService,
  type RsiAuditKind,
  type RsiAuditLogService,
  type SandboxPolicyService,
  type ToolGuardService,
} from '../rsi/types.js';
import { ApiError, INVALID_ARGUMENT, NOT_FOUND, errorBody } from './errors.js';

export interface ApiResponse {
  readonly status: number;
  readonly body?: unknown;
}

/** Route table: one entry per backend endpoint, mirrored by a .http contract file. */
export type RouteHandler = (request: {
  readonly params: Readonly<Record<string, string>>;
  readonly query: URLSearchParams;
  readonly body: unknown;
}) => ApiResponse | Promise<ApiResponse>;

export interface RouteDefinition {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly handler: RouteHandler;
}

const MAX_BODY_BYTES = 1024 * 1024;

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string);
    size += buffer.length;
    if (size > MAX_BODY_BYTES) {
      throw new ApiError(413, 'PAYLOAD_TOO_LARGE', 'request body exceeds 1 MiB');
    }
    chunks.push(buffer);
  }
  if (chunks.length === 0) return undefined;
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return undefined;
  const contentType = (req.headers['content-type'] ?? '').split(';')[0]?.trim().toLowerCase();
  if (contentType && contentType !== 'application/json') {
    throw INVALID_ARGUMENT('Content-Type must be application/json');
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw INVALID_ARGUMENT('request body is not valid JSON');
  }
}

/** Compile `/v1/workflows/:id` style paths into a matcher. */
function compilePath(path: string): { regex: RegExp; keys: string[] } {
  const keys: string[] = [];
  const source = path
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) {
        keys.push(segment.slice(1));
        return '([^/]+)';
      }
      return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('/');
  return { regex: new RegExp(`^${source}$`), keys };
}

function writeJson(res: ServerResponse, status: number, body: unknown): void {
  if (body === undefined) {
    res.writeHead(status);
    res.end();
    return;
  }
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    'cache-control': 'no-store',
  });
  res.end(payload);
}

function asObject(value: unknown, what: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw INVALID_ARGUMENT(`${what} must be a JSON object`);
  }
  return value as Record<string, unknown>;
}

function requireString(value: unknown, field: string, maxLength = 200_000): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw INVALID_ARGUMENT(`"${field}" must be a non-empty string`);
  }
  if (value.length > maxLength) throw INVALID_ARGUMENT(`"${field}" is too long`);
  return value;
}

/** Validate and normalize a workflow definition from the request body. */
export function parseWorkflowDefinition(body: unknown): WorkflowDefinition {
  const root = asObject(body, 'request body');
  const nodesRaw = root.nodes;
  if (!Array.isArray(nodesRaw) || nodesRaw.length === 0) {
    throw INVALID_ARGUMENT('"nodes" must be a non-empty array');
  }
  const nodes = nodesRaw.map((entry, index) => {
    const node = asObject(entry, `nodes[${index}]`);
    const id = requireString(node.id, `nodes[${index}].id`, 128);
    if (!/^[A-Za-z0-9_-]+$/.test(id)) {
      throw INVALID_ARGUMENT(`"nodes[${index}].id" must match [A-Za-z0-9_-]+`);
    }
    const type = requireString(node.type, `nodes[${index}].type`, 128);
    const dependsOn = node.depends_on ?? node.dependsOn ?? [];
    if (!Array.isArray(dependsOn) || dependsOn.some((dep) => typeof dep !== 'string')) {
      throw INVALID_ARGUMENT(`"nodes[${index}].depends_on" must be an array of node ids`);
    }
    const inputs = node.inputs ?? {};
    asObject(inputs, `nodes[${index}].inputs`);
    const onFailure = node.onFailure;
    if (onFailure !== undefined && onFailure !== 'fail' && onFailure !== 'skip') {
      throw INVALID_ARGUMENT(`"nodes[${index}].onFailure" must be "fail" or "skip"`);
    }
    return {
      id,
      type,
      depends_on: dependsOn as string[],
      inputs: inputs as Record<string, unknown>,
      ...(onFailure !== undefined ? { onFailure: onFailure as 'fail' | 'skip' } : {}),
    };
  });
  if (root.id !== undefined && typeof root.id !== 'string') {
    throw INVALID_ARGUMENT('"id" must be a string');
  }
  return { ...(typeof root.id === 'string' ? { id: root.id } : {}), nodes };
}

/** Build the route table from the services currently registered in the host. */
export function createRoutes(host: PluginHostImpl): RouteDefinition[] {
  const executors = (): ExecutorRegistryService => {
    const registry = host.context.tryGet<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
    if (!registry) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'executorRegistry service is not available');
    return registry;
  };
  const workflows = (): WorkflowEngineService => {
    const engine = host.context.tryGet<WorkflowEngineService>(WORKFLOW_SERVICE);
    if (!engine) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'workflow service is not available');
    return engine;
  };
  const pipelines = (): PipelineKernelService => {
    const kernel = host.context.tryGet<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    if (!kernel) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'pipelineKernel service is not available');
    return kernel;
  };
  const schedules = (): ScheduleService => {
    const service = host.context.tryGet<ScheduleService>(SCHEDULE_SERVICE);
    if (!service) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'financeSchedule service is not available');
    return service;
  };
  const rsiAudit = (): RsiAuditLogService => {
    const service = host.context.tryGet<RsiAuditLogService>(RSI_AUDIT_LOG_SERVICE);
    if (!service) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'rsiAuditLog service is not available');
    return service;
  };
  const rsiPolicy = (): SandboxPolicyService => {
    const service = host.context.tryGet<SandboxPolicyService>(RSI_SANDBOX_POLICY_SERVICE);
    if (!service) throw new ApiError(503, 'SERVICE_UNAVAILABLE', 'rsiSandboxPolicy service is not available');
    return service;
  };
  const pipelineError = (error: unknown): never => {
    if (error instanceof PipelineError) {
      if (error.code === 'NOT_FOUND') throw NOT_FOUND(error.message);
      if (error.code === 'INVALID_ARGUMENT') throw INVALID_ARGUMENT(error.message);
      throw new ApiError(503, 'FAILED_PRECONDITION', error.message);
    }
    throw error;
  };
  const page = <T>(all: readonly T[], query: URLSearchParams): { items: T[]; nextPageToken?: string } => {
    const pageSize = query.get('pageSize');
    if (pageSize !== null && !/^[1-9][0-9]*$/.test(pageSize)) {
      throw INVALID_ARGUMENT('"pageSize" must be a positive integer');
    }
    const size = pageSize === null ? all.length : Number(pageSize);
    const start = Number(query.get('pageToken') ?? '0');
    if (!Number.isInteger(start) || start < 0) {
      throw INVALID_ARGUMENT('"pageToken" must be a non-negative integer');
    }
    const items = all.slice(start, start + size);
    const next = start + size < all.length ? String(start + size) : undefined;
    return { items, ...(next !== undefined ? { nextPageToken: next } : {}) };
  };

  return [
    {
      method: 'GET',
      path: '/v1/executors',
      handler: (request) => {
        const pageSize = request.query.get('pageSize');
        if (pageSize !== null && !/^[1-9][0-9]*$/.test(pageSize)) {
          throw INVALID_ARGUMENT('"pageSize" must be a positive integer');
        }
        const all = executors().list();
        const size = pageSize === null ? all.length : Number(pageSize);
        const start = Number(request.query.get('pageToken') ?? '0');
        if (!Number.isInteger(start) || start < 0) {
          throw INVALID_ARGUMENT('"pageToken" must be a non-negative integer');
        }
        const page = all.slice(start, start + size);
        const next = start + size < all.length ? String(start + size) : undefined;
        return {
          status: 200,
          body: {
            executors: page,
            ...(next !== undefined ? { nextPageToken: next } : {}),
          },
        };
      },
    },
    {
      method: 'POST',
      path: '/v1/workflows/run',
      handler: async (request) => {
        const body = asObject(request.body, 'request body');
        const definition = parseWorkflowDefinition(body);
        let run;
        try {
          run = await workflows().run(definition);
        } catch (error) {
          if (error instanceof WorkflowValidationError) throw INVALID_ARGUMENT(error.message);
          throw error;
        }
        return { status: 201, body: run };
      },
    },
    {
      method: 'GET',
      path: '/v1/workflows/:id',
      handler: (request) => {
        const id = request.params.id ?? '';
        const run = workflows().get(id);
        if (!run) throw NOT_FOUND(`Workflow run "${id}" not found`);
        return { status: 200, body: run };
      },
    },
    {
      method: 'POST',
      path: '/v1/pipelines/define',
      handler: (request) => {
        const body = asObject(request.body, 'request body');
        const nodesRaw = body.nodes;
        if (!Array.isArray(nodesRaw) || nodesRaw.length === 0) {
          throw INVALID_ARGUMENT('"nodes" must be a non-empty array');
        }
        const requestBody: DefinePipelineRequest = {
          id: requireString(body.id, 'id', 64),
          ...(body.description !== undefined ? { description: requireString(body.description, 'description', 512) } : {}),
          nodes: parseWorkflowDefinition({ nodes: nodesRaw }).nodes,
        };
        try {
          return { status: 201, body: pipelines().define(requestBody) };
        } catch (error) {
          return pipelineError(error);
        }
      },
    },
    {
      method: 'GET',
      path: '/v1/pipelines',
      handler: (request) => {
        const paged = page(pipelines().list(), request.query);
        return {
          status: 200,
          body: {
            pipelines: paged.items,
            ...(paged.nextPageToken !== undefined ? { nextPageToken: paged.nextPageToken } : {}),
          },
        };
      },
    },
    {
      method: 'GET',
      path: '/v1/pipelines/runs',
      handler: (request) => {
        const pipelineId = request.query.get('pipelineId') ?? undefined;
        const paged = page(pipelines().listRuns(pipelineId ?? undefined), request.query);
        return {
          status: 200,
          body: {
            runs: paged.items,
            ...(paged.nextPageToken !== undefined ? { nextPageToken: paged.nextPageToken } : {}),
          },
        };
      },
    },
    {
      method: 'GET',
      path: '/v1/pipelines/runs/:id',
      handler: (request) => {
        const id = request.params.id ?? '';
        const run = pipelines().getRun(id);
        if (!run) throw NOT_FOUND(`Pipeline run "${id}" not found`);
        return { status: 200, body: run };
      },
    },
    {
      method: 'POST',
      path: '/v1/pipelines/:id/run',
      handler: async (request) => {
        const body = request.body === undefined ? {} : asObject(request.body, 'request body');
        const trigger = body.trigger;
        if (trigger !== undefined && trigger !== 'manual' && trigger !== 'cron' && trigger !== 'http') {
          throw INVALID_ARGUMENT('"trigger" must be "manual", "cron" or "http"');
        }
        try {
          const run = await pipelines().run(request.params.id ?? '', { trigger: trigger ?? 'manual' });
          return { status: 201, body: run };
        } catch (error) {
          return pipelineError(error);
        }
      },
    },
    {
      method: 'GET',
      path: '/v1/pipelines/:id',
      handler: (request) => {
        const id = request.params.id ?? '';
        const kernel = pipelines();
        const definition = kernel.get(id);
        if (!definition) throw NOT_FOUND(`Pipeline "${id}" not found`);
        return { status: 200, body: { ...definition, definitionHash: kernel.definitionHash(id) } };
      },
    },
    {
      method: 'GET',
      path: '/v1/schedules',
      handler: (request) => {
        const all = schedules().list();
        const paged = page(all, request.query);
        return {
          status: 200,
          body: {
            schedules: paged.items,
            ...(paged.nextPageToken !== undefined ? { nextPageToken: paged.nextPageToken } : {}),
          },
        };
      },
    },
    {
      method: 'GET',
      path: '/v1/rsi/audit',
      handler: (request) => {
        const auditLog = rsiAudit();
        const kindParam = request.query.get('kind');
        if (kindParam !== null && !AUDIT_KINDS.includes(kindParam as RsiAuditKind)) {
          throw INVALID_ARGUMENT(`"kind" must be one of ${AUDIT_KINDS.join(', ')}`);
        }
        const action = request.query.get('action');
        const limitParam = request.query.get('limit');
        let limit = 100;
        if (limitParam !== null) {
          if (!/^[1-9][0-9]*$/.test(limitParam) || Number(limitParam) > 500) {
            throw INVALID_ARGUMENT('"limit" must be an integer between 1 and 500');
          }
          limit = Number(limitParam);
        }
        const events = auditLog.list({
          ...(kindParam !== null ? { kind: kindParam as RsiAuditKind } : {}),
          ...(action !== null && action !== '' ? { action } : {}),
          limit,
        });
        return { status: 200, body: { events, count: events.length } };
      },
    },
    {
      method: 'GET',
      path: '/v1/rsi/policy',
      handler: () => {
        const policy = rsiPolicy();
        const guard = host.context.tryGet<ToolGuardService>(RSI_TOOL_GUARD_SERVICE);
        const approval = host.context.tryGet<ApprovalService>(RSI_APPROVAL_SERVICE);
        return {
          status: 200,
          body: {
            root: policy.root,
            writableRoots: [...policy.writableRoots],
            frozenPaths: [...policy.frozenPaths],
            allowedCommands: policy.allowedCommands === null ? null : [...policy.allowedCommands],
            guardRules: guard ? guard.listRules().map((rule) => ({ name: rule.name })) : [],
            approvers: approval ? approval.responderCount() : 0,
          },
        };
      },
    },
    {
      method: 'POST',
      path: '/v1/rsi/drill',
      handler: async (request) => {
        const body = asObject(request.body, 'request body');
        const scenario = requireString(body.scenario, 'scenario', 64);
        if (!DRILL_SCENARIOS.includes(scenario as DrillScenario)) {
          throw INVALID_ARGUMENT(`"scenario" must be one of ${DRILL_SCENARIOS.join(', ')}`);
        }
        rsiAudit();
        rsiPolicy();
        const result = await runRsiDrill(host.context, scenario as DrillScenario);
        return { status: 200, body: result };
      },
    },
  ];
}

const WEB_DIST = resolve(dirname(fileURLToPath(import.meta.url)), '../../../web/dist');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** Serve the built SPA (web/dist) for non-API GET requests; returns false when no file matches. */
function serveStatic(baseDir: string, pathname: string, res: ServerResponse): boolean {
  if (!statSync(join(baseDir, 'index.html'), { throwIfNoEntry: false })) return false;
  const relative = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
  const candidate = resolve(join(baseDir, relative === '' ? 'index.html' : relative));
  if (!candidate.startsWith(baseDir + sep) && candidate !== baseDir) return false;
  const file = statSync(candidate, { throwIfNoEntry: false })?.isFile() ? candidate : join(baseDir, 'index.html');
  const stat = statSync(file, { throwIfNoEntry: false });
  if (!stat?.isFile()) return false;
  const body = readFileSync(file);
  res.writeHead(200, {
    'content-type': MIME[extname(file)] ?? 'application/octet-stream',
    'content-length': body.length,
    'cache-control': extname(file) === '.html' ? 'no-store' : 'public, max-age=3600',
  });
  res.end(body);
  return true;
}

/** Minimal Node HTTP surface around the route table. */
export class BackendServer {
  private readonly routes: RouteDefinition[];
  private readonly compiled: Array<{ method: string; regex: RegExp; keys: string[]; handler: RouteHandler }>;

  constructor(private readonly host: PluginHostImpl, private readonly staticDir = WEB_DIST) {
    this.routes = createRoutes(host);
    this.compiled = this.routes.map((route) => ({
      method: route.method,
      ...compilePath(route.path),
      handler: route.handler,
    }));
  }

  /** Route list for contract checks and diagnostics. */
  definitions(): RouteDefinition[] {
    return this.routes;
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const method = (req.method ?? 'GET').toUpperCase();
      const matched = this.compiled.find((route) => route.method === method && route.regex.test(url.pathname));
      if (!matched) {
        const pathExists = this.compiled.some((route) => route.regex.test(url.pathname));
        if (pathExists) {
          throw new ApiError(405, 'METHOD_NOT_ALLOWED', `method ${method} is not allowed on ${url.pathname}`);
        }
        // Static SPA: GET/HEAD requests that are not API calls fall back to web/dist.
        if ((method === 'GET' || method === 'HEAD') && !url.pathname.startsWith('/v1/')) {
          if (serveStatic(this.staticDir, url.pathname, res)) return;
        }
        throw NOT_FOUND(`no route for ${method} ${url.pathname}`);
      }
      const exec = matched.regex.exec(url.pathname) ?? [];
      const params: Record<string, string> = {};
      matched.keys.forEach((key, index) => {
        params[key] = decodeURIComponent(exec[index + 1] ?? '');
      });
      const body = method === 'GET' || method === 'DELETE' ? undefined : await readBody(req);
      const response = await matched.handler({ params, query: url.searchParams, body });
      writeJson(res, response.status, response.body);
    } catch (error) {
      if (error instanceof ApiError) {
        writeJson(res, error.httpStatus, error.toBody());
        return;
      }
      const message = error instanceof Error ? error.message : 'internal error';
      writeJson(res, 500, errorBody('INTERNAL', message));
    }
  }
}
