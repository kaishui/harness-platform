import { Fragment, useState } from 'react';
import { Icon } from '../icons';
import { CopyButton, EmptyState, JsonBlock, Note, StatusPill } from '../components';
import { formatLocalTime, type RsiConsoleState } from '../use-rsi-console';
import type { RsiAuditEvent } from '../api';

const AUDIT_KINDS: Array<{ kind: string; label: string }> = [
  { kind: 'llm/request', label: 'LLM 请求' },
  { kind: 'sandbox/decision', label: '沙箱裁决' },
  { kind: 'guard/decision', label: '守卫裁决' },
  { kind: 'approval/request', label: '审批请求' },
  { kind: 'approval/decision', label: '审批裁决' },
  { kind: 'action/outcome', label: '动作结果' },
];

function kindLabel(kind: string): string {
  return AUDIT_KINDS.find((item) => item.kind === kind)?.label ?? kind;
}

function kindTone(kind: string): string {
  if (kind === 'llm/request') return 'info';
  if (kind === 'sandbox/decision' || kind === 'guard/decision' || kind.startsWith('approval/')) return 'warn';
  return 'neutral';
}

interface EventTableProps {
  events: RsiAuditEvent[];
  expanded: ReadonlySet<string>;
  onToggle: (key: string) => void;
  keyPrefix: string;
}

