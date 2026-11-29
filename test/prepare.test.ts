import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

const script = join(import.meta.dirname, '..', 'scripts', 'prepare.mjs');
const made: string[] = [];

/** A temporary folder, outside any repository, to stand in for a place the package was put. */
function folder(): string {
  const path = mkdtempSync(join(tmpdir(), 'mcp-ssh-prepare-'));
  made.push(path);
  return path;
}

/** Puts a copy of the script in `<root>/scripts`, as it sits in the package, and runs it. */
function prepare(root: string, env: NodeJS.ProcessEnv = process.env) {
  mkdirSync(join(root, 'scripts'), { recursive: true });
  copyFileSync(script, join(root, 'scripts', 'prepare.mjs'));
  return spawnSync(process.execPath, [join(root, 'scripts', 'prepare.mjs')], { encoding: 'utf8', env });
}

const git = (cwd: string, ...args: string[]) => spawnSync('git', args, { cwd, encoding: 'utf8' });
const hooksPath = (cwd: string) => git(cwd, 'config', '--local', 'core.hooksPath').stdout.trim();

afterEach(() => {
  for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('prepare script', () => {
  it('succeeds outside a Git repository, as in a downloaded ZIP', () => {
    expect(prepare(folder()).status).toBe(0);
  });

  it('succeeds when Git is not installed', () => {
    const result = prepare(folder(), { ...process.env, PATH: '', Path: '' });
    expect(result.status).toBe(0);
  });

  it('points a checkout at the hooks', () => {
    const root = folder();
    expect(git(root, 'init').status).toBe(0);
    expect(prepare(root).status).toBe(0);
    expect(hooksPath(root)).toBe('.githooks');
  });

  it("leaves a surrounding repository's hooks alone", () => {
    const outer = folder();
    expect(git(outer, 'init').status).toBe(0);
    expect(prepare(join(outer, 'vendor', 'mcp-ssh')).status).toBe(0);
    expect(hooksPath(outer)).toBe('');
  });
});
