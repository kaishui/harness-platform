/** Sample workflow definitions the UI can load into the editor. */
export const SAMPLE_WORKFLOW = {
  nodes: [
    { id: 'fetch', type: 'http_request', inputs: { url: 'https://example.com', method: 'GET' } },
    {
      id: 'summarize',
      type: 'llm_call',
      depends_on: ['fetch'],
      inputs: { prompt: 'Summarize the fetched page', system: 'You are a concise assistant' },
    },
    {
      id: 'report',
      type: 'shell',
      depends_on: ['summarize'],
      inputs: { command: 'echo', args: ['workflow-complete'] },
    },
  ],
};

export const SAMPLE_PARALLEL = {
  nodes: [
    { id: 'pageA', type: 'http_request', inputs: { url: 'https://example.com', method: 'GET' } },
    { id: 'pageB', type: 'http_request', inputs: { url: 'https://example.org', method: 'GET' } },
    {
      id: 'summary',
      type: 'llm_call',
      depends_on: ['pageA', 'pageB'],
      inputs: { prompt: 'Combine both pages' },
    },
  ],
};

/**
 * "写技术入门文章" workflow — a UI getting-started step-by-step tutorial.
 * Mirrors `buildArticleWorkflow(UI_TUTORIAL_SPEC)` on the backend, kept as
 * plain JSON so the UI editor can load and run it as-is.
 */
export const SAMPLE_ARTICLE = {
  id: 'article-workflow',
  nodes: [
    {
      id: 'outline',
      type: 'llm_call',
      inputs: {
        system: '你是资深技术写作编辑，输出面向新手的入门教程大纲。',
        prompt: '为「UI 入门」写一份面向「完全零基础的前端新手」的 step-by-step 入门教程大纲，按以下分节组织：环境准备、核心概念、第一个界面、样式与布局、交互与总结。',
      },
    },
    {
      id: 'section1',
      type: 'llm_call',
      depends_on: ['outline'],
      inputs: {
        system: '你是技术文档作者，把大纲的对应分节展开成 step-by-step 正文。',
        prompt: '撰写「UI 入门」教程中「环境准备」这一节的 step-by-step 正文，包含可操作的步骤与示例。',
      },
    },
    {
      id: 'section2',
      type: 'llm_call',
      depends_on: ['outline'],
      inputs: {
        system: '你是技术文档作者，把大纲的对应分节展开成 step-by-step 正文。',
        prompt: '撰写「UI 入门」教程中「核心概念」这一节的 step-by-step 正文，包含可操作的步骤与示例。',
      },
    },
    {
      id: 'section3',
      type: 'llm_call',
      depends_on: ['outline'],
      inputs: {
        system: '你是技术文档作者，把大纲的对应分节展开成 step-by-step 正文。',
        prompt: '撰写「UI 入门」教程中「第一个界面」这一节的 step-by-step 正文，包含可操作的步骤与示例。',
      },
    },
    {
      id: 'section4',
      type: 'llm_call',
      depends_on: ['outline'],
      inputs: {
        system: '你是技术文档作者，把大纲的对应分节展开成 step-by-step 正文。',
        prompt: '撰写「UI 入门」教程中「样式与布局」这一节的 step-by-step 正文，包含可操作的步骤与示例。',
      },
    },
    {
      id: 'section5',
      type: 'llm_call',
      depends_on: ['outline'],
      inputs: {
        system: '你是技术文档作者，把大纲的对应分节展开成 step-by-step 正文。',
        prompt: '撰写「UI 入门」教程中「交互与总结」这一节的 step-by-step 正文，包含可操作的步骤与示例。',
      },
    },
    {
      id: 'assemble',
      type: 'compose_article',
      depends_on: ['section1', 'section2', 'section3', 'section4', 'section5'],
      inputs: {
        title: 'UI 入门 step-by-step 入门教程',
        sections: [
          'nodes.section1.output',
          'nodes.section2.output',
          'nodes.section3.output',
          'nodes.section4.output',
          'nodes.section5.output',
        ],
      },
    },
    {
      id: 'save',
      type: 'write_file',
      depends_on: ['assemble'],
      inputs: { path: 'doc/article.md', content: 'nodes.assemble.output' },
    },
  ],
};


/**
 * 金融固定报表 pipeline 的节点定义（与后端 `buildFixedReportPipeline()`
 * 一致）。在编辑器里运行时与 `POST /v1/pipelines/monthly-fin-report/run`
 * 走完全相同的 6 个节点。
 */
export const SAMPLE_FIN_REPORT = {
  id: 'monthly-fin-report',
  nodes: [
    {
      id: 'ingest',
      type: 'fin_ingest',
      inputs: { source: 'fixture', params: { dataset: 'default' } },
    },
    {
      id: 'validate',
      type: 'fin_validate',
      depends_on: ['ingest'],
      inputs: { dataset: 'nodes.ingest.output' },
    },
    {
      id: 'calculate',
      type: 'fin_calculate',
      depends_on: ['validate'],
      inputs: { dataset: 'nodes.validate.output' },
    },
    {
      id: 'render',
      type: 'fin_render',
      depends_on: ['calculate'],
      inputs: { dataset: 'nodes.calculate.output', title: '月度固定报表' },
    },
    {
      id: 'workpaper',
      type: 'fin_workpaper',
      depends_on: ['calculate', 'render', 'ingest'],
      inputs: {
        ingest: 'nodes.ingest.output',
        validated: 'nodes.calculate.output',
        report: 'nodes.render.output',
      },
    },
    {
      id: 'result',
      type: 'fin_result',
      depends_on: ['workpaper', 'render', 'ingest', 'calculate'],
      inputs: {
        ingest: 'nodes.ingest.output',
        validated: 'nodes.calculate.output',
        report: 'nodes.render.output',
        workpaper: 'nodes.workpaper.output',
      },
    },
  ],
};
