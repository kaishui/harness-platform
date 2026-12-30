#!/usr/bin/env node
// Development entry: compile backend to dist/, start it, and start the Vite dev server.
import { execFileSync, spawn } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const bin = (name) => resolve(root, 'node_modules', '.bin', process.platform === 'win32' ? `${name}.cmd` : name);

execFileSync(bin('tsc'), ['-p', resolve(root, 'tsconfig.json')], { stdio: 'inherit', cwd: root });
const children = [
  spawn(process.execPath, [resolve(root, 'dist', 'src', 'backend', 'server.js')], {
    stdio: 'inherit',
    cwd: root,
    env: { ...process.env, RSI_APPROVER: process.env.RSI_APPROVER ?? 'dev' },
  }),
  spawn(bin('vite'), ['--config', resolve(root, 'web', 'vite.config.ts')], { stdio: 'inherit', cwd: root }),
];
const stop = () => {
  for (const child of children) child.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
for (const child of children) child.on('exit', (code) => code === 0 ? undefined : process.exitCode ??= code);
