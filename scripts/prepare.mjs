#!/usr/bin/env node
// Runs after `npm install` in a checkout, and when npm installs this package
// straight from Git. It must work in every shell npm uses (cmd.exe included)
// and must not fail an install for a reason the user cannot act on.
//
//   1. In a Git checkout of this repository, point Git at the hooks in
//      `.githooks/`. Skipped without Git, outside a repository (a downloaded
//      ZIP), and when this folder merely sits inside someone else's repository.
//   2. Compile `src/` to `dist/` when the compiler is installed, so an install
//      from Git gets a runnable server. Skipped when dev dependencies were
//      left out.
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const note = (message) => process.stderr.write(`mcp-ssh prepare: ${message}\n`);

const git = (...args) => spawnSync('git', args, { cwd: root, encoding: 'utf8' });

/** Whether two paths name the same folder. Windows paths differ in case and in short names. */
function samePath(a, b) {
  try {
    const [left, right] = [realpathSync.native(a), realpathSync.native(b)];
    return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
  } catch {
    return false;
  }
}

const top = git('rev-parse', '--show-toplevel');
if (top.status === 0 && samePath(top.stdout.trim(), root)) {
  if (git('config', 'core.hooksPath', '.githooks').status !== 0) {
    note('could not set core.hooksPath; run `git config core.hooksPath .githooks` before committing');
  }
}

const compiler = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
if (existsSync(compiler)) {
  const build = spawnSync(process.execPath, [compiler, '-p', 'tsconfig.build.json'], { cwd: root, stdio: 'inherit' });
  if (build.status !== 0) {
    note('the build failed');
    process.exit(1);
  }
}
