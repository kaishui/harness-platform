import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  api,
  ApiError,
  type ExecutorInfo,
  type NodeRunResult,
  type PipelineRun,
  type WorkflowRun,
} from '../api';
import { SAMPLE_ARTICLE, SAMPLE_FIN_REPORT, SAMPLE_PARALLEL, SAMPLE_WORKFLOW } from '../samples';
import { Chip, EmptyState, Note, StatusPill } from '../components';
import { Icon } from '../icons';

const STATUS_LABEL: Record<string, string> = {
  succeeded: '成功',
  failed: '失败',
  skipped: '跳过',
  partial: '部分成功',
  running: '运行中',
  cancelled: '已取消',
};

const SAMPLES: Array<{ key: string; label: string; sample: unknown }> = [
  { key: 'basic', label: '基础工作流', sample: SAMPLE_WORKFLOW },
  { key: 'parallel', label: '并行汇总', sample: SAMPLE_PARALLEL },
  { key: 'article', label: '写技术入门文章', sample: SAMPLE_ARTICLE },
  { key: 'finance', label: '金融固定报表', sample: SAMPLE_FIN_REPORT },
];

const PIPELINE_ID = 'monthly-fin-report';

function formatTime(iso?: string): string {
  if (!iso) return '-';
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
}

function truncate(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

function errorText(error: unknown): string {
  if (error instanceof ApiError) return `${error.code} (${error.status}): ${error.message}`;
  return error instanceof Error ? error.message : String(error);
}

type BusyKind = 'workflow' | 'pipeline' | null;

export default function Workflows(): JSX.Element {
  const [executors, setExecutors] = useState<ExecutorInfo[]>([]);
  const [executorError, setExecutorError] = useState<string | null>(null);
  const [source, setSource] = useState<string>(() => JSON.stringify(SAMPLE_WORKFLOW, null, 2));
  const [run, setRun] = useState<WorkflowRun | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [busy, setBusy] = useState<BusyKind>(null);
  const [pipelineRun, setPipelineRun] = useState<PipelineRun | null>(null);
  const [pipelineError, setPipelineError] = useState<string | null>(null);

  const refreshExecutors = useCallback(async (): Promise<void> => {
    try {
      const { executors: list } = await api.listExecutors();
      setExecutors(list);
      setExecutorError(null);
    } catch (error) {
      setExecutorError(errorText(error));
    }
  }, []);

  useEffect(() => {
    void refreshExecutors();
  }, [refreshExecutors]);

  const runWorkflow = async (): Promise<void> => {
    setBusy('workflow');
    setRunError(null);
    try {
      let payload: unknown;
      try {
        payload = JSON.parse(source);
      } catch {
        throw new Error('请求体不是合法 JSON，请检查编辑器内容');
      }
      const started = await api.runWorkflow(payload);
      setRun(started);
      // Poll until the run reaches a terminal state (the POST returns the live snapshot).
      let current = started;
      for (let i = 0; i < 40 && current.status === 'running'; i++) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        current = await api.getWorkflow(started.id);
        setRun(current);
      }
      await refreshExecutors();
    } catch (error) {
      setRunError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const runFixedReport = async (): Promise<void> => {
    setBusy('pipeline');
    setPipelineError(null);
    try {
      const started = await api.runPipeline(PIPELINE_ID);
      setPipelineRun(started);
      await refreshExecutors();
    } catch (error) {
      setPipelineError(errorText(error));
    } finally {
      setBusy(null);
    }
  };

  const nodes = useMemo<NodeRunResult[]>(() => (run ? Object.values(run.nodes) : []), [run]);
  const hasResult = run !== null || pipelineRun !== null;

  return (
    <div className="view">
      <section className="card" aria-labelledby="executors-title">
        <div className="card-head">
          <h2 className="card-title" id="executors-title">
            <Icon name="cpu" size={16} />
            已注册 Executor
            <span className="card-sub">{executors.length} 个</span>
          </h2>
          <button type="button" className="btn sm" onClick={() => void refreshExecutors()}>
            <Icon name="refresh" size={14} />
            刷新
          </button>
        </div>
        <div className="card-body">
          {executorError && (
            <Note tone="bad" icon="alert">
              加载失败：{executorError}
            </Note>
          )}
          {executors.length === 0 && !executorError && (
            <EmptyState icon="cpu" title="暂无 Executor" hint="检查后端是否已启动。" />
          )}
          {executors.length > 0 && (
            <div className="exec-grid">
              {executors.map((executor) => (
                <div key={executor.type} className="exec-card">
                  <code className="exec-type">{executor.type}</code>
                  <div className="exec-meta">
                    <span>retryable={String(executor.failureContract.retryable)}</span>
                    <span>maxRetries={executor.failureContract.maxRetries}</span>
                    <span>timeout={executor.failureContract.timeoutMs}ms</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </section>

      <div className="workflow-grid">
        <section className="card" aria-labelledby="definition-title">
          <div className="card-head">
            <h2 className="card-title" id="definition-title">
              <Icon name="terminal" size={16} />
              Workflow 定义
              <span className="card-sub">JSON</span>
            </h2>
            <div className="toolbar">
              {SAMPLES.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  className="btn sm ghost"
                  onClick={() => setSource(JSON.stringify(item.sample, null, 2))}
                >
                  {item.label}
                </button>
              ))}
            </div>
          </div>
          <div className="card-body stack">
            <textarea
              className="editor"
              aria-label="workflow definition"
              value={source}
              onChange={(event) => setSource(event.target.value)}
              spellCheck={false}
              rows={16}
            />
            <div className="editor-actions">
              <button type="button" className="btn primary" disabled={busy !== null} onClick={() => void runWorkflow()}>
                {busy === 'workflow' ? (
                  <>
                    <span className="spinner" aria-hidden="true" />
                    运行中…
                  </>
                ) : (
                  <>
                    <Icon name="play" size={13} />
                    运行 Workflow
                  </>
                )}
              </button>
              <button type="button" className="btn" disabled={busy !== null} onClick={() => void runFixedReport()}>
                {busy === 'pipeline' ? (
                  <>
                    <span className="spinner" aria-hidden="true" />
                    运行中…
                  </>
                ) : (
                  <>
                    <Icon name="play" size={13} />
                    运行金融固定报表
                  </>
                )}
              </button>
            </div>
            {runError && (
              <Note tone="bad" icon="alert">
                {runError}
              </Note>
            )}
            {pipelineError && (
              <Note tone="bad" icon="alert">
                {pipelineError}
              </Note>
            )}
          </div>
        </section>

        <section className="card" aria-labelledby="results-title">
          <div className="card-head">
            <h2 className="card-title" id="results-title">
              <Icon name="activity" size={16} />
              运行结果
            </h2>
          </div>
          <div className="card-body stack">
            {!hasResult && (
              <EmptyState
                icon="play"
                title="尚未运行"
                hint="选择示例或编辑 Workflow 定义后，点击「运行 Workflow」。"
              />
            )}

            {run && (
              <div className="result-block">
                <div className="result-head-row">
                  <StatusPill status={run.status} label={STATUS_LABEL[run.status] ?? run.status} />
                  <Chip mono title="workflow run id">
                    {run.id}
                  </Chip>
                </div>
                {run.error && (
                  <Note tone="bad" icon="alert">
                    {run.error}
                  </Note>
                )}
                <div className="table-wrap">
                  <table className="data">
                    <thead>
                      <tr>
                        <th>节点</th>
                        <th>类型</th>
                        <th>状态</th>
                        <th>尝试</th>
                        <th>开始</th>
                        <th>结束</th>
                      </tr>
                    </thead>
                    <tbody>
                      {nodes.map((node) => (
                        <tr key={node.nodeId}>
                          <td className="mono">{node.nodeId}</td>
                          <td className="mono">{node.type}</td>
                          <td>
                            <StatusPill status={node.status} label={STATUS_LABEL[node.status] ?? node.status} />
                          </td>
                          <td>{node.attempts}</td>
                          <td className="mono">{formatTime(node.startedAt)}</td>
                          <td className="mono">{formatTime(node.finishedAt)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <div className="output-list">
                  {nodes.map((node, index) => (
                    <details key={node.nodeId} className="node-output" open={index === 0}>
                      <summary>
                        <Icon name="chevron" size={14} className="chevron" />
                        <code>{node.nodeId}</code>
                        <span className="node-output-hint">输出{node.error ? ` · ${node.error}` : ''}</span>
                      </summary>
                      <pre className="json">{truncate(node.output ?? node.error ?? '')}</pre>
                    </details>
                  ))}
                </div>
              </div>
            )}

            {pipelineRun && (
              <div className="result-block">
                <div className="result-head-row">
                  <StatusPill status={pipelineRun.status} label={pipelineRun.status} />
                  <Chip mono title="pipeline run id">
                    id {pipelineRun.id}
                  </Chip>
                  <Chip mono title="run id">
                    run {pipelineRun.runId}
                  </Chip>
                  <Chip mono title="batch id">
                    batch {pipelineRun.batchId}
                  </Chip>
                </div>
                <div className="table-wrap">
                  <table className="data">
                    <thead>
                      <tr>
                        <th>节点</th>
                        <th>状态</th>
                        <th>outputSha256</th>
                      </tr>
                    </thead>
                    <tbody>
                      {Object.values(pipelineRun.nodes).map((node) => (
                        <tr key={node.nodeId}>
                          <td className="mono">{node.nodeId}</td>
                          <td>
                            <StatusPill status={node.status} label={node.status} />
                          </td>
                          <td className="mono">{(node.outputSha256 ?? '').slice(0, 16)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                {pipelineRun.error && (
                  <Note tone="bad" icon="alert">
                    {pipelineRun.error}
                  </Note>
                )}
              </div>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
