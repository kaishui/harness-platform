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
