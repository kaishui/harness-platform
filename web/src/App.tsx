import { useCallback, useEffect, useMemo, useState } from 'react';
import { api, ApiError, type ExecutorInfo, type NodeRunResult, type PipelineRun, type WorkflowRun } from './api';
import { SAMPLE_ARTICLE, SAMPLE_FIN_REPORT, SAMPLE_PARALLEL, SAMPLE_WORKFLOW } from './samples';
import RsiConsole from './RsiConsole';

const STATUS_LABEL: Record<string, string> = {
  succeeded: '成功',
  failed: '失败',
  skipped: '跳过',
  partial: '部分成功',
  running: '运行中',
};

function formatTime(iso?: string): string {
  if (!iso) return '-';
  return new Date(iso).toLocaleTimeString('zh-CN', { hour12: false });
}

function truncate(value: unknown): string {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return text.length > 600 ? `${text.slice(0, 600)}…` : text;
}

export default function App(): JSX.Element {
  const [executors, setExecutors] = useState<ExecutorInfo[]>([]);
  const [executorError, setExecutorError] = useState<string | null>(null);
  const [source, setSource] = useState<string>(() => JSON.stringify(SAMPLE_WORKFLOW, null, 2));
  const [run, setRun] = useState<WorkflowRun | null>(null);
  const [runError, setRunError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [pipelineRun, setPipelineRun] = useState<PipelineRun | null>(null);
  const [pipelineError, setPipelineError] = useState<string | null>(null);

  const refreshExecutors = useCallback(async () => {
    try {
      const { executors: list } = await api.listExecutors();
      setExecutors(list);
      setExecutorError(null);
    } catch (error) {
      setExecutorError(error instanceof Error ? error.message : String(error));
    }
  }, []);

  useEffect(() => {
    void refreshExecutors();
  }, [refreshExecutors]);

  const runWorkflow = async (): Promise<void> => {
    setBusy(true);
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
      if (error instanceof ApiError) setRunError(`${error.code} (${error.status}): ${error.message}`);
      else setRunError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  const nodes = useMemo<NodeRunResult[]>(() => (run ? Object.values(run.nodes) : []), [run]);

  const runFixedReport = async (): Promise<void> => {
    setBusy(true);
    setPipelineError(null);
    try {
      const started = await api.runPipeline('monthly-fin-report');
      setPipelineRun(started);
      await refreshExecutors();
    } catch (error) {
      if (error instanceof ApiError) setPipelineError(`${error.code} (${error.status}): ${error.message}`);
      else setPipelineError(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="app">
      <header>
        <h1>Harness <span>Everything is a Plugin</span></h1>
        <p className="subtitle">内核只管插件生命周期；Executor、Workflow 都是可插拔的。卸载插件即精确回滚。</p>
      </header>

      <main>
        <section className="panel">
          <div className="panel-head">
            <h2>已注册 Executor</h2>
            <button type="button" onClick={() => void refreshExecutors()}>刷新</button>
          </div>
          {executorError && <div className="error">加载失败：{executorError}</div>}
          {executors.length === 0 && !executorError && <div className="muted">暂无 Executor（检查后端是否启动）</div>}
          <ul className="executors">
            {executors.map((executor) => (
              <li key={executor.type}>
                <code>{executor.type}</code>
                <span className="tag">
                  retryable={String(executor.failureContract.retryable)} · maxRetries={executor.failureContract.maxRetries} · timeout=
                  {executor.failureContract.timeoutMs}ms
                </span>
              </li>
            ))}
          </ul>
        </section>

        <section className="panel">
          <div className="panel-head">
            <h2>运行 Workflow</h2>
            <div className="actions">
              <button type="button" onClick={() => setSource(JSON.stringify(SAMPLE_WORKFLOW, null, 2))}>SAMPLE_WORKFLOW</button>
              <button type="button" onClick={() => setSource(JSON.stringify(SAMPLE_PARALLEL, null, 2))}>SAMPLE_PARALLEL</button>
              <button type="button" onClick={() => setSource(JSON.stringify(SAMPLE_ARTICLE, null, 2))}>写技术入门文章</button>
              <button type="button" onClick={() => setSource(JSON.stringify(SAMPLE_FIN_REPORT, null, 2))}>金融固定报表</button>
            </div>
          </div>
          <textarea
            aria-label="workflow definition"
            value={source}
            onChange={(event) => setSource(event.target.value)}
            spellCheck={false}
            rows={18}
          />
          <div className="actions">
            <button type="button" className="primary" disabled={busy} onClick={() => void runWorkflow()}>
              {busy ? '运行中…' : 'POST /v1/workflows/run'}
            </button>
            <button type="button" className="primary" disabled={busy} onClick={() => void runFixedReport()}>
              {busy ? '运行中…' : 'POST /v1/pipelines/monthly-fin-report/run'}
            </button>
          </div>
          {runError && <div className="error">{runError}</div>}
          {pipelineError && <div className="error">{pipelineError}</div>}
          {pipelineRun && (
            <div className="pipeline-run">
              <div className="status">{pipelineRun.status} · {pipelineRun.id} · {pipelineRun.runId} · {pipelineRun.batchId}</div>
              <table>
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
                      <td><code>{node.nodeId}</code></td>
                      <td><span className={`status ${node.status}`}>{node.status}</span></td>
                      <td><code>{(node.outputSha256 ?? '').slice(0, 16)}</code></td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {pipelineRun.error && <div className="error">{pipelineRun.error}</div>}
            </div>
          )}
        </section>

        <section className="panel wide">
          <div className="panel-head">
            <h2>运行结果</h2>
            {run && <span className={`status ${run.status}`}>{STATUS_LABEL[run.status] ?? run.status} · {run.id}</span>}
          </div>
          {!run && <div className="muted">尚未运行</div>}
          {run && (
            <>
              {run.error && <div className="error">{run.error}</div>}
              <table>
                <thead>
                  <tr>
                    <th>节点</th>
                    <th>type</th>
                    <th>状态</th>
                    <th>尝试次数</th>
                    <th>开始</th>
                    <th>结束</th>
                  </tr>
                </thead>
                <tbody>
                  {nodes.map((node) => (
                    <tr key={node.nodeId}>
                      <td><code>{node.nodeId}</code></td>
                      <td><code>{node.type}</code></td>
                      <td><span className={`status ${node.status}`}>{STATUS_LABEL[node.status] ?? node.status}</span></td>
                      <td>{node.attempts}</td>
                      <td>{formatTime(node.startedAt)}</td>
                      <td>{formatTime(node.finishedAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {nodes.map((node) => (
                <details key={node.nodeId} open={node.nodeId === nodes[0]?.nodeId}>
                  <summary><code>{node.nodeId}</code> 输出{node.error ? ` · ${node.error}` : ''}</summary>
                  <pre>{truncate(node.output ?? node.error ?? '')}</pre>
                </details>
              ))}
            </>
          )}
        </section>

        <RsiConsole />
      </main>
    </div>
  );
}
