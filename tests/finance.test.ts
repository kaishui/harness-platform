import { describe, expect, it } from 'vitest';
import { createFinanceReportHost } from '../src/finance/assemble.js';
import { createHost } from '../src/kernel/plugin-host.js';
import { createExecutorRegistryPlugin, EXECUTOR_REGISTRY_SERVICE } from '../src/executor/registry.js';
import type { ExecutorRegistryService } from '../src/executor/types.js';
import { createWorkflowEnginePlugin } from '../src/workflow/engine.js';
import { createPipelineKernelPlugin } from '../src/pipeline/kernel.js';
import { PIPELINE_KERNEL_SERVICE, type PipelineKernelService } from '../src/pipeline/types.js';
import {
  buildFixedReportPipeline,
  DEFAULT_RECONCILIATION_RULES,
  DEFAULT_VALIDATION_RULES,
  FIXED_REPORT_PIPELINE_ID,
} from '../src/finance/pipeline.js';
import { buildEvidenceChain } from '../src/finance/report-bundle.js';
import { parseCron, nextCronFire, parseTimezoneOffset, SCHEDULE_SERVICE, type ScheduleService } from '../src/finance/schedule.js';
import { FinanceHashChain } from '../src/finance/hash-chain.js';
import { evaluateReconciliations, renderReportText } from '../src/finance/logic.js';
import { parseDecimal, sumDecimals } from '../src/finance/decimal.js';
import { FIXTURE_DATASETS, SAMPLE_STATEMENTS } from '../src/finance/fixture.js';
import type { FinReportOutput, StatementRecord } from '../src/finance/types.js';
import { sha256 } from '../src/kernel/canonical.js';

const RUN_TIMEOUT = 20_000;

function host(): ReturnType<typeof createFinanceReportHost> {
  return createFinanceReportHost();
}

function engineOf(h: ReturnType<typeof createFinanceReportHost>) {
  return h.context.get<{ run(def: unknown): Promise<{ nodes: Record<string, { status: string; output?: unknown; error?: string }> }> }>('workflow');
}

/** A dataset with one value tampered so a specific check must fail. */
function tamper(lineItem: string, value: string): StatementRecord[] {
  return SAMPLE_STATEMENTS.map((record) =>
    record.statement === 'balance_sheet' && record.lineItem === lineItem ? { ...record, value } : { ...record },
  );
}

describe('decimal arithmetic', () => {
  it('sums decimal strings exactly without binary floating point', () => {
    expect(sumDecimals(['0.1', '0.2'])).toBe('0.3');
    expect(sumDecimals(['-100.5', '200.25'])).toBe('99.75');
    expect(parseDecimal('1.2345')).toBe(12345n);
    expect(() => parseDecimal('abc')).toThrow();
  });
});

