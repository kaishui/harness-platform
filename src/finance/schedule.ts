import type { Context, Disposer, Plugin } from '../kernel/types.js';
import { PIPELINE_KERNEL_SERVICE, type PipelineKernelService } from '../pipeline/types.js';
import { PipelineError } from '../pipeline/kernel.js';

/**
 * Schedule plugin (node 6 of the design): fixed triggers for fixed reports.
 *
 * A schedule entry is configuration data — `{ id, pipelineId, cron, timezone }`
 * — not code. The plugin is the only place that knows about time; the pipeline
 * kernel only knows "run this pipeline now with trigger=cron". Firing is
 * decoupled from execution: everything the schedule does is call `run()`.
 */
export interface ScheduleEntry {
  readonly id: string;
  readonly pipelineId: string;
  /** 5-field cron: minute hour day-of-month month day-of-week. */
  readonly cron: string;
  /** IANA timezone; defaults to "Asia/Shanghai". Only whole-hour offsets are honoured. */
  readonly timezone?: string;
}

export interface Schedule {
  readonly entry: ScheduleEntry;
  /** Next fire time strictly after `after`. */
  nextFire(after: Date): Date;
}

export interface ScheduleService {
  schedule(entry: ScheduleEntry): () => void;
  list(): readonly ScheduleEntry[];
  /** Next fire time for a registered schedule, or undefined if none. */
  nextFire(id: string, after?: Date): Date | undefined;
  /**
   * Fire every schedule whose minute is due at `at` (defaults to now) and
   * return what was triggered. The timer calls this every 30s; tests call it
   * with an explicit instant.
   */
  tick(at?: Date): Promise<Array<{ scheduleId: string; pipelineId: string; runId?: string; error?: string }>>;
  onChange(listener: () => void): Disposer;
}

export const SCHEDULE_SERVICE = 'finSchedule';

// ---------------------------------------------------------------------------
// Minimal 5-field cron parser (no dependency).
// ---------------------------------------------------------------------------

export interface CronFields {
  readonly minute: ReadonlySet<number>;
  readonly hour: ReadonlySet<number>;
  readonly dayOfMonth: ReadonlySet<number>;
  readonly month: ReadonlySet<number>;
  readonly dayOfWeek: ReadonlySet<number>;
  /** True when the day-of-month field was `*` (cron semantics: either matches). */
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

const RANGES: ReadonlyArray<[string, number, number]> = [
  ['minute', 0, 59],
  ['hour', 0, 23],
  ['dayOfMonth', 1, 31],
  ['month', 1, 12],
  ['dayOfWeek', 0, 6],
];

function parseField(expr: string, name: string, min: number, max: number): Set<number> | null {
  const value = expr.trim();
  if (!value) throw new Error(`cron field "${name}" is empty`);
  if (value === '*') return null; // wildcard marker
  const out = new Set<number>();
  for (const part of value.split(',')) {
    const piece = part.trim();
    if (!piece) throw new Error(`cron field "${name}" has an empty item`);
    const stepMatch = /^(.+)\/(\d+)$/.exec(piece);
    const rangeText = stepMatch ? (stepMatch[1] as string) : piece;
    const step = stepMatch ? Number(stepMatch[2]) : 1;
    if (!Number.isInteger(step) || step <= 0) throw new Error(`cron step in "${name}" must be a positive integer`);
    let low: number;
    let high: number;
    if (rangeText === '*') {
      low = min;
      high = max;
    } else {
      const rangeMatch = /^(\d+)(?:-(\d+))?$/.exec(rangeText);
      if (!rangeMatch) throw new Error(`invalid cron value "${piece}" in "${name}"`);
      low = Number(rangeMatch[1]);
      high = rangeMatch[2] === undefined ? low : Number(rangeMatch[2]);
      if (low < min || high > max || low > high) {
        throw new Error(`cron value "${piece}" out of range [${min}, ${max}] in "${name}"`);
      }
    }
    for (let v = low; v <= high; v += step) out.add(v);
  }
  return out.size > 0 ? out : null;
}

/** Parse a 5-field cron expression; throws on malformed input. */
export function parseCron(expression: string): CronFields {
  const fields = expression.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`cron expression must have 5 fields, got ${fields.length}: "${expression}"`);
  }
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = fields as [string, string, string, string, string];
  const parse = (raw: string, index: number): Set<number> | null => {
    const [, min, max] = RANGES[index] as [string, number, number];
    return parseField(raw, (RANGES[index] as [string, number, number])[0], min, max);
  };
  const minute = parse(minuteRaw, 0) ?? all(0, 59);
  const hour = parse(hourRaw, 1) ?? all(0, 23);
  const domSet = parse(domRaw, 2);
  const month = parse(monthRaw, 3) ?? all(1, 12);
  const dowSet = parse(dowRaw, 4) ?? all(0, 6);
  return {
    minute,
    hour,
    dayOfMonth: domSet ?? all(1, 31),
    month,
    dayOfWeek: dowSet ?? all(0, 6),
    domWildcard: domSet === null,
    dowWildcard: dowSet === null,
  };
}

