import { useMemo } from 'react';
import { Icon, type IconName } from '../icons';
import { Chip, EmptyState, Note, StatusPill, statusTone } from '../components';
import { formatLocalTime, truncatePath, type RsiConsoleState } from '../use-rsi-console';

const FROZEN_FOLD_THRESHOLD = 8;

type StatTone = 'ok' | 'bad' | 'warn' | 'neutral';

interface StatCardProps {
  icon: IconName;
  tone: StatTone;
  label: string;
  value: string;
  unit: string;
  foot: string;
}

function StatCard({ icon, tone, label, value, unit, foot }: StatCardProps): JSX.Element {
  return (
    <div className="stat">
      <div className="stat-top">
        <span className="stat-label">{label}</span>
        <span className={`stat-icon ${tone}`}>
          <Icon name={icon} size={16} />
        </span>
      </div>
      <div className="stat-value">
        {value}
        <small>{unit}</small>
      </div>
      <div className="stat-foot">{foot}</div>
    </div>
  );
}

function PathChips({ paths, max }: { paths: string[]; max: number }): JSX.Element {
  const chips = paths.map((path) => (
    <Chip key={path} mono title={path}>
      {truncatePath(path, max)}
    </Chip>
  ));
  if (paths.length === 0) return <span className="muted">无</span>;
  if (paths.length > FROZEN_FOLD_THRESHOLD) {
    return (
      <details className="fold">
        <summary>
          <Icon name="chevron" size={14} className="chevron" />
          共 {paths.length} 条 · 展开查看
        </summary>
        <div className="chips">{chips}</div>
      </details>
    );
  }
  return <div className="chips">{chips}</div>;
}

export default function RsiOverview({
  rsi,
  onOpenAudit,
}: {
  rsi: RsiConsoleState;
  onOpenAudit: () => void;
}): JSX.Element {
  const { policy, policyError, policyLoading, cloud, events, auditError, auditLoading } = rsi;
  const approvers = policy?.approvers ?? null;
  const recent = useMemo(() => [...events].slice(-5).reverse(), [events]);

  return (
    <div className="view">
      {policy && policy.approvers === 0 && (
        <div className="callout bad" role="status">
          <Icon name="alert" size={16} />
          <div>
            <strong>当前无审批回答方</strong>：高风险动作（shell、自改补丁等）会按 fail-closed 被拦截并记为
            <code> unavailable</code>，这是生产装配的预期姿态。
          </div>
        </div>
      )}

      <div className="stat-grid">
        <StatCard
          icon="user-check"
          tone={approvers === null ? 'neutral' : approvers === 0 ? 'bad' : 'ok'}
          label="审批回答方"
          value={approvers === null ? '—' : String(approvers)}
          unit="个"
          foot={approvers === null ? '策略加载中' : approvers === 0 ? '无回答方：高风险动作 fail-closed' : '高风险动作需经审批放行'}
        />
        <StatCard
          icon="lock"
          tone="neutral"
          label="冻结路径"
          value={policy ? String(policy.frozenPaths.length) : '—'}
          unit="条"
          foot="内核、锚集、契约与安全模块禁止写入"
        />
        <StatCard
          icon="shield"
          tone="neutral"
          label="守卫规则"
          value={policy ? String(policy.guardRules.length) : '—'}
          unit="条"
          foot="单调收紧：后加载规则只能更严"
        />
        <StatCard
          icon="activity"
          tone="neutral"
          label="审计事件"
          value={String(events.length)}
          unit="条"
          foot="本地会话最近 100 条留痕"
        />
      </div>

      <div className="grid-2">
        <section className="card" aria-labelledby="boundary-title">
          <div className="card-head">
            <h2 className="card-title" id="boundary-title">
              <Icon name="shield" size={16} />
              安全边界
              <span className="card-sub">sandboxPolicy</span>
            </h2>
            <button type="button" className="btn sm" disabled={policyLoading} onClick={() => void rsi.refreshPolicy()}>
              <Icon name="refresh" size={14} className={policyLoading ? 'spin' : undefined} />
              {policyLoading ? '刷新中…' : '刷新'}
            </button>
          </div>
          <div className="card-body">
            {policyError && (
              <Note tone="bad" icon="alert">
                策略加载失败：{policyError}
              </Note>
            )}
            {!policy && !policyError && <div className="muted">{policyLoading ? '加载策略中…' : '暂无策略数据'}</div>}
            {policy && (
              <dl className="kv">
                <dt>工作区根目录</dt>
                <dd>
                  <Chip mono title={policy.root}>
                    {truncatePath(policy.root, 56)}
                  </Chip>
                </dd>

                <dt>可写目录</dt>
                <dd>
                  <PathChips paths={policy.writableRoots} max={40} />
                </dd>

                <dt>冻结路径</dt>
                <dd>
                  <PathChips paths={policy.frozenPaths} max={40} />
                </dd>

                <dt>守卫规则</dt>
                <dd>
                  {policy.guardRules.length === 0 ? (
                    <span className="muted">无</span>
                  ) : (
                    <div className="chips">
                      {policy.guardRules.map((rule, index) => (
                        <Chip key={`${rule.name}-${index}`} mono title={rule.name}>
                          {rule.name}
                        </Chip>
                      ))}
                    </div>
                  )}
                </dd>

                <dt>允许命令</dt>
                <dd>
                  {policy.allowedCommands === null ? (
                    <span className="muted">未限制命令</span>
                  ) : policy.allowedCommands.length === 0 ? (
                    <span className="muted">未允许任何命令</span>
                  ) : (
                    <div className="chips">
                      {policy.allowedCommands.map((command) => (
                        <Chip key={command} mono>
                          {command}
                        </Chip>
                      ))}
                    </div>
                  )}
                </dd>
              </dl>
            )}
          </div>
        </section>

        <section className="card" aria-labelledby="recent-title">
          <div className="card-head">
            <h2 className="card-title" id="recent-title">
              <Icon name="activity" size={16} />
              最近审计事件
              <span className="card-sub">最近 5 条</span>
            </h2>
            <button type="button" className="btn sm ghost" onClick={onOpenAudit}>
              查看全部
              <Icon name="arrow-right" size={14} />
            </button>
          </div>
          <div className="card-body">
            {auditError && (
              <Note tone="bad" icon="alert">
                审计事件加载失败：{auditError}
              </Note>
            )}
            {recent.length === 0 && !auditError && (
              <EmptyState
                icon="activity"
                title={auditLoading ? '加载中…' : '暂无审计事件'}
                hint="到「演练」页运行一次场景，事件会自动出现在这里。"
              />
            )}
            {recent.length > 0 && (
              <ul className="feed">
                {recent.map((event) => (
                  <li key={event.id || `seq-${event.seq}`} className="feed-item">
                    <span className={`feed-dot ${statusTone(event.status)}`} aria-hidden="true" />
                    <div className="feed-main">
                      <div className="feed-summary">{event.summary}</div>
                      <div className="feed-meta">
                        <code title={event.kind}>{event.kind}</code>
                        <span aria-hidden="true">·</span>
                        <code>{event.action}</code>
                      </div>
                    </div>
                    <div className="feed-side">
                      <StatusPill status={event.status} />
                      <time className="feed-time" dateTime={event.at}>
                        {formatLocalTime(event.at)}
                      </time>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
          <div className="card-foot">
            <span className={`dot ${cloud.enabled ? 'ok' : 'warn'}`} aria-hidden="true" />
            <span>
              云数据库：{cloud.enabled ? '已启用' : '未启用'} · {cloud.reason}
            </span>
          </div>
        </section>
      </div>
    </div>
  );
}
