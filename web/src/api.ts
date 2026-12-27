/** Shared response types mirroring the backend's JSON shapes. */
export interface FailureContract {
  retryable: boolean;
  maxRetries: number;
  timeoutMs: number;
}

export interface ExecutorInfo {
  type: string;
  failureContract: FailureContract;
}

export interface NodeRunResult {
  nodeId: string;
  type: string;
  status: 'succeeded' | 'failed' | 'skipped' | 'cancelled';
  attempts: number;
  output?: unknown;
  error?: string;
  startedAt: string;
  finishedAt: string;
}

export interface WorkflowRun {
  id: string;
  status: 'running' | 'succeeded' | 'failed' | 'partial';
  nodes: Record<string, NodeRunResult>;
  error?: string;
  startedAt: string;
  finishedAt?: string;
}

export interface PipelineRun {
  id: string;
  pipelineId: string;
  status: string;
  runId: string;
  batchId: string;
  definitionHash: string;
  trigger: { kind: string; at: string; schedule?: string };
  nodes: Record<string, { nodeId: string; status: string; outputSha256: string | null; error?: string }>;
  error?: string;
}

export interface ApiErrorBody {
  error: { code: string; message: string };
}

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: { accept: 'application/json', ...(init?.body ? { 'content-type': 'application/json' } : {}), ...init?.headers },
  });
  const text = await response.text();
  const payload: unknown = text ? JSON.parse(text) : undefined;
  if (!response.ok) {
    const body = payload as ApiErrorBody | undefined;
    throw new ApiError(response.status, body?.error.code ?? 'HTTP_ERROR', body?.error.message ?? response.statusText);
  }
  return payload as T;
}

export const api = {
  listExecutors: () => request<{ executors: ExecutorInfo[] }>('/v1/executors'),
  runWorkflow: (body: unknown) =>
    request<WorkflowRun>('/v1/workflows/run', { method: 'POST', body: JSON.stringify(body) }),
  getWorkflow: (id: string) => request<WorkflowRun>(`/v1/workflows/${encodeURIComponent(id)}`),
  runPipeline: (pipelineId: string) =>
    request<PipelineRun>(`/v1/pipelines/${encodeURIComponent(pipelineId)}/run`, {
      method: 'POST',
      body: JSON.stringify({ trigger: 'manual' }),
    }),
  listPipelines: () => request<{ pipelines: unknown[] }>('/v1/pipelines'),
  listPipelineRuns: (pipelineId: string) =>
    request<{ runs: PipelineRun[] }>(`/v1/pipelines/runs?pipelineId=${encodeURIComponent(pipelineId)}`),
};