describe('reconciliation rules', () => {
  it('declares fifteen checks covering all three statements', () => {
    expect(DEFAULT_RECONCILIATION_RULES).toHaveLength(15);
    const ids = DEFAULT_RECONCILIATION_RULES.map((rule) => rule.id);
    expect(new Set(ids).size).toBe(15);
    expect(ids.filter((id) => id.startsWith('bs-'))).toHaveLength(5);
    expect(ids.filter((id) => id.startsWith('is-'))).toHaveLength(5);
    expect(ids.filter((id) => id.startsWith('cf-'))).toHaveLength(5);
  });

  it('passes all fifteen checks on the healthy fixture', () => {
    const validated = {
      snapshot: { batchId: 'b', sourceId: 'fixture', capturedAt: '2025-01-31T00:00:00.000Z' },
      records: SAMPLE_STATEMENTS,
      validation: { ok: true, checked: SAMPLE_STATEMENTS.length, findings: [], rejected: 0 },
    };
    const rules = DEFAULT_RECONCILIATION_RULES.map((rule) => ({
      id: rule.id,
      title: rule.title,
      formula: rule.formula,
      tolerance: rule.tolerance,
    }));
    const { result, outcomes } = evaluateReconciliations(validated, rules, '2025-01');
    expect(result.ok).toBe(true);
    expect(result.checks).toHaveLength(15);
    for (const check of result.checks) {
      expect(check.passed, check.id).toBe(true);
      expect(check.difference, check.id).toBe('0');
      expect(check.expected, check.id).toBe(check.actual);
    }
    for (const outcome of outcomes) {
      expect(outcome.missingInputs, outcome.id).toEqual([]);
    }
  });

  it('reports expected / actual / difference for a broken relation', () => {
    const broken = tamper('total_assets', '4001');
    const validated = {
      snapshot: { batchId: 'b', sourceId: 'fixture', capturedAt: '2025-01-31T00:00:00.000Z' },
      records: broken,
      validation: { ok: true, checked: broken.length, findings: [], rejected: 0 },
    };
    const rules = DEFAULT_RECONCILIATION_RULES.filter((rule) => rule.id === 'bs-02').map((rule) => ({
      id: rule.id,
      title: rule.title,
      formula: rule.formula,
      tolerance: rule.tolerance,
    }));
    const { result } = evaluateReconciliations(validated, rules, '2025-01');
    expect(result.ok).toBe(false);
    expect(result.checks[0]).toMatchObject({
      id: 'bs-02',
      passed: false,
      expected: '4001',
      actual: '4000',
      difference: '1',
      tolerance: '0',
    });
  });
});

describe('hash chain', () => {
  it('is order-sensitive: changing one payload changes every later link', () => {
    const chain = new FinanceHashChain();
    chain.append('snapshot', 'raw', { a: 1 });
    chain.append('report', 'markdown', { text: 'hello' });
    const original = chain.entries();
    expect(chain.verify(original).ok).toBe(true);

    const tampered = original.map((link, index) =>
      index === 1 ? { ...link, payload: { text: 'tampered' } } : link,
    );
    expect(chain.verify(tampered)).toEqual({ ok: false, brokenAt: 2 });
  });

  it('anchors to the ingest payload digest and reproduces on re-run', () => {
    const ingest = { payloadSha256: sha256('payload'), records: SAMPLE_STATEMENTS } as never;
    const validated = { validation: { ok: true, findings: [] }, reconciliation: { ok: true, checks: [] } } as never;
    const report = { content: 'report bytes', sha256: sha256('report bytes') };
    const workpaper = { content: 'workpaper bytes', sha256: sha256('workpaper bytes') };
    const first = buildEvidenceChain({ ingest, validated, report, workpaper } as never, 'batch-1', 'run-1');
    const second = buildEvidenceChain({ ingest, validated, report, workpaper } as never, 'batch-1', 'run-1');
    expect(first.entries.map((entry) => entry.nodeId)).toEqual([
      'snapshot',
      'validation',
      'reconciliation',
      'report',
      'workpaper',
    ]);
    expect(first.rootHash).toBe(second.rootHash);
    expect(first.entries[0]?.previousSha256).toBeNull();
    // Each link's previousSha256 is the previous link's chainSha256.
    for (let i = 1; i < first.entries.length; i++) {
      expect(first.entries[i]?.previousSha256).toBe(first.entries[i - 1]?.chainSha256);
    }
  });
});

