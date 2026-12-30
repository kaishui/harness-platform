import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Icon, type IconName } from './icons';

/** 语义色调：与 styles.css 的 ok / bad / warn / info / neutral 一一对应。 */
export type Tone = 'ok' | 'bad' | 'warn' | 'info' | 'neutral';

const OK_STATUSES = new Set(['succeeded', 'allowed', 'executed', 'recorded', 'completed', 'ok']);
const BAD_STATUSES = new Set(['failed', 'blocked', 'denied', 'unavailable', 'error', 'cancelled']);
const WARN_STATUSES = new Set(['skipped', 'partial', 'pending']);
const INFO_STATUSES = new Set(['running']);

/** 把后端返回的 status / outcome 字符串映射成视觉色调。 */
export function statusTone(status: string): Tone {
  const key = status.toLowerCase();
  if (OK_STATUSES.has(key)) return 'ok';
  if (BAD_STATUSES.has(key)) return 'bad';
  if (WARN_STATUSES.has(key)) return 'warn';
  if (INFO_STATUSES.has(key)) return 'info';
  return 'neutral';
}

export interface StatusPillProps {
  status: string;
  label?: string;
  tone?: Tone;
}

/** 状态胶囊：圆点 + 文案，色调由 status 自动推断，也可显式覆盖。 */
export function StatusPill({ status, label, tone }: StatusPillProps): JSX.Element {
  const resolved = tone ?? statusTone(status);
  return (
    <span className={`pill ${resolved}`}>
      <i className="pill-dot" aria-hidden="true" />
      {label ?? status}
    </span>
  );
}

export interface ChipProps {
  children: ReactNode;
  title?: string;
  mono?: boolean;
  tone?: Tone;
}

/** 等宽信息胶囊：路径、规则名、事件 ID 等。 */
export function Chip({ children, title, mono = false, tone }: ChipProps): JSX.Element {
  const classes = ['chip'];
  if (mono) classes.push('mono');
  if (tone && tone !== 'neutral') classes.push(tone);
  return (
    <code className={classes.join(' ')} title={title}>
      {children}
    </code>
  );
}

/** 复制按钮：优先使用 Clipboard API，失败时给出可见提示而不是静默失败。 */
export function CopyButton({ value, label = '复制' }: { value: string; label?: string }): JSX.Element {
  const [state, setState] = useState<'idle' | 'done' | 'failed'>('idle');
  const timer = useRef<number | null>(null);

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const copy = async (): Promise<void> => {
    try {
      if (!navigator.clipboard) throw new Error('clipboard unavailable');
      await navigator.clipboard.writeText(value);
      setState('done');
    } catch {
      setState('failed');
    }
    if (timer.current !== null) window.clearTimeout(timer.current);
    timer.current = window.setTimeout(() => setState('idle'), 1600);
  };

  return (
    <button type="button" className="btn sm ghost" onClick={() => void copy()} title={label}>
      <Icon name={state === 'done' ? 'check' : 'copy'} size={14} />
      {state === 'done' ? '已复制' : state === 'failed' ? '复制失败' : label}
    </button>
  );
}

export interface EmptyStateProps {
  icon: IconName;
  title: string;
  hint?: string;
  action?: ReactNode;
}

export function EmptyState({ icon, title, hint, action }: EmptyStateProps): JSX.Element {
  return (
    <div className="empty">
      <span className="empty-icon">
        <Icon name={icon} size={20} />
      </span>
      <div className="empty-title">{title}</div>
      {hint && <div className="empty-hint">{hint}</div>}
      {action}
    </div>
  );
}

export interface NoteProps {
  tone?: Tone;
  icon?: IconName;
  children: ReactNode;
}

/** 行内提示条：错误用 role="alert" 保证读屏可感知。 */
export function Note({ tone = 'neutral', icon, children }: NoteProps): JSX.Element {
  return (
    <div className={`note ${tone}`} role={tone === 'bad' ? 'alert' : undefined}>
      {icon && <Icon name={icon} size={15} />}
      <span>{children}</span>
    </div>
  );
}

/** 只读 JSON 展示块（details、节点输出等）。 */
export function JsonBlock({ value }: { value: unknown }): JSX.Element {
  return <pre className="json">{JSON.stringify(value, null, 2)}</pre>;
}