function all(min: number, max: number): Set<number> {
  const set = new Set<number>();
  for (let v = min; v <= max; v++) set.add(v);
  return set;
}

/** True when the day fields match (cron: both restricted => AND, else OR). */
function dayMatches(fields: CronFields, date: Date): boolean {
  // Standard cron: a wildcard day field is not a constraint. Only when both
  // day fields are restricted do they combine with AND; otherwise whichever
  // is restricted must match.
  if (fields.domWildcard && fields.dowWildcard) return true;
  if (fields.domWildcard) return fields.dayOfWeek.has(date.getUTCDay());
  if (fields.dowWildcard) return fields.dayOfMonth.has(date.getUTCDate());
  return fields.dayOfMonth.has(date.getUTCDate()) && fields.dayOfWeek.has(date.getUTCDay());
}

/** Parse a timezone like "Asia/Shanghai" into an offset in minutes east of UTC. */
export function parseTimezoneOffset(timezone = 'Asia/Shanghai'): number {
  const match = /^UTC([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(timezone);
  if (match) {
    const sign = match[1] === '-' ? -1 : 1;
    return sign * (Number(match[2]) * 60 + Number(match[3] ?? '0'));
  }
  if (timezone === 'Asia/Shanghai' || timezone === 'Asia/Chongqing' || timezone === 'Asia/Hong_Kong') return 8 * 60;
  if (timezone === 'UTC' || timezone === 'Etc/UTC') return 0;
  if (timezone === 'Asia/Tokyo') return 9 * 60;
  if (timezone === 'America/New_York') return -5 * 60;
  if (timezone === 'Europe/London') return 0;
  throw new Error(`unsupported timezone "${timezone}"; use UTC, UTC+8 or a known IANA zone`);
}

/** Next fire time strictly after `after`, in UTC; undefined if nothing within a year. */
export function nextCronFire(fields: CronFields, after: Date, offsetMinutes = 0): Date | undefined {
  // Work in "local wall clock" space by shifting the date, then convert back.
  const shifted = new Date(after.getTime() + offsetMinutes * 60_000);
  const cursor = new Date(shifted.getTime());
  cursor.setUTCSeconds(0, 0);
  cursor.setUTCMinutes(cursor.getUTCMinutes() + 1); // strictly after
  const limit = cursor.getTime() + 366 * 24 * 60 * 60_000;

  while (cursor.getTime() <= limit) {
    const month = cursor.getUTCMonth() + 1;
    if (!fields.month.has(month)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!dayMatches(fields, cursor)) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }
    if (!fields.hour.has(cursor.getUTCHours())) {
      cursor.setUTCHours(cursor.getUTCHours() + 1, 0, 0, 0);
      continue;
    }
    if (!fields.minute.has(cursor.getUTCMinutes())) {
      cursor.setUTCMinutes(cursor.getUTCMinutes() + 1, 0, 0);
      continue;
    }
    return new Date(cursor.getTime() - offsetMinutes * 60_000);
  }
  return undefined;
}

function validateEntry(entry: ScheduleEntry): void {
  if (!entry?.id) throw new Error('schedule entry requires an "id"');
  if (!entry.pipelineId) throw new Error(`schedule "${entry.id}" requires a "pipelineId"`);
  parseCron(entry.cron);
  parseTimezoneOffset(entry.timezone ?? 'Asia/Shanghai');
}

function isoNow(): string {
  return new Date().toISOString();
}

/**
 * Schedule registry. It never runs a timer by itself: `tick()` is the only
 * place time is observed, so tests drive time explicitly and production wires
 * a single interval to `tick()`.
 */
export class ScheduleRegistry implements ScheduleService {
  private readonly entries = new Map<string, Schedule>();
  private readonly listeners = new Set<() => void>();
  private readonly fired = new Set<string>();

  constructor(
    private readonly ctx: Context,
    private readonly now: () => Date = () => new Date(),
  ) {}

  schedule(entry: ScheduleEntry): Disposer {
    validateEntry(entry);
    if (this.entries.has(entry.id)) throw new Error(`schedule "${entry.id}" is already registered`);
    const fields = parseCron(entry.cron);
    const offset = parseTimezoneOffset(entry.timezone ?? 'Asia/Shanghai');
    const schedule: Schedule = {
      entry: { ...entry },
      nextFire: (after: Date) => nextCronFire(fields, after, offset) ?? after,
    };
    this.entries.set(entry.id, schedule);
    this.emit();
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      if (this.entries.get(entry.id) === schedule) {
        this.entries.delete(entry.id);
        this.emit();
      }
    };
  }

  list(): ScheduleEntry[] {
    return [...this.entries.values()].map((schedule) => ({ ...schedule.entry }));
  }

  nextFire(id: string, after?: Date): Date | undefined {
    const schedule = this.entries.get(id);
    if (!schedule) return undefined;
    const fields = parseCron(schedule.entry.cron);
    const offset = parseTimezoneOffset(schedule.entry.timezone ?? 'Asia/Shanghai');
    return nextCronFire(fields, after ?? this.now(), offset);
  }

  /** Fire every schedule whose next fire time is at or before `now`. */
  async tick(at: Date = this.now()): Promise<Array<{ scheduleId: string; pipelineId: string; runId?: string; error?: string }>> {
    const kernel = this.ctx.tryGet<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    const results: Array<{ scheduleId: string; pipelineId: string; runId?: string; error?: string }> = [];
    if (!kernel) return results;
    for (const schedule of this.entries.values()) {
      const due = this.dueBy(schedule, at);
      if (!due) continue;
      const key = `${schedule.entry.id}@${due.toISOString()}`;
      if (this.fired.has(key)) continue;
      this.fired.add(key);
      try {
        const run = await kernel.run(schedule.entry.pipelineId, { trigger: 'cron', schedule: schedule.entry.cron });
        results.push({ scheduleId: schedule.entry.id, pipelineId: schedule.entry.pipelineId, runId: run.id });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ scheduleId: schedule.entry.id, pipelineId: schedule.entry.pipelineId, error: message });
      }
    }
    return results;
  }

  onChange(listener: () => void): Disposer {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private dueBy(schedule: Schedule, at: Date): Date | undefined {
    const fields = parseCron(schedule.entry.cron);
    const offset = parseTimezoneOffset(schedule.entry.timezone ?? 'Asia/Shanghai');
    // Look back one minute at most: a schedule fires on the minute it is due.
    const windowStart = new Date(at.getTime() - 60_000);
    const next = nextCronFire(fields, windowStart, offset);
    return next && next.getTime() <= at.getTime() ? next : undefined;
  }

  private emit(): void {
    for (const listener of [...this.listeners]) listener();
  }
}

