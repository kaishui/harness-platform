/**
 * RSI 审计事件的 WorkBuddy 云数据库同步层。
 *
 * 云服务已为应用「RSI 审计台」（wbapp_2yEToPqCnHoGkcmmU1ra6a）开通：
 * - 数据表 `rsi_audit_events`：公开只读（RLS SELECT policy），无 update / delete；
 * - 写入只允许通过带校验的 SECURITY DEFINER 追加函数 `rsi_append_audit_event`
 *   （幂等，按 event_key 去重；不向 anon 授予表写权限）。
 *
 * SDK 以官方 IIFE 构建随应用静态托管（本环境 npm/pnpm install 不可达，CDN 也被网络拦截）：
 *   /vendor/workbuddy-cloud-sdk.global.js（来源 npm registry 的
 *   @tencent-ai/workbuddy-cloud-sdk@dev 包内 lib/index.global.js，含 LICENSE）
 * 全局对象是 `WorkBuddyCloud`（不是裸的 `createWorkBuddyCloud`）。
 */
import type { RsiAuditEvent } from './api';

/** 来自 workbuddy_cloud_service activate 返回的 publicConfig（可公开的应用侧配置）。 */
const PUBLIC_CONFIG = {
  endpoint: 'https://rsi-audit-console.app.workbuddy.host',
  oauthRelayBaseUrl: 'https://www.workbuddy.cn/v2/as/genie-baas/oauth',
  publishableKey: 'wbpk_2yEToPqCnHoGkcmmU1ra6a_cfCyqhpK8GFcUk7EQXT2UqRiCcGZ6dSv',
} as const;

const AUDIT_TABLE = 'rsi_audit_events';
const APPEND_RPC = 'rsi_append_audit_event';
const CLOUD_AUDIT_LIMIT = 200;

// ---------------------------------------------------------------------------
// Minimal structural types for the CDN SDK global (no npm types available).
// ---------------------------------------------------------------------------

interface CloudError {
  message?: string;
  code?: string;
  details?: string;
  hint?: string;
}

interface CloudResult<T = unknown> {
  data: T | null;
  error: CloudError | null;
}

interface CloudQuery<T = unknown> extends PromiseLike<CloudResult<T>> {
  select(columns?: string, options?: { count?: 'exact' | 'planned' | 'estimated'; head?: boolean }): CloudQuery<T>;
  order(column: string, options?: { ascending?: boolean }): CloudQuery<T>;
  limit(count: number): CloudQuery<T>;
  eq(column: string, value: unknown): CloudQuery<T>;
}

interface CloudDatabaseModule {
  from(table: string): CloudQuery;
  rpc(fn: string, args?: Record<string, unknown>): CloudQuery;
}

interface CloudClient {
  database: CloudDatabaseModule;
}

interface WorkBuddyCloudGlobal {
  createWorkBuddyCloud(config: {
    endpoint: string;
    oauthRelayBaseUrl?: string;
    publishableKey: string;
  }): CloudClient;
}

declare global {
  interface Window {
    WorkBuddyCloud?: WorkBuddyCloudGlobal;
  }
}

export interface RsiCloudState {
  enabled: boolean;
  reason: string;
}

interface CloudAuditRow {
  event_id: string;
  seq: number | string;
  kind: string;
  action: string;
  status: string;
  summary: string;
  details?: Record<string, unknown> | null;
  occurred_at: string;
}

let cachedClient: CloudClient | null | undefined;

function getCloudClient(): CloudClient | null {
  if (cachedClient !== undefined) return cachedClient;
  try {
    const factory = typeof window !== 'undefined' ? window.WorkBuddyCloud : undefined;
    if (!factory) {
      cachedClient = null;
      return cachedClient;
    }
    cachedClient = factory.createWorkBuddyCloud({
      endpoint: PUBLIC_CONFIG.endpoint,
      oauthRelayBaseUrl: PUBLIC_CONFIG.oauthRelayBaseUrl,
      publishableKey: PUBLIC_CONFIG.publishableKey,
    });
  } catch {
    cachedClient = null;
  }
  return cachedClient;
}

