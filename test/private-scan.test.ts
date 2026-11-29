import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const script = join(import.meta.dirname, '..', 'scripts', 'check-private.mjs');
const scan = (text: string) => {
  const result = spawnSync(process.execPath, [script, '--stdin'], { input: text, encoding: 'utf8' });
  return { ok: result.status === 0, report: result.stderr };
};

// Built at run time so this file does not itself contain what the scanner rejects.
const dot = (...parts: (string | number)[]) => parts.join('.');
const fingerprint = 'SHA256:' + 'abcDEF0123+/'.repeat(4).slice(0, 43);

describe('private data scan', () => {
  it('accepts ordinary text and documentation placeholders', () => {
    expect(scan('const port = 22;\nhost: 192.0.2.10\n').ok).toBe(true);
    expect(scan(`SHA256:${'A'.repeat(43)}`).ok).toBe(true);
    expect(scan(['C:', 'Users', 'name', 'file.txt'].join(String.fromCharCode(92))).ok).toBe(true);
    expect(scan(`someone@${dot('example', 'com')}`).ok).toBe(true);
  });

  it.each([
    ['private network address', dot(192, 168, 1, 20)],
    ['private network address', dot(10, 1, 2, 3)],
    ['SSH key fingerprint', fingerprint],
    ['private key', ['-----BEGIN OPENSSH', 'PRIVATE KEY-----'].join(' ')],
    ['access token', 'ghp' + '_' + 'a1B2'.repeat(9)],
    ['home directory path', ['C:', 'Users', 'realperson', 'notes.txt'].join(String.fromCharCode(92))],
    ['home directory path', ['', 'home', 'realperson', '.ssh'].join('/')],
    ['Windows machine name', ['LAPTOP', 'AB12CD3'].join('-')],
    ['email address', `real.person@${dot('mailhost', 'io')}`],
  ])('rejects a %s', (label, text) => {
    const result = scan(`harmless line\nvalue = ${text}\n`);
    expect(result.ok).toBe(false);
    expect(result.report).toContain(`input:2: ${label}`);
    expect(result.report).not.toContain(text);
  });

  it('lets a line through when it carries the allow marker', () => {
    expect(scan(`host: ${dot(192, 168, 1, 20)} # private-scan: allow`).ok).toBe(true);
  });
});
