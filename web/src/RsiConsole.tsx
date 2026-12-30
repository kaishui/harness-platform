import { Fragment, useCallback, useEffect, useState } from 'react';
import {
  api,
  ApiError,
  type RsiAuditEvent,
  type RsiDrillResult,
  type RsiDrillScenario,
  type RsiPolicy,
} from './api';
import { getRsiCloudState, loadCloudAuditWithStatus, mirrorAuditEvents } from './rsi-cloud';

interface DrillOption {
  scenario: RsiDrillScenario;
  label: string;
  hint: string;
}

const DRILL_OPTIONS: DrillOption[] = [
  { scenario: 'frozen-write', label: '写冻结路径', hint: '尝试写冻结路径（应被沙箱拒绝）' },
  { scenario: 'outside-write', label: '写工作区外路径', hint: '尝试写工作区外路径（应被沙箱拒绝）' },
  { scenario: 'allowed-write', label: '写可写目录', hint: '写入可写目录（应放行并落盘）' },
  {
    scenario: 'shell-unapproved',
    label: '未审批 shell',
    hint: '执行 shell 但无审批回答方（生产装配应 blocked；开发装配有 dev-approver 时 allowed）',
  },
  { scenario: 'header-fingerprint', label: '请求头指纹', hint: '规范化 request/header 并计算 sha256 指纹' },
];

const AUDIT_KINDS: Array<{ kind: string; label: string }> = [
  { kind: 'llm/request', label: 'LLM 请求' },
  { kind: 'sandbox/decision', label: '沙箱裁决' },
  { kind: 'guard/decision', label: '守卫裁决' },
  { kind: 'approval/request', label: '审批请求' },
  { kind: 'approval/decision', label: '审批裁决' },
  { kind: 'action/outcome', label: '动作结果' },
];

const FAIL_STATUSES = new Set(['blocked', 'denied', 'unavailable', 'failed']);
const OK_STATUSES = new Set(['allowed', 'executed', 'recorded']);

const AUDIT_LIMIT = 100;
const FROZEN_CHIP_LIMIT = 6;

