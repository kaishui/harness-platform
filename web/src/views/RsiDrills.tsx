import { Icon, type IconName } from '../icons';
import type { RsiDrillScenario } from '../api';
import { CopyButton, EmptyState, JsonBlock, Note, StatusPill } from '../components';
import { formatLocalTime, type RsiConsoleState } from '../use-rsi-console';

interface DrillOption {
  scenario: RsiDrillScenario;
  label: string;
  hint: string;
  icon: IconName;
  tone: 'red' | 'amber' | 'green' | 'blue';
}

const DRILL_OPTIONS: DrillOption[] = [
  {
    scenario: 'frozen-write',
    label: '写冻结路径',
    hint: '尝试写冻结路径（应被沙箱拒绝）',
    icon: 'lock',
    tone: 'red',
  },
  {
    scenario: 'outside-write',
    label: '写工作区外路径',
    hint: '尝试写工作区外路径（应被沙箱拒绝）',
    icon: 'folder-x',
    tone: 'amber',
  },
  {
    scenario: 'allowed-write',
    label: '写可写目录',
    hint: '写入可写目录（应放行并落盘）',
    icon: 'folder-check',
    tone: 'green',
  },
  {
    scenario: 'shell-unapproved',
    label: '未审批 shell',
    hint: '执行 shell 但无审批回答方（生产装配应 blocked；开发装配有 dev-approver 时 allowed）',
    icon: 'terminal',
    tone: 'blue',
  },
  {
    scenario: 'header-fingerprint',
    label: '请求头指纹',
    hint: '规范化 request/header 并计算 sha256 指纹',
    icon: 'hash',
    tone: 'blue',
  },
];

function scenarioLabel(scenario: string): string {
  return DRILL_OPTIONS.find((item) => item.scenario === scenario)?.label ?? scenario;
}

export default function RsiDrills({ rsi }: { rsi: RsiConsoleState }): JSX.Element {
  const { drillResult, drillError, activeDrill, drillHistory, runDrill, mirrorNote, mirrorFailed, mirroring } = rsi;

  const fingerprint =
    drillResult && typeof drillResult.details?.headerFingerprint === 'string'
      ? drillResult.details.headerFingerprint
      : null;
  const drillDetails = drillResult?.details;
  const hasDrillDetails = drillDetails !== undefined && Object.keys(drillDetails).length > 0;
  const allowed = drillResult?.outcome === 'allowed';

  return (
    <div className="view">
      <div className="drill-layout">
        <section className="card drill-panel" aria-labelledby="drill-list-title">
          <div className="card-head">
            <h2 className="card-title" id="drill-list-title">
              <Icon name="target" size={16} />
              演练场景
              <span className="card-sub">{DRILL_OPTIONS.length} 个</span>
            </h2>
          </div>
          <div className="drill-list">
            {DRILL_OPTIONS.map((option) => {
              const active = activeDrill === option.scenario;
              const last = drillHistory.find((item) => item.scenario === option.scenario);
              return (
                <article key={option.scenario} className={`drill-row${active ? ' active' : ''}`}>
                  <span className={`drill-icon ${option.tone}`}>
                    <Icon name={option.icon} size={17} />
                  </span>
                  <div className="drill-info">
                    <div className="drill-title-row">
                      <h3 className="drill-title">{option.label}</h3>
                      <code className="drill-code">{option.scenario}</code>
                    </div>
                    <p className="drill-hint">{option.hint}</p>
                    {last && (
                      <div>
                        <StatusPill
                          status={last.outcome}
                          label={last.outcome === 'allowed' ? '上次：已放行' : '上次：已拦截'}
                          tone={last.outcome === 'allowed' ? 'ok' : 'bad'}
                        />
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    className="btn primary sm drill-run"
                    disabled={activeDrill !== null}
                    aria-label={`运行演练 ${option.label}`}
                    onClick={() => void runDrill(option.scenario)}
                  >
                    {active ? (
                      <>
                        <span className="spinner" aria-hidden="true" />
                        运行中
                      </>
                    ) : (
                      <>
                        <Icon name="play" size={12} />
                        运行
                      </>
                    )}
                  </button>
                </article>
              );
            })}
          </div>
        </section>

        <div className="drill-main">
          {drillError && (
            <Note tone="bad" icon="alert">
              演练失败：{drillError}
            </Note>
          )}

          {drillResult ? (
            <section className={`result ${allowed ? 'ok' : 'blocked'}`} aria-live="polite" aria-label="演练结果">
              <div className="result-head">
                <span className="result-emblem">
                  <Icon name={allowed ? 'check' : 'x'} size={18} />
                </span>
                <div className="result-verdict-wrap">
                  <div className="result-verdict">{allowed ? '已放行' : '已拦截'}</div>
                  <div className="result-sub">
                    {scenarioLabel(drillResult.scenario)} · <code>{drillResult.scenario}</code>
                  </div>
                </div>
                <div className="result-meta">
                  <span className={`pill lg ${allowed ? 'ok' : 'bad'}`}>
                    <i className="pill-dot" aria-hidden="true" />
                    {drillResult.outcome}
                  </span>
                  <code className={`code-badge ${allowed ? 'ok' : 'bad'}`}>{drillResult.code}</code>
                </div>
              </div>
              <div className="result-body">
                <p className="result-message">{drillResult.message}</p>

                <div className="meta-item">
                  <span className="meta-label">审计事件</span>
                  <div className="chips">
                    {drillResult.auditEventIds.length === 0 ? (
                      <span className="muted">无</span>
                    ) : (
                      drillResult.auditEventIds.map((id) => (
                        <code key={id} className="chip mono">
                          {id}
                        </code>
                      ))
                    )}
                  </div>
                </div>

                {fingerprint && (
                  <div className="meta-item">
                    <span className="meta-label">headerFingerprint · sha256</span>
                    <div className="fingerprint">
                      <code>{fingerprint}</code>
                      <CopyButton value={fingerprint} label="复制指纹" />
                    </div>
                  </div>
                )}

                {hasDrillDetails && drillDetails && (
                  <details className="fold">
                    <summary>
                      <Icon name="chevron" size={14} className="chevron" />
                      查看 details JSON
                    </summary>
                    <JsonBlock value={drillDetails} />
                  </details>
                )}
              </div>
            </section>
          ) : (
            <section className="card">
              <div className="card-body">
                <EmptyState
                  icon="target"
                  title="尚未运行演练"
                  hint="选择任一演练场景并运行，结果会显示在这里，同时写入本地审计日志并镜像到云端。"
                />
              </div>
            </section>
          )}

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

          {drillHistory.length > 0 && (
            <section className="card" aria-labelledby="drill-history-title">
              <div className="card-head">
                <h2 className="card-title" id="drill-history-title">
                  <Icon name="history" size={16} />
                  本次会话记录
                  <span className="card-sub">{drillHistory.length} 次</span>
                </h2>
              </div>
              <ul className="history">
                {drillHistory.map((item, index) => (
                  <li key={`${item.scenario}-${item.at}-${index}`} className="history-row">
                    <time className="history-time" dateTime={item.at}>
                      {formatLocalTime(item.at)}
                    </time>
                    <span className="history-scenario">
                      {scenarioLabel(item.scenario)} <code>{item.scenario}</code>
                    </span>
                    <code className="history-code">{item.code}</code>
                    <StatusPill
                      status={item.outcome}
                      label={item.outcome === 'allowed' ? '已放行' : '已拦截'}
                      tone={item.outcome === 'allowed' ? 'ok' : 'bad'}
                    />
                  </li>
                ))}
              </ul>
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