/** 云数据库当前状态：SDK 全局可用即启用，否则给出可展示的原因。 */
export function getRsiCloudState(): RsiCloudState {
  if (getCloudClient()) {
    return { enabled: true, reason: `已连接 WorkBuddy 云数据库（${AUDIT_TABLE}）` };
  }
  return { enabled: false, reason: '云 SDK 未加载（vendor 脚本不可用），仅本地审计可用' };
}

/** 云端幂等键：同一次进程的同一事件 `at` 与 `id` 稳定，重启后 `evt-N` 重号也不会撞键。 */
function eventKey(event: RsiAuditEvent): string {
  return `${event.at}|${event.id}`;
}

const mirroredKeys = new Set<string>();

/**
 * 把本地审计事件镜像到云表（逐条调用 `rsi_append_audit_event`，幂等）。
 * 本页已成功镜像过的事件会跳过，避免重复请求。
 */
export async function mirrorAuditEvents(events: RsiAuditEvent[]): Promise<{ mirrored: number; error?: string }> {
  const client = getCloudClient();
  if (!client) return { mirrored: 0 };
  const pending = events.filter((event) => !mirroredKeys.has(eventKey(event)));
  if (pending.length === 0) return { mirrored: 0 };

  let mirrored = 0;
  let firstError: string | undefined;
  for (const event of pending) {
    try {
      const { data, error } = await client.database.rpc(APPEND_RPC, {
        p_event_key: eventKey(event),
        p_event_id: event.id,
        p_seq: event.seq,
        p_kind: event.kind,
        p_action: event.action,
        p_status: event.status,
        p_summary: event.summary,
        p_details: event.details ?? null,
        p_occurred_at: event.at,
      });
      if (error) {
        firstError ??= error.message ?? error.code ?? 'cloud rpc failed';
        continue;
      }
      mirroredKeys.add(eventKey(event));
      if (data === true) mirrored += 1;
    } catch (error) {
      firstError ??= error instanceof Error ? error.message : String(error);
    }
  }
  return firstError ? { mirrored, error: firstError } : { mirrored };
}

function rowToAuditEvent(row: CloudAuditRow): RsiAuditEvent {
  const event: RsiAuditEvent = {
    seq: Number(row.seq),
    id: row.event_id,
    at: row.occurred_at,
    kind: row.kind,
    action: row.action,
    status: row.status,
    summary: row.summary,
  };
  return row.details ? { ...event, details: row.details } : event;
}

/** 从云表读取最近 `limit` 条审计事件（按时间升序返回），并带回错误信息。 */
export async function loadCloudAuditWithStatus(
  limit = CLOUD_AUDIT_LIMIT,
): Promise<{ events: RsiAuditEvent[]; error?: string }> {
  const client = getCloudClient();
  if (!client) return { events: [], error: '云 SDK 未加载（vendor 脚本不可用）' };
  try {
    const { data, error } = await client.database
      .from(AUDIT_TABLE)
      .select('event_id, seq, kind, action, status, summary, details, occurred_at')
      .order('occurred_at', { ascending: false })
      .limit(Math.max(1, Math.min(limit, 500)));
    if (error) return { events: [], error: error.message ?? error.code ?? 'cloud query failed' };
    const rows = Array.isArray(data) ? (data as CloudAuditRow[]) : [];
    // 按发生时间升序；同一秒内的事件再用 seq 稳定排序，避免云端乱序展示。
    const events = rows.map(rowToAuditEvent);
    events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.seq - b.seq));
    return { events };
  } catch (error) {
    return { events: [], error: error instanceof Error ? error.message : String(error) };
  }
}

/** 从云表读取最近 `limit` 条审计事件（失败时返回空数组）。 */
export async function loadCloudAudit(limit = CLOUD_AUDIT_LIMIT): Promise<RsiAuditEvent[]> {
  const { events } = await loadCloudAuditWithStatus(limit);
  return events;
}