describe('fixed report pipeline', () => {
  it('runs the fixed node sequence end to end and records a run id and batch id', { timeout: RUN_TIMEOUT }, async () => {
    const h = host();
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    const definition = kernel.get(FIXED_REPORT_PIPELINE_ID);
    expect(definition?.nodes.map((node) => node.id)).toEqual([
      'ingest',
      'validate',
      'calculate',
      'render',
      'workpaper',
      'result',
    ]);

    const { record, outputs } = await kernel.runWithOutputs(FIXED_REPORT_PIPELINE_ID, { trigger: 'manual' });
    expect(record.status).toBe('succeeded');
    expect(record.runId).toMatch(/^fin-/);
    expect(record.batchId).toMatch(/^batch-/);
    expect(record.trigger).toEqual({ kind: 'manual', at: expect.any(String) });
    expect(record.definitionHash).toMatch(/^[0-9a-f]{64}$/);
    for (const node of Object.values(record.nodes)) {
      expect(node.status).toBe('succeeded');
      expect(node.outputSha256).toMatch(/^[0-9a-f]{64}$/);
    }

    const result = outputs['result'] as FinReportOutput;
    expect(result.report.content).toContain('# 月度固定报表');
    expect(result.report.content).toContain('## 资产负债表');
    expect(result.report.content).toContain('## 利润表');
    expect(result.report.content).toContain('## 现金流量表');
    expect(result.report.sha256).toBe(sha256(result.report.content));
    expect(result.workpaper.content).toContain('expected=4000 actual=4000 difference=0 tolerance=0 -> PASS');
    expect(result.evidence.entries.map((entry) => entry.nodeId)).toEqual([
      'snapshot',
      'validation',
      'reconciliation',
      'report',
      'workpaper',
    ]);
    expect(result.evidence.runId).toBe(record.runId);
    expect(result.evidence.batchId).toBe(record.batchId);
    expect(result.reconciliation.checks.every((check) => check.passed)).toBe(true);
    h.dispose();
  });

  it('is deterministic: two runs of the same snapshot produce identical report bytes', { timeout: RUN_TIMEOUT }, async () => {
    const h = host();
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    const first = await kernel.runWithOutputs(FIXED_REPORT_PIPELINE_ID);
    const second = await kernel.runWithOutputs(FIXED_REPORT_PIPELINE_ID);
    const firstResult = first.outputs['result'] as FinReportOutput;
    const secondResult = second.outputs['result'] as FinReportOutput;
    // Report bytes are the same even across separate runs (different run ids).
    expect(firstResult.report.content).toBe(secondResult.report.content);
    expect(firstResult.report.sha256).toBe(secondResult.report.sha256);
    // Different runs are still distinguishable by runId / batchId.
    expect(first.record.runId).not.toBe(second.record.runId);
    expect(first.record.batchId).not.toBe(second.record.batchId);
    expect(firstResult.reconciliation).toEqual(secondResult.reconciliation);
    h.dispose();
  });

  it('blocking validation: an error-severity finding stops the pipeline before compute', { timeout: RUN_TIMEOUT }, async () => {
    const h = host();
    // Register a faulty source: a record with a non-decimal amount.
    const sources = h.context.get<{ register(provider: { id: string; fetch(): readonly StatementRecord[] }): () => void }>('financeSource');
    const broken = SAMPLE_STATEMENTS.map((record, index) =>
      index === 0 ? { ...record, value: 'not-a-number' } : record,
    );
    sources.register({ id: 'broken', fetch: () => broken });
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    kernel.define(buildFixedReportPipeline({ pipelineId: 'broken-pipe', source: 'broken' }));
    const record = await kernel.run('broken-pipe');
    // The workflow engine reports `partial` when some nodes succeeded and the
    // chain was halted; the pipeline failed closed (nothing after validate ran).
    expect(record.status).toBe('partial');
    expect(record.nodes.ingest?.status).toBe('succeeded');
    expect(record.nodes.validate?.status).toBe('failed');
    expect(record.nodes.validate?.error).toContain('fin_validate blocked the run');
    expect(record.nodes.calculate?.status).toBe('skipped');
    expect(record.nodes.render?.status).toBe('skipped');
    // Fail closed: no report was produced.
    expect(record.nodes.result?.status).toBe('skipped');
    h.dispose();
  });

  it('blocking validation counts duplicate records as an error', { timeout: RUN_TIMEOUT }, async () => {
    const h = host();
    const sources = h.context.get<{ register(provider: { id: string; fetch(): readonly StatementRecord[] }): () => void }>('financeSource');
    const duplicated = [...SAMPLE_STATEMENTS, { ...SAMPLE_STATEMENTS[0]! }];
    sources.register({ id: 'duplicated', fetch: () => duplicated });
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    kernel.define(buildFixedReportPipeline({ pipelineId: 'duplicate-pipe', source: 'duplicated' }));
    const record = await kernel.run('duplicate-pipe');
    expect(record.status).toBe('partial');
    expect(record.nodes.validate?.error).toContain('duplicate_record');
    h.dispose();
  });

  it('blocking reconciliation: a numeric mismatch stops rendering and records the failed check', { timeout: RUN_TIMEOUT }, async () => {
    const h = host();
    const sources = h.context.get<{ register(provider: { id: string; fetch(): readonly StatementRecord[] }): () => void }>('financeSource');
    sources.register({ id: 'tampered', fetch: () => tamper('total_assets', '4001') });
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    kernel.define(buildFixedReportPipeline({ pipelineId: 'tampered-pipe', source: 'tampered' }));
    const record = await kernel.run('tampered-pipe');
    expect(record.status).toBe('partial');
    expect(record.nodes.validate?.status).toBe('succeeded');
    expect(record.nodes.calculate?.status).toBe('failed');
    expect(record.nodes.calculate?.error).toContain('bs-02');
    expect(record.nodes.calculate?.error).toContain('expected=4001');
    expect(record.nodes.calculate?.error).toContain('actual=4000');
    expect(record.nodes.render?.status).toBe('skipped');
    h.dispose();
  });

  it('warns without blocking when a field is empty', { timeout: RUN_TIMEOUT }, async () => {
    const h = host();
    const sources = h.context.get<{ register(provider: { id: string; fetch(): readonly StatementRecord[] }): () => void }>('financeSource');
    const warn = SAMPLE_STATEMENTS.map((record, index) =>
      index === 0 ? { ...record, currency: undefined } : record,
    );
    sources.register({ id: 'warn', fetch: () => warn });
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    kernel.define(buildFixedReportPipeline({ pipelineId: 'warn-pipe', source: 'warn', validationRules: DEFAULT_VALIDATION_RULES }));
    const { record, outputs } = await kernel.runWithOutputs('warn-pipe');
    expect(record.status).toBe('succeeded');
    const result = outputs['result'] as FinReportOutput;
    expect(result.report.content).toContain('CNY');
    h.dispose();
  });

  it('defines the same pipeline twice yields the same definitionHash (configuration is data)', () => {
    const a = buildFixedReportPipeline();
    const b = buildFixedReportPipeline({ dataset: 'default', title: '月度固定报表' });
    const h = host();
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    kernel.define(a);
    const first = kernel.definitionHash(FIXED_REPORT_PIPELINE_ID);
    kernel.define(b);
    expect(kernel.definitionHash(FIXED_REPORT_PIPELINE_ID)).toBe(first);
    // Changing a rule changes the hash: the audit fingerprint tracks the config.
    kernel.define(buildFixedReportPipeline({ title: '另一份报表' }));
    expect(kernel.definitionHash(FIXED_REPORT_PIPELINE_ID)).not.toBe(first);
    h.dispose();
  });

  it('keeps the execution path fixed: every run walks the same node order regardless of trigger', { timeout: RUN_TIMEOUT }, async () => {
    const h = host();
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    const manual = await kernel.run(FIXED_REPORT_PIPELINE_ID, { trigger: 'manual' });
    const cron = await kernel.run(FIXED_REPORT_PIPELINE_ID, { trigger: 'cron', schedule: '0 8 * * 1-5' });
    expect(Object.keys(manual.nodes)).toEqual(['ingest', 'validate', 'calculate', 'render', 'workpaper', 'result']);
    expect(Object.keys(cron.nodes)).toEqual(Object.keys(manual.nodes));
    expect(cron.trigger).toMatchObject({ kind: 'cron', schedule: '0 8 * * 1-5' });
    // The ledger keeps both runs, newest first.
    const runs = kernel.listRuns(FIXED_REPORT_PIPELINE_ID);
    expect(runs.length).toBeGreaterThanOrEqual(2);
    expect(runs[0]?.id).toBe(cron.id);
    h.dispose();
  });

  it('records output hashes on the ledger that match the node outputs (audit trail)', { timeout: RUN_TIMEOUT }, async () => {
    const h = host();
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    const { record, outputs } = await kernel.runWithOutputs(FIXED_REPORT_PIPELINE_ID);
    for (const [nodeId, output] of Object.entries(outputs)) {
      expect(record.nodes[nodeId]?.outputSha256).toBe(sha256(canonicalizeForTest(output)));
    }
    expect(kernel.getRun(record.id)).toEqual(record);
    h.dispose();
  });
});

