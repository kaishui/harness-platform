/**
 * 云数据库同步的抽象层（RSI 审计事件 → WorkBuddy 云数据库 `rsi_audit_events`）。
 *
 * 当前云服务尚未开通：`getRsiCloudState()` 固定返回未启用，镜像/加载函数都是
 * 无副作用的空实现，不会发出任何网络请求。
 *
 * 开通后接入步骤（未来工作，勿在本分支引入未安装依赖）：
 * 1. 在服务端/构建期注入 WorkBuddy `publicConfig`（endpoint / publishableKey /
 *    oauthRelayBaseUrl），初始化 `@tencent-ai/workbuddy-cloud-sdk` 的
 *    `createWorkBuddyCloud(publicConfig)` 客户端；
 * 2. 在 `mirrorAuditEvents` 中把本地 `/v1/rsi/audit` 拉到的审计事件批量 upsert
 *    到云表 `rsi_audit_events`（按 `id` 幂等去重）；
 * 3. 在 `loadCloudAudit` 中按 `seq` 倒序/升序读取云表，补齐本地事件；
 * 4. 把 `getRsiCloudState()` 改为根据客户端是否可用返回 `{ enabled: true, reason: '' }`。
 *
 * 约束：本文件目前不得 import 任何未安装的包，保持 `vite build` 可通过。
 */
import type { RsiAuditEvent } from './api';

export interface RsiCloudState {
  enabled: boolean;
  reason: string;
}

/** 云数据库当前状态；未开通时 `enabled: false` 并给出可展示的原因。 */
export function getRsiCloudState(): RsiCloudState {
  return { enabled: false, reason: '云服务未开通（WorkBuddy 云数据库待确认开通）' };
}

/**
 * 把本地审计事件镜像到云表。
 * 未启用时直接返回 `{ mirrored: 0 }`，不发任何请求；
 * 启用后（未来实现）批量写入 `rsi_audit_events` 并返回实际写入条数。
 */
export async function mirrorAuditEvents(events: RsiAuditEvent[]): Promise<{ mirrored: number; error?: string }> {
  if (!getRsiCloudState().enabled) return { mirrored: 0 };
  // TODO(cloud): 使用 createWorkBuddyCloud(publicConfig) 批量 upsert 到 rsi_audit_events。
  return { mirrored: events.length };
}

/**
 * 从云表读取审计事件。
 * 未启用时返回空数组，不发起请求。
 */
export async function loadCloudAudit(_limit: number): Promise<RsiAuditEvent[]> {
  if (!getRsiCloudState().enabled) return [];
  // TODO(cloud): 从 rsi_audit_events 按 seq 升序读取最近 limit 条。
  return [];
}
