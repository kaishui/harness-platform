import { useCallback, useEffect, useMemo, useState } from 'react';
import { BrandMark, Icon, type IconName } from './icons';
import { useRsiConsole } from './use-rsi-console';
import RsiOverview from './views/RsiOverview';
import RsiDrills from './views/RsiDrills';
import RsiAudit from './views/RsiAudit';
import Workflows from './views/Workflows';

type ViewId = 'overview' | 'drills' | 'audit' | 'workflows';

interface ViewMeta {
  id: ViewId;
  label: string;
  icon: IconName;
  title: string;
  desc: string;
}

const VIEWS: ViewMeta[] = [
  {
    id: 'overview',
    label: '概览',
    icon: 'overview',
    title: '系统姿态总览',
    desc: '一眼看清当前策略边界、门禁状态与最近的安全动作。',
  },
  {
    id: 'drills',
    label: '演练',
    icon: 'target',
    title: '安全演练',
    desc: '模拟越界写入、未审批命令等动作，验证沙箱、守卫与审批的拦截效果。',
  },
  {
    id: 'audit',
    label: '审计事件',
    icon: 'list',
    title: '审计事件',
    desc: '每一次沙箱裁决、守卫裁决与动作结果都留痕，可与云端历史对照。',
  },
  {
    id: 'workflows',
    label: '工作流',
    icon: 'terminal',
    title: '工作流运行台',
    desc: '内核只管插件生命周期；Executor 与 Workflow 均可插拔，卸载即精确回滚。',
  },
];

/** 从 location.hash 读取视图（#/overview、#/drills…），非法值回落到概览。 */
function readView(): ViewId {
  const raw = window.location.hash.replace(/^#\/?/, '').split('?')[0];
  return VIEWS.some((view) => view.id === raw) ? (raw as ViewId) : 'overview';
}

export default function App(): JSX.Element {
  const [view, setView] = useState<ViewId>(readView);
  const rsi = useRsiConsole();

  useEffect(() => {
    const onHashChange = (): void => setView(readView());
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  const meta = useMemo(() => VIEWS.find((item) => item.id === view) ?? VIEWS[0], [view]);

  useEffect(() => {
    document.title = `${meta.label} · RSI 审计台`;
    window.scrollTo({ top: 0 });
  }, [meta]);

  const navigate = useCallback((id: ViewId): void => {
    if (window.location.hash !== `#/${id}`) window.location.hash = `#/${id}`;
    setView(id);
  }, []);

  const approvers = rsi.policy?.approvers ?? null;

  return (
    <div className="shell">
      <aside className="sidebar">
        <a className="brand" href="#/overview" onClick={() => setView('overview')} aria-label="RSI 审计台 · 概览">
          <BrandMark size={36} />
          <span className="brand-text">
            <span className="brand-name">RSI 审计台</span>
            <span className="brand-sub">Runtime Safety Inspector</span>
          </span>
        </a>

        <nav className="nav" aria-label="主导航">
          {VIEWS.map((item) => {
            const active = view === item.id;
            return (
              <a
                key={item.id}
                href={`#/${item.id}`}
                className={`nav-item${active ? ' active' : ''}`}
                aria-current={active ? 'page' : undefined}
                onClick={() => setView(item.id)}
              >
                <Icon name={item.icon} size={17} />
                <span>{item.label}</span>
                {item.id === 'audit' && rsi.events.length > 0 && <span className="nav-badge">{rsi.events.length}</span>}
              </a>
            );
          })}
        </nav>

        <div className="sidebar-foot">
          <div className="foot-title">运行姿态</div>
          <div className="foot-row">
            <span
              className={`dot ${approvers === null ? 'warn' : approvers === 0 ? 'bad' : 'ok'}`}
              aria-hidden="true"
            />
            <span>审批门禁</span>
            <strong>{approvers === null ? '加载中' : approvers === 0 ? '无回答方' : `${approvers} 个回答方`}</strong>
          </div>
          <div className="foot-row">
            <span className={`dot ${rsi.cloud.enabled ? 'ok' : 'warn'}`} aria-hidden="true" />
            <span>云数据库</span>
            <strong>{rsi.cloud.enabled ? '已启用' : '未启用'}</strong>
          </div>
          <div className="foot-row">
            <span className={`dot ${rsi.policy ? 'ok' : 'warn'}`} aria-hidden="true" />
            <span>冻结边界</span>
            <strong>{rsi.policy ? `${rsi.policy.frozenPaths.length} 条` : '加载中'}</strong>
          </div>
        </div>
      </aside>

      <div className="main-col">
        <header className="topbar">
          <div className="topbar-title">
            <div className="eyebrow">
              <Icon name={meta.icon} size={13} />
              RSI 审计台
              <span className="sep" aria-hidden="true">
                /
              </span>
              {meta.label}
            </div>
            <h1>{meta.title}</h1>
            <p className="topbar-desc">{meta.desc}</p>
          </div>
          <div className="topbar-status">
            {approvers !== null ? (
              <span
                className={`pill ${approvers === 0 ? 'bad' : 'ok'}`}
                title="审批回答方数量：无回答方时高风险动作 fail-closed"
              >
                <i className="pill-dot" aria-hidden="true" />
                审批回答方 {approvers}
              </span>
            ) : (
              <span className="pill">
                <i className="pill-dot" aria-hidden="true" />
                策略加载中
              </span>
            )}
            <span className={`pill ${rsi.cloud.enabled ? 'ok' : 'warn'}`} title={rsi.cloud.reason}>
              <i className="pill-dot" aria-hidden="true" />
              云数据库 {rsi.cloud.enabled ? '已启用' : '未启用'}
            </span>
          </div>
        </header>

        <main className="content">
          {view === 'overview' && <RsiOverview rsi={rsi} onOpenAudit={() => navigate('audit')} />}
          {view === 'drills' && <RsiDrills rsi={rsi} />}
          {view === 'audit' && <RsiAudit rsi={rsi} />}
          {view === 'workflows' && <Workflows />}
        </main>
      </div>
    </div>
  );
}
