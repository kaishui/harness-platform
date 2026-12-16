import { createServer, type Server } from 'node:http';
import { createHost, type PluginHostImpl } from '../kernel/plugin-host.js';
import { createExecutorRegistryPlugin } from '../executor/registry.js';
import { createHttpExecutorPlugin } from '../executors/http.js';
import { createMockLlm, createMockLlmPlugin, createLlmExecutorPlugin } from '../executors/llm.js';
import { createShellExecutorPlugin } from '../executors/shell.js';
import { createComposeArticleExecutorPlugin } from '../executors/compose-article.js';
import { createWriteFileExecutorPlugin } from '../executors/write-file.js';
import { createWorkflowEnginePlugin } from '../workflow/engine.js';
import { BackendServer } from './app.js';

export interface BackendOptions {
  readonly port?: number;
  readonly hostname?: string;
}

/** Assemble a host with the default plugin set. */
export function createDefaultHost(): PluginHostImpl {
  const host = createHost();
  host.load([
    createExecutorRegistryPlugin(),
    createWorkflowEnginePlugin(),
    createHttpExecutorPlugin(),
    createMockLlmPlugin(createMockLlm()),
    createLlmExecutorPlugin(),
    createShellExecutorPlugin(),
    createComposeArticleExecutorPlugin(),
    createWriteFileExecutorPlugin(),
  ]);
  return host;
}

export function createBackend(host: PluginHostImpl = createDefaultHost()): {
  server: Server;
  backend: BackendServer;
  host: PluginHostImpl;
} {
  const backend = new BackendServer(host);
  const server = createServer((req, res) => {
    void backend.handle(req, res);
  });
  return { server, backend, host };
}

export async function listen(server: Server, port: number, hostname = '127.0.0.1'): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, hostname, () => resolve());
  });
  const address = server.address();
  return typeof address === 'object' && address ? address.port : port;
}

const isMain = process.argv[1]?.endsWith('server.js') || process.argv[1]?.endsWith('server.ts');
if (isMain) {
  const port = Number(process.env.PORT ?? 8080);
  const { server, host } = createBackend();
  listen(server, port, process.env.HOST ?? '127.0.0.1').then((actual) => {
    console.log(`Harness backend listening on http://127.0.0.1:${actual}`);
    console.log(`Executors: ${JSON.stringify(host.context.tryGet<{ list(): unknown }>('executorRegistry')?.list())}`);
  });
}
