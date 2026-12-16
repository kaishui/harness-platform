#!/usr/bin/env node
// Builds the TypeScript sources and runs the "write a technical getting-started
// article" workflow (UI 入门 step-by-step tutorial).
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const tsc = resolve(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
execFileSync(tsc, ['-p', resolve(root, 'tsconfig.json')], { stdio: 'inherit', cwd: root });
execFileSync(process.execPath, [resolve(root, 'dist', 'src', 'article', 'demo.js')], { stdio: 'inherit', cwd: root });