function EventTable({ events, expanded, onToggle, keyPrefix }: EventTableProps): JSX.Element {
  return (
    <div className="table-wrap audit-wrap">
      <table className="data audit-table">
        <thead>
          <tr>
            <th>seq</th>
            <th>时间</th>
            <th>类型</th>
            <th>动作</th>
            <th>状态</th>
            <th>摘要</th>
            <th>
              <span className="sr-only">详情</span>
            </th>
          </tr>
        </thead>
        <tbody>
          {events.map((event) => {
            const key = `${keyPrefix}:${event.id || `seq-${event.seq}`}`;
            const open = expanded.has(key);
            const hasDetails = event.details !== undefined && Object.keys(event.details).length > 0;
            return (
              <Fragment key={key}>
                <tr className="audit-row">
                  <td className="mono col-seq">{event.seq}</td>
                  <td className="mono col-time">{formatLocalTime(event.at)}</td>
                  <td className="col-kind">
                    <span className="kind-cell" title={kindLabel(event.kind)}>
                      <span className={`feed-dot ${kindTone(event.kind)}`} aria-hidden="true" />
                      <code>{event.kind}</code>
                    </span>
                  </td>
                  <td className="mono col-action">{event.action}</td>
                  <td className="col-status">
                    <StatusPill status={event.status} />
                  </td>
                  <td className="summary-cell col-summary">{event.summary}</td>
                  <td className="cell-end col-toggle">
                    {hasDetails ? (
                      <button
                        type="button"
                        className="btn ghost sm icon-only"
                        aria-expanded={open}
                        aria-label={open ? '收起 details' : '展开 details'}
                        title={open ? '收起 details' : '展开 details'}
                        onClick={() => onToggle(key)}
                      >
                        <Icon name="chevron" size={15} className={open ? 'chevron open' : 'chevron'} />
                      </button>
                    ) : null}
                  </td>
                </tr>
                {open && event.details && (
                  <tr className="detail-row">
                    <td colSpan={7}>
                      <div className="detail-inner">
                        <div className="detail-head">
                          <code>{event.id}</code>
                          <CopyButton value={JSON.stringify(event.details, null, 2)} label="复制 JSON" />
                        </div>
                        <JsonBlock value={event.details} />
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export default function RsiAudit({ rsi }: { rsi: RsiConsoleState }): JSX.Element {
  const {
    cloud,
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
  } = rsi;

  const [tab, setTab] = useState<'local' | 'cloud'>('local');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());

  const toggle = (key: string): void => {
    setExpanded((previous) => {
      const next = new Set(previous);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const cloudFiltered =
    cloudEvents === null ? null : cloudEvents.filter((event) => !kindFilter || event.kind === kindFilter);

  return (
    <div className="view">
      <section className="card" aria-labelledby="audit-title">
        <div className="card-head">
          <div className="card-title-row">
            <h2 className="card-title" id="audit-title">
              <Icon name="list" size={16} />
              事件流
            </h2>
            <div className="segmented" role="group" aria-label="事件来源">
              <button
                type="button"
                className={tab === 'local' ? 'active' : ''}
                aria-pressed={tab === 'local'}
                onClick={() => setTab('local')}
              >
                本地事件
                <span className="count">{events.length}</span>
              </button>
              <button
                type="button"
                className={tab === 'cloud' ? 'active' : ''}
                aria-pressed={tab === 'cloud'}
                onClick={() => setTab('cloud')}
              >
                云端事件
                <span className="count">{cloudEvents === null ? '—' : cloudEvents.length}</span>
              </button>
            </div>
          </div>

          <div className="toolbar">
            <label className="field">
              类型
              <select className="select" value={kindFilter} onChange={(event) => setKindFilter(event.target.value)}>
                <option value="">全部</option>
                {AUDIT_KINDS.map((item) => (
                  <option key={item.kind} value={item.kind}>
                    {item.label} · {item.kind}
                  </option>
                ))}
              </select>
            </label>
            {tab === 'local' ? (
              <button type="button" className="btn sm" disabled={auditLoading} onClick={() => void refreshAudit(kindFilter)}>
                <Icon name="refresh" size={14} className={auditLoading ? 'spin' : undefined} />
                {auditLoading ? '刷新中…' : '刷新'}
              </button>
            ) : (
              <button
                type="button"
                className="btn sm"
                disabled={!cloud.enabled || cloudLoading}
                title={cloud.enabled ? '从云数据库 rsi_audit_events 读取最近审计事件' : cloud.reason}
                onClick={() => void refreshCloudAudit()}
              >
                <Icon name="cloud" size={14} />
                {cloudLoading ? '加载云端中…' : cloudEvents === null ? '加载云端' : '刷新云端'}
              </button>
            )}
          </div>
        </div>

        <div className="card-body stack">
          {tab === 'local' ? (
            <>
              {mirroring && (
                <Note tone="info" icon="cloud">
                  正在将审计事件镜像到云端…
                </Note>
              )}
              {mirrorNote && !mirroring && (
                <Note tone={mirrorFailed ? 'bad' : 'ok'} icon={mirrorFailed ? 'alert' : 'cloud'}>
                  {mirrorNote}
                </Note>
              )}
              {auditError && (
                <Note tone="bad" icon="alert">
                  审计事件加载失败：{auditError}
                </Note>
              )}
              {events.length === 0 && !auditError && (
                <EmptyState
                  icon={auditLoading ? 'activity' : 'list'}
                  title={auditLoading ? '加载中…' : '暂无审计事件'}
                  hint={auditLoading ? undefined : '到「演练」页运行一次场景，事件会自动出现在这里。'}
                />
              )}
              {events.length > 0 && <EventTable events={events} expanded={expanded} onToggle={toggle} keyPrefix="local" />}
            </>
          ) : (
            <>
              {!cloud.enabled && (
                <Note tone="warn" icon="alert">
                  {cloud.reason}
                </Note>
              )}
              {cloudError && (
                <Note tone="bad" icon="alert">
                  云端审计加载失败：{cloudError}
                </Note>
              )}
              {cloudEvents === null && !cloudError && (
                <EmptyState
                  icon="cloud"
                  title="尚未加载云端事件"
                  hint="点击「加载云端」，从云数据库 rsi_audit_events 读取最近 100 条留痕。"
                  action={
                    <button
                      type="button"
                      className="btn primary sm"
                      disabled={!cloud.enabled || cloudLoading}
                      onClick={() => void refreshCloudAudit()}
                    >
                      <Icon name="cloud" size={14} />
                      {cloudLoading ? '加载中…' : '加载云端'}
                    </button>
                  }
                />
              )}
              {cloudFiltered !== null && cloudFiltered.length === 0 && (
                <EmptyState
                  icon="cloud"
                  title="云端暂无匹配事件"
                  hint={kindFilter ? '换一个类型筛选试试。' : '先在本地演练一次，事件会自动镜像到云端。'}
                />
              )}
              {cloudFiltered !== null && cloudFiltered.length > 0 && (
                <EventTable events={cloudFiltered} expanded={expanded} onToggle={toggle} keyPrefix="cloud" />
              )}
            </>
          )}
        </div>

        {tab === 'cloud' && (
          <div className="card-foot">
            <span className={`dot ${cloud.enabled ? 'ok' : 'warn'}`} aria-hidden="true" />
            <span>数据来源：云数据库 rsi_audit_events（只读，追加经 rsi_append_audit_event 幂等写入）</span>
          </div>
        )}
      </section>
    </div>
  );
}