function canonicalizeForTest(value: unknown): string {
  return JSON.stringify(
    (function visit(v: unknown): unknown {
      if (v === null || v === undefined) return v;
      if (Array.isArray(v)) return v.map(visit);
      if (typeof v === 'object') {
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(v as Record<string, unknown>).sort()) {
          const entry = (v as Record<string, unknown>)[key];
          if (entry !== undefined) out[key] = visit(entry);
        }
        return out;
      }
      return v;
    })(value),
  );
}

describe('schedule plugin (fixed triggers)', () => {
  it('parses a 5-field cron and finds the next weekday 08:00 Asia/Shanghai', () => {
    const fields = parseCron('0 8 * * 1-5');
    expect(fields.hour.has(8)).toBe(true);
    expect(fields.minute.has(0)).toBe(true);
    const offset = parseTimezoneOffset('Asia/Shanghai');
    expect(offset).toBe(480);
    // 2025-01-03 is a Friday. 08:00 Shanghai = 00:00 UTC.
    const friday = new Date('2025-01-03T00:05:00Z');
    const next = nextCronFire(fields, friday, offset);
    expect(next?.toISOString()).toBe('2025-01-06T00:00:00.000Z'); // Monday 08:00 Shanghai
  });

  it('rejects malformed cron expressions with a clear error', () => {
    expect(() => parseCron('0 8 * *')).toThrow(/5 fields/);
    expect(() => parseCron('61 8 * * *')).toThrow(/out of range/);
    expect(() => parseCron('0 8 * * 9')).toThrow(/out of range/);
  });

  it('fires a due schedule exactly once at the due minute, recording trigger=cron', { timeout: RUN_TIMEOUT }, async () => {
    const h = host();
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    const schedule = h.context.get<ScheduleService>(SCHEDULE_SERVICE);
    schedule.schedule({ id: 'daily', pipelineId: FIXED_REPORT_PIPELINE_ID, cron: '0 8 * * 1-5', timezone: 'Asia/Shanghai' });
    // Monday 2025-01-06 08:00 Asia/Shanghai == 00:00 UTC.
    const due = new Date('2025-01-06T00:00:20Z');
    const fired = await schedule.tick(due);
    expect(fired).toHaveLength(1);
    expect(fired[0]).toMatchObject({ scheduleId: 'daily', pipelineId: FIXED_REPORT_PIPELINE_ID });
    const runs = kernel.listRuns(FIXED_REPORT_PIPELINE_ID);
    expect(runs[0]?.trigger).toMatchObject({ kind: 'cron', schedule: '0 8 * * 1-5' });
    // A second tick within the same minute must not fire again.
    const again = await schedule.tick(due);
    expect(again).toHaveLength(0);
    h.dispose();
  });

  it('cleans up schedules when the schedule plugin is unloaded (effect rollback)', () => {
    const h = host();
    const schedule = h.context.get<ScheduleService>(SCHEDULE_SERVICE);
    schedule.schedule({ id: 'daily', pipelineId: FIXED_REPORT_PIPELINE_ID, cron: '0 8 * * 1-5' });
    expect(schedule.list()).toHaveLength(1);
    h.unload('finance-schedule');
    expect(h.context.tryGet(SCHEDULE_SERVICE)).toBeUndefined();
    h.dispose();
  });
});