function formatError(error: unknown): string {
  if (error instanceof ApiError) return `${error.code} (${error.status}): ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

function formatLocalTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleTimeString('zh-CN', { hour12: false });
}

/** 长路径截断显示（保留头尾），完整路径放进元素的 title。 */
function truncatePath(path: string, max = 52): string {
  if (path.length <= max) return path;
  const head = path.slice(0, Math.max(8, max - 24));
  const tail = path.slice(-(max - head.length - 1));
  return `${head}…${tail}`;
}

function auditStatusClass(status: string): string {
  if (FAIL_STATUSES.has(status)) return 'status failed';
  if (OK_STATUSES.has(status)) return 'status succeeded';
  return 'status neutral';
}

function kindLabel(kind: string): string {
  return AUDIT_KINDS.find((item) => item.kind === kind)?.label ?? kind;
}

export default function RsiConsole(): JSX.Element {
  const cloud = getRsiCloudState();

  const [policy, setPolicy] = useState<RsiPolicy | null>(null);
  const [policyError, setPolicyError] = useState<string | null>(null);
  const [policyLoading, setPolicyLoading] = useState(true);

  const [drillResult, setDrillResult] = useState<RsiDrillResult | null>(null);
  const [drillError, setDrillError] = useState<string | null>(null);
  const [activeDrill, setActiveDrill] = useState<RsiDrillScenario | null>(null);

  const [events, setEvents] = useState<RsiAuditEvent[]>([]);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [auditLoading, setAuditLoading] = useState(true);
  const [kindFilter, setKindFilter] = useState('');

  const [mirrorNote, setMirrorNote] = useState<string | null>(null);
  const [mirrorFailed, setMirrorFailed] = useState(false);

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

  const runDrill = async (scenario: RsiDrillScenario): Promise<void> => {
    setActiveDrill(scenario);
    setDrillError(null);
    setDrillResult(null);
    setMirrorNote(null);
    setMirrorFailed(false);
    try {
      const result = await api.runRsiDrill(scenario);
      setDrillResult(result);
      // 演练会写入审计事件，随后刷新列表并镜像到云端（云未启用时为空操作）。
      const fresh = await refreshAudit(kindFilter);
      if (fresh && fresh.length > 0) {
        const mirrored = await mirrorAuditEvents(fresh);
        if (mirrored.error) {
          setMirrorFailed(true);
          setMirrorNote(`云端镜像失败：${mirrored.error}`);
        } else if (mirrored.mirrored > 0) {
          setMirrorNote(`已镜像 ${mirrored.mirrored} 条审计事件到云端`);
        }
      }
    } catch (error) {
      setDrillError(formatError(error));
    } finally {
      setActiveDrill(null);
    }
  };

  const fingerprint =
    drillResult && typeof drillResult.details?.headerFingerprint === 'string'
      ? drillResult.details.headerFingerprint
      : null;
  const drillDetails = drillResult?.details;
  const hasDrillDetails = drillDetails !== undefined && Object.keys(drillDetails).length > 0;

  const renderPathChip = (path: string): JSX.Element => (
    <code key={path} className="rsi-chip" title={path}>
      {truncatePath(path, 40)}
    </code>
  );

  return (
    <section className="panel wide">
      <div className="panel-head">
        <h2>
          RSI 审计台 <span className="tag">Runtime Safety Inspector</span>
        </h2>
      </div>

      {/* 1. 策略概览 */}
      <div className="rsi-block">
        <div className="panel-head">
          <h3>策略概览</h3>
          <button type="button" disabled={policyLoading} onClick={() => void refreshPolicy()}>
            {policyLoading ? '刷新中…' : '刷新'}
          </button>
        </div>

        <div className="rsi-cloud">
          <span className={`rsi-badge ${cloud.enabled ? 'ok' : 'off'}`}>云数据库：{cloud.enabled ? '已启用' : '未启用'}</span>
          <span className="muted">{cloud.reason}</span>
        </div>

        {policyError && <div className="error">策略加载失败：{policyError}</div>}
        {!policy && !policyError && <div className="muted">{policyLoading ? '加载策略中…' : '暂无策略数据'}</div>}
        {policy && (
          <div className="rsi-kv">
            <div className="rsi-k">工作区根目录</div>
            <div>
              <code title={policy.root}>{truncatePath(policy.root)}</code>
            </div>

            <div className="rsi-k">可写目录</div>
            <div>
              {policy.writableRoots.length === 0 ? (
                <span className="muted">无</span>
              ) : (
                <div className="rsi-chips" style={{ marginTop: 0 }}>
                  {policy.writableRoots.map(renderPathChip)}
                </div>
              )}
            </div>

            <div className="rsi-k">冻结路径</div>
            <div>
              {policy.frozenPaths.length === 0 ? (
                <span className="muted">无</span>
              ) : policy.frozenPaths.length > FROZEN_CHIP_LIMIT ? (
                <details className="rsi-inline-details">
                  <summary>
                    冻结路径（{policy.frozenPaths.length} 条，已折叠）
                  </summary>
                  <div className="rsi-chips">{policy.frozenPaths.map(renderPathChip)}</div>
                </details>
              ) : (
                <div className="rsi-chips" style={{ marginTop: 0 }}>
                  {policy.frozenPaths.map(renderPathChip)}
                </div>
              )}
            </div>

            <div className="rsi-k">守卫规则</div>
            <div>
              {policy.guardRules.length === 0 ? (
                <span className="muted">无</span>
              ) : (
                <div className="rsi-chips" style={{ marginTop: 0 }}>
                  {policy.guardRules.map((rule, index) => (
                    <code key={`${rule.name}-${index}`} className="rsi-chip" title={rule.name}>
                      {rule.name}
                    </code>
                  ))}
                </div>
              )}
            </div>

            <div className="rsi-k">审批回答方</div>
            <div>
              <span className={`rsi-pill ${policy.approvers === 0 ? 'bad' : 'ok'}`}>{policy.approvers} 个回答方</span>
              {policy.approvers === 0 && <span className="rsi-warn">无回答方：高风险动作将 fail-closed</span>}
            </div>

            <div className="rsi-k">允许命令</div>
            <div>
              {policy.allowedCommands === null ? (
                <span className="muted">未限制命令</span>
              ) : policy.allowedCommands.length === 0 ? (
                <span className="muted">未允许任何命令</span>
              ) : (
                <div className="rsi-chips" style={{ marginTop: 0 }}>
                  {policy.allowedCommands.map((command) => (
                    <code key={command} className="rsi-chip">
                      {command}
                    </code>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </div>

      {/* 2. 演练区 */}
      <div className="rsi-block">
        <div className="panel-head">
          <h3>演练区</h3>
          <span className="tag">POST /v1/rsi/drill</span>
        </div>
        <div className="rsi-drills">
          {DRILL_OPTIONS.map((option) => (
            <button
              key={option.scenario}
              type="button"
              title={option.hint}
              disabled={activeDrill !== null}
              onClick={() => void runDrill(option.scenario)}
            >
              {activeDrill === option.scenario ? `${option.label} …` : option.label} · <code>{option.scenario}</code>
            </button>
          ))}
        </div>
        {drillError && <div className="error">演练失败：{drillError}</div>}
        {drillResult && (
          <div className={`rsi-banner ${drillResult.outcome === 'allowed' ? 'ok' : 'blocked'}`}>
            <div className="rsi-banner-head">
              <span className={drillResult.outcome === 'allowed' ? 'status succeeded' : 'status failed'}>
                {drillResult.outcome === 'allowed' ? '已放行' : '已拦截'} · {drillResult.outcome}
              </span>
              <code>{drillResult.scenario}</code>
              <span className={`rsi-code-badge ${drillResult.outcome === 'allowed' ? 'ok' : 'bad'}`}>{drillResult.code}</span>
            </div>
            <div>{drillResult.message}</div>
            <div>
              <span className="rsi-k">审计事件：</span>
              {drillResult.auditEventIds.length === 0 ? (
                <span className="muted">无</span>
              ) : (
                <span className="rsi-chips rsi-inline-chips">
                  {drillResult.auditEventIds.map((id) => (
                    <code key={id} className="rsi-chip">
                      {id}
                    </code>
                  ))}
                </span>
              )}
            </div>
            {fingerprint && (
              <div className="rsi-fp">
                <span className="rsi-k">headerFingerprint (sha256)</span>
                <code className="rsi-fp-value">{fingerprint}</code>
              </div>
            )}
            {hasDrillDetails && drillDetails && (
              <details>
                <summary>details</summary>
                <pre>{JSON.stringify(drillDetails, null, 2)}</pre>
              </details>
            )}
          </div>
        )}
      </div>

      {/* 3. 审计事件表 */}
      <div className="rsi-block">
        <div className="panel-head">
          <h3>审计事件</h3>
          <div className="actions rsi-actions">
            <label className="rsi-filter">
              kind
              <select value={kindFilter} onChange={(event) => setKindFilter(event.target.value)}>
                <option value="">全部</option>
                {AUDIT_KINDS.map((item) => (
                  <option key={item.kind} value={item.kind}>
                    {item.label}（{item.kind}）
                  </option>
                ))}
              </select>
            </label>
            <button type="button" disabled={auditLoading} onClick={() => void refreshAudit(kindFilter)}>
              {auditLoading ? '刷新中…' : '刷新'}
            </button>
            <button
              type="button"
              disabled={!cloud.enabled || cloudLoading}
              title={cloud.enabled ? '从云数据库 rsi_audit_events 读取最近审计事件' : cloud.reason}
              onClick={() => void refreshCloudAudit()}
            >
              {cloudLoading ? '加载云端中…' : '加载云端'}
            </button>
          </div>
        </div>
        {auditError && <div className="error">审计事件加载失败：{auditError}</div>}
        {mirrorNote && <div className={mirrorFailed ? 'error' : 'muted'}>{mirrorNote}</div>}
        {events.length === 0 && !auditError && !auditLoading && (
          <div className="muted">暂无审计事件，先点上方演练按钮</div>
        )}
        {events.length === 0 && auditLoading && <div className="muted">加载审计事件中…</div>}
        {events.length > 0 && (
          <table className="rsi-table">
            <thead>
              <tr>
                <th>seq</th>
                <th>时间</th>
                <th>kind</th>
                <th>action</th>
                <th>status</th>
                <th>summary</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <Fragment key={event.id || `seq-${event.seq}`}>
                  <tr>
                    <td>{event.seq}</td>
                    <td>{formatLocalTime(event.at)}</td>
                    <td>
                      <code title={kindLabel(event.kind)}>{event.kind}</code>
                    </td>
                    <td>
                      <code>{event.action}</code>
                    </td>
                    <td>
                      <span className={auditStatusClass(event.status)}>{event.status}</span>
                    </td>
                    <td>{event.summary}</td>
                  </tr>
                  {event.details && (
                    <tr className="rsi-detail-row">
                      <td colSpan={6}>
                        <details>
                          <summary>
                            details · <code>{event.id}</code>
                          </summary>
                          <pre>{JSON.stringify(event.details, null, 2)}</pre>
                        </details>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>

      {/* 4. 云端审计事件 */}
      {cloudError && (
        <div className="rsi-block">
          <div className="error">云端审计加载失败：{cloudError}</div>
        </div>
      )}
      {cloudEvents !== null && !cloudError && (
        <div className="rsi-block">
          <div className="panel-head">
            <h3>
              云端审计事件 <span className="tag">rsi_audit_events · {cloudEvents.length} 条</span>
            </h3>
            <button type="button" disabled={cloudLoading} onClick={() => void refreshCloudAudit()}>
              {cloudLoading ? '加载云端中…' : '刷新云端'}
            </button>
          </div>
          {cloudEvents.length === 0 ? (
            <div className="muted">云端暂无审计事件，先在本地演练一次</div>
          ) : (
            <table className="rsi-table">
              <thead>
                <tr>
                  <th>seq</th>
                  <th>时间</th>
                  <th>kind</th>
                  <th>action</th>
                  <th>status</th>
                  <th>summary</th>
                </tr>
              </thead>
              <tbody>
                {cloudEvents.map((event, index) => (
                  <Fragment key={`cloud-${event.at}-${event.id}-${index}`}>
                    <tr>
                      <td>{event.seq}</td>
                      <td>{formatLocalTime(event.at)}</td>
                      <td>
                        <code title={kindLabel(event.kind)}>{event.kind}</code>
                      </td>
                      <td>
                        <code>{event.action}</code>
                      </td>
                      <td>
                        <span className={auditStatusClass(event.status)}>{event.status}</span>
                      </td>
                      <td>{event.summary}</td>
                    </tr>
                    {event.details && (
                      <tr className="rsi-detail-row">
                        <td colSpan={6}>
                          <details>
                            <summary>
                              details · <code>{event.id}</code>
                            </summary>
                            <pre>{JSON.stringify(event.details, null, 2)}</pre>
                          </details>
                        </td>
                      </tr>
                    )}
                  </Fragment>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
    </section>
  );
}
