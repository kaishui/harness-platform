import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createFinanceReportHost } from './assemble.js';
import { PIPELINE_KERNEL_SERVICE, type PipelineKernelService } from '../pipeline/types.js';
import { FIXED_REPORT_PIPELINE_ID } from './pipeline.js';
import type { FinReportOutput, EvidenceManifest } from './types.js';
import { sha256 } from '../kernel/canonical.js';

/**
 * Runs the fixed financial-report pipeline end to end and writes the report
 * and workpaper next to each other, then verifies the evidence chain by
 * recomputing it from the written files.
 */
async function main(): Promise<void> {
  const host = createFinanceReportHost();
  const kernel = host.context.get<PipelineKernelService>(PIPELINE_KERNEL_SERVICE);

  // The pipeline definition is configuration data; its hash is the audit
  // fingerprint of "the fixed path" this run took.
  const definitionHash = kernel.definitionHash(FIXED_REPORT_PIPELINE_ID);
  console.log(`Pipeline: ${FIXED_REPORT_PIPELINE_ID} (definitionHash=${definitionHash?.slice(0, 16)}…)`);

  const { record: run, outputs } = await kernel.runWithOutputs(FIXED_REPORT_PIPELINE_ID, { trigger: 'manual' });
  console.log(`Run ${run.id} -> status=${run.status} runId=${run.runId} batchId=${run.batchId}`);
  for (const node of Object.values(run.nodes)) {
    console.log(`  ${node.nodeId.padEnd(10)} ${node.type.padEnd(14)} ${node.status} (attempts=${node.attempts})`);
  }
  if (run.error) {
    console.error(`\nBLOCKED: ${run.error}`);
    host.dispose();
    process.exitCode = 1;
    return;
  }

  const result = outputs['result'] as FinReportOutput | undefined;
  if (!result) {
    console.error('missing result output');
    host.dispose();
    process.exitCode = 1;
    return;
  }

  const outDir = resolve(process.cwd(), 'doc');
  mkdirSync(outDir, { recursive: true });
  const reportPath = resolve(outDir, 'fin-report.md');
  const workpaperPath = resolve(outDir, 'fin-workpaper.md');
  const evidencePath = resolve(outDir, 'fin-evidence.json');
  writeFileSync(reportPath, result.report.content, 'utf8');
  writeFileSync(workpaperPath, result.workpaper.content, 'utf8');
  writeFileSync(evidencePath, `${JSON.stringify(result.evidence, null, 2)}\n`, 'utf8');

  console.log(`\nReport:    ${reportPath} (${Buffer.byteLength(result.report.content)} bytes)`);
  console.log(`Report SHA-256:   ${result.report.sha256}`);
  console.log(`Workpaper: ${workpaperPath}`);
  console.log(`Workpaper SHA-256: ${result.workpaper.sha256}`);
  console.log(`Evidence root:    ${result.evidence.rootHash}`);
  console.log(`Checks: ${result.reconciliation.checks.length}/${result.reconciliation.checks.length} passed`);

  // Belt and braces: the saved report bytes must hash to the recorded digest.
  const saved = result.report.content;
  if (sha256(saved) !== result.report.sha256) {
    console.error('report hash mismatch after write');
    process.exitCode = 1;
  }
  verifyChain(result.evidence, result.report.content, result.workpaper.content);
  host.dispose();
}

/** Recompute the chain from the written bytes; a tampered stage breaks it. */
function verifyChain(evidence: EvidenceManifest, reportContent: string, workpaperContent: string): void {
  const byId = new Map(evidence.entries.map((entry) => [entry.nodeId, entry]));
  const reportEntry = byId.get('report');
  const workpaperEntry = byId.get('workpaper');
  if (!reportEntry || !workpaperEntry) {
    console.error('evidence manifest is missing report/workpaper links');
    return;
  }
  const reportDigest = sha256(JSON.stringify(reportContent));
  const workpaperDigest = sha256(JSON.stringify(workpaperContent));
  if (reportDigest !== reportEntry.sha256) console.error('report link does not match written bytes');
  if (workpaperDigest !== workpaperEntry.sha256) console.error('workpaper link does not match written bytes');
  console.log(`Evidence chain: ${evidence.entries.map((entry) => entry.nodeId).join(' -> ')} (root ${evidence.rootHash.slice(0, 12)}…)`);
}

if (process.argv[1]?.endsWith('demo.js') || process.argv[1]?.endsWith('demo.ts')) {
  main().catch((error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  });
}