describe('plugin lifecycle: replaceable nodes without touching the rest', { timeout: RUN_TIMEOUT }, () => {
  it('unloading one executor plugin removes only that type; reloading restores the pipeline', async () => {
    const h = host();
    const registry = h.context.get<ExecutorRegistryService>(EXECUTOR_REGISTRY_SERVICE);
    expect(registry.get('fin_render')).toBeDefined();

    h.unload('executor-fin-render');
    expect(registry.get('fin_render')).toBeUndefined();
    // Other finance executors remain registered.
    expect(registry.get('fin_ingest')).toBeDefined();
    expect(registry.get('fin_calculate')).toBeDefined();

    // The pipeline now fails at render (no executor for the type) and blocks downstream.
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    const broken = await kernel.run(FIXED_REPORT_PIPELINE_ID);
    expect(broken.status).toBe('partial');
    expect(broken.nodes.render?.status).toBe('failed');
    expect(broken.nodes.render?.error).toContain('no executor registered');
    expect(broken.nodes.workpaper?.status).toBe('skipped');

    // Reloading the plugin re-activates the executor and the same fixed path succeeds.
    const { createFinanceRenderExecutorPlugin } = await import('../src/finance/render.js');
    h.load(createFinanceRenderExecutorPlugin());
    const ok = await kernel.run(FIXED_REPORT_PIPELINE_ID);
    expect(ok.status).toBe('succeeded');
    h.dispose();
  });

  it('a dependency disappearing rolls back dependents and restores them on return', () => {
    const h = createHost();
    h.load([
      createExecutorRegistryPlugin(),
      createWorkflowEnginePlugin(),
      createPipelineKernelPlugin(),
      {
        name: 'finance-source-registry',
        inject: [],
        apply(ctx) {
          ctx.effect(() => ctx.provide('financeSource', { register: () => () => undefined, get: () => undefined, list: () => [] }));
        },
      },
    ]);
    // Only the pipeline kernel is active until its dependency exists.
    const kernel = () => h.states().find((state) => state.name === 'pipeline-kernel');
    expect(kernel()?.status).toBe('active');
    h.unload('workflow-engine');
    expect(kernel()?.status).toBe('pending');
    expect(kernel()?.missing).toContain('workflow');
    h.load(createWorkflowEnginePlugin());
    expect(kernel()?.status).toBe('active');
    h.dispose();
  });

  it('rejects a pipeline definition whose dependencies form a cycle', () => {
    const h = host();
    const kernel = h.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);
    expect(() =>
      kernel.define({
        id: 'cyclic',
        nodes: [
          { id: 'a', type: 'fin_ingest', depends_on: ['b'] },
          { id: 'b', type: 'fin_validate', depends_on: ['a'] },
        ],
      }),
    ).toThrow(/dependency cycle/);
    expect(() =>
      kernel.define({
        id: 'missing-dep',
        nodes: [{ id: 'a', type: 'fin_ingest', depends_on: ['ghost'] }],
      }),
    ).toThrow(/unknown node "ghost"/);
    h.dispose();
  });
});

describe('report rendering determinism', () => {
  it('renders identical bytes for the same validated dataset regardless of record order', () => {
    const base = {
      snapshot: { batchId: 'b1', sourceId: 'fixture', capturedAt: '2025-01-31T00:00:00.000Z' },
      records: SAMPLE_STATEMENTS,
      validation: { ok: true, checked: SAMPLE_STATEMENTS.length, findings: [], rejected: 0 },
      reconciliation: { ok: true, checks: [] },
    };
    const shuffled = { ...base, records: [...SAMPLE_STATEMENTS].reverse() };
    expect(renderReportText(base as never, '月度固定报表')).toBe(renderReportText(shuffled as never, '月度固定报表'));
  });
});

describe('fixture dataset', () => {
  it('ships the default dataset that the fixture source serves', () => {
    expect(FIXTURE_DATASETS.default).toBe(SAMPLE_STATEMENTS);
    expect(FIXTURE_DATASETS.default.length).toBeGreaterThan(20);
  });
});