export interface FinanceSchedulePluginOptions {
  readonly entries?: readonly ScheduleEntry[];
  readonly now?: () => Date;
}

/** Plugin publishing the `finSchedule` service and (re)registering its entries. */
export function createFinanceSchedulePlugin(options: FinanceSchedulePluginOptions = {}): Plugin {
  return {
    name: 'finance-schedule',
    inject: [PIPELINE_KERNEL_SERVICE],
    apply(ctx: Context): void {
      const registry = new ScheduleRegistry(ctx, options.now);
      ctx.effect(() => {
        const dispose = ctx.provide(SCHEDULE_SERVICE, registry);
        const disposers: Disposer[] = [];
        for (const entry of options.entries ?? []) {
          try {
            disposers.push(ctx.effect(() => registry.schedule(entry)));
          } catch (error) {
            // A bad schedule must not silently disable the others.
            const message = error instanceof Error ? error.message : String(error);
            disposers.push(ctx.effect(() => () => void message));
          }
        }
        const timer = setInterval(() => {
          void registry.tick();
        }, 30_000);
        if (typeof timer.unref === 'function') timer.unref();
        return () => {
          clearInterval(timer);
          for (const disposeEntry of disposers.reverse()) disposeEntry();
          dispose();
        };
      });
    },
  };
}

/** A fixed daily report, e.g. weekdays at 08:00 Asia/Shanghai. */
export function dailyReportSchedule(pipelineId: string, cron = '0 8 * * 1-5'): ScheduleEntry {
  return { id: `daily-${pipelineId}`, pipelineId, cron, timezone: 'Asia/Shanghai' };
}

export { PipelineError };
