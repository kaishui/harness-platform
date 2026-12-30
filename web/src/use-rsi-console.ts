import { useCallback, useEffect, useState } from 'react';
import {
  api,
  ApiError,
  type RsiAuditEvent,
  type RsiDrillResult,
  type RsiDrillScenario,
  type RsiPolicy,
} from './api';
import { getRsiCloudState, loadCloudAuditWithStatus, mirrorAuditEvents, type RsiCloudState } from './rsi-cloud';

/** 本地审计事件拉取上限（后端上限 500）。 */
export const AUDIT_LIMIT = 100;
/** 本次会话保留的演练记录条数。 */
const DRILL_HISTORY_LIMIT = 8;

export function formatError(error: unknown): string {
  if (error instanceof ApiError) return `${error.code} (${error.status}): ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

export function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

/** 长路径截断显示（保留头尾），完整路径由调用方放进 title。 */
export function truncatePath(path: string, max = 52): string {
  if (path.length <= max) return path;
  const head = path.slice(0, Math.max(8, max - 24));
  const tail = path.slice(-(max - head.length - 1));
  return `${head}…${tail}`;
}

export interface DrillHistoryEntry extends RsiDrillResult {
  /** 客户端记录的执行时间（后端结果里没有时间戳）。 */
  readonly at: string;
}

export interface RsiConsoleState {
  cloud: RsiCloudState;
  policy: RsiPolicy | null;
  policyError: string | null;
  policyLoading: boolean;
  refreshPolicy: () => Promise<void>;
  drillResult: RsiDrillResult | null;
  drillError: string | null;
  activeDrill: RsiDrillScenario | null;
  drillHistory: DrillHistoryEntry[];
  runDrill: (scenario: RsiDrillScenario) => Promise<void>;
  events: RsiAuditEvent[];
  auditError: string | null;
  auditLoading: boolean;
  kindFilter: string;
  setKindFilter: (kind: string) => void;
  refreshAudit: (kind: string) => Promise<RsiAuditEvent[] | null>;
  mirrorNote: string | null;
  mirrorFailed: boolean;
  mirroring: boolean;
  cloudEvents: RsiAuditEvent[] | null;
  cloudError: string | null;
  cloudLoading: boolean;
  refreshCloudAudit: () => Promise<void>;
}

/**
 * RSI 审计台的唯一状态源：策略、演练、本地审计、云端镜像。
 * 由 App 顶层调用一次，各视图共享，保证切换视图不丢状态、不重复请求。
 */
export function useRsiConsole(): RsiConsoleState {
  const cloud = getRsiCloudState();

  const [policy, setPolicy] = useState<RsiPolicy | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policyLoading, setPolicyLoading] = useState(true);

  const [drillResult, setDrillResult] = useState<RsiDrillResult | null>(null);
  const [drillError, setDrillError] = useState<string | null>(null);
  const [activeDrill, setActiveDrill] = useState<RsiDrillScenario | null>(null);
  const [drillHistory, setDrillHistory] = useState<DrillHistoryEntry[]>([]);

  const [events, setEvents] = useState<RsiAuditEvent[]>([]);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditLoading, setAuditLoading] = useState(true);
  const [kindFilter, setKindFilter] = useState('');

  const [mirrorNote, setMirrorNote] = useState<string | null>(null);
  const [mirrorFailed, setMirrorFailed] = useState(false);
  const [mirroring, setMirroring] = useState(false);

  const [cloudEvents, setCloudEvents] = useState<RsiAuditEvent[] | null>(null);
  const [cloudError, setCloudError] = useState<string | null>(null);
  const [cloudLoading, setCloudLoading] = useState(false);

  const refreshPolicy = useCallback(async (): Promise<void> => {
    setPolicyLoading(true);
    setPolicyError(null);
    try {
      setPolicy(await api.getRsiPolicy());
    } catch (error) {
      setPolicyError(formatError(error));
    } finally {
      setPolicyLoading(false);
    }
  }, []);

  const refreshAudit = useCallback(async (kind: string): Promise<RsiAuditEvent[] | null> => {
    setAuditLoading(true);
    setAuditError(null);
    try {
      const { events: list } = await api.listRsiAudit({ kind: kind || undefined, limit: AUDIT_LIMIT });
      setEvents(list);
      return list;
    } catch (error) {
      setAuditError(formatError(error));
      return null;
    } finally {
      setAuditLoading(false);
    }
  }, []);

  useEffect(() => {
    void refreshPolicy();
  }, [refreshPolicy]);

  useEffect(() => {
    void refreshAudit(kindFilter);
  }, [refreshAudit, kindFilter]);

  const refreshCloudAudit = useCallback(async (): Promise<void> => {
    setCloudLoading(true);
    setCloudError(null);
    try {
      const result = await loadCloudAuditWithStatus(AUDIT_LIMIT);
      if (result.error) {
        setCloudError(result.error);
        setCloudEvents(null);
      } else {
        setCloudEvents(result.events);
      }
    } catch (error) {
      setCloudError(formatError(error));
      setCloudEvents(null);
    } finally {
      setCloudLoading(false);
    }
  }, []);

  const runDrill = useCallback(
    async (scenario: RsiDrillScenario): Promise<void> => {
      setActiveDrill(scenario);
      setDrillError(null);
      setDrillResult(null);
      setMirrorNote(null);
      setMirrorFailed(false);
      try {
        const result = await api.runRsiDrill(scenario);
        setDrillResult(result);
        setDrillHistory((previous) => [{ ...result, at: new Date().toISOString() }, ...previous].slice(0, DRILL_HISTORY_LIMIT));
        // 演练本身已结束：先释放按钮，再刷新本地审计并镜像到云端（云未启用时为空操作）。
        setActiveDrill(null);
        const fresh = await refreshAudit(kindFilter);
        // 只镜像本次演练产生的事件（按 auditEventIds 精确匹配），避免页面刷新后重复镜像整张表。
        let toMirror: RsiAuditEvent[] = [];
        try {
          const { events: all } = await api.listRsiAudit({ limit: AUDIT_LIMIT });
          const generated = new Set(result.auditEventIds);
          toMirror = all.filter((event) => generated.has(event.id));
        } catch {
          toMirror = fresh ?? [];
        }
        if (toMirror.length > 0) {
          setMirroring(true);
          try {
            const mirrored = await mirrorAuditEvents(toMirror);
            if (mirrored.error) {
              setMirrorFailed(true);
              setMirrorNote(`云端镜像失败：${mirrored.error}`);
            } else if (mirrored.mirrored > 0) {
              setMirrorNote(`已镜像 ${mirrored.mirrored} 条审计事件到云端`);
            }
          } finally {
            setMirroring(false);
          }
        }
      } catch (error) {
        setDrillError(formatError(error));
      } finally {
        setActiveDrill(null);
      }
    },
    [kindFilter, refreshAudit],
  );

  return {
    cloud,
    policy,
    policyError,
    policyLoading,
    refreshPolicy,
    drillResult,
    drillError,
    activeDrill,
    drillHistory,
    runDrill,
    events,
    auditError,
    auditLoading,
    kindFilter,
    setKindFilter,
    refreshAudit,
    mirrorNote,
    mirrorFailed,
    mirroring,
    cloudEvents,
    cloudError,
    cloudLoading,
    refreshCloudAudit,
  };
}
