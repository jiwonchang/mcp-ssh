#!/usr/bin/env node
// Refuses commits that contain private or sensitive data. This repository is
// public, so anything committed is published.
//
//   node scripts/check-private.mjs --staged          what `git commit` is about to record (pre-commit hook)
//   node scripts/check-private.mjs --message <file>  a commit message (commit-msg hook)
//   node scripts/check-private.mjs --all             every tracked file (CI)
//   node scripts/check-private.mjs --stdin           text on standard input (tests)
//
// Built-in rules catch kinds of data (private addresses, key fingerprints,
// tokens, home directory paths). Values specific to one person's machines go
// in `.private-patterns` at the repository root, which is never committed:
// one entry per line, matched as case-insensitive literal text, or as a
// regular expression when written /like this/. Lines starting with # are
// comments.
//
// A line that must contain a match on purpose can end with the marker
// `private-scan: allow`. Use it only for values that are not real.
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const ALLOW = 'private-scan: allow';

const rules = [
  ['private network address', /\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b/],
  // One character repeated 43 times is a documentation placeholder.
  ['SSH key fingerprint', /\bSHA256:(?!([A-Za-z0-9+/])\1{42})[A-Za-z0-9+/]{43}/],
  ['private key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['public key material', /\b(?:ssh-ed25519|ssh-rsa|ecdsa-sha2-nistp\d+) AAAA[A-Za-z0-9+/]{40,}/],
  ['access token', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-ant-[A-Za-z0-9_-]{20,}|AKIA[A-Z0-9]{16})\b/],
  // Placeholder names used in documentation are fine; a real account name is not.
  ['home directory path', /(?:[A-Za-z]:[\\/]+Users[\\/]+|\/home\/|\/Users\/)(?!(?:name|user|username|you|me|runner|runneradmin|Public|Default)\b)[A-Za-z0-9._-]+/],
  ['Windows machine name', /\b(?:DESKTOP|LAPTOP)-[A-Z0-9]{7}\b/],
  ['email address', /\b[A-Za-z0-9._%+-]+@(?!(?:users\.noreply\.github\.com|anthropic\.com|example\.(?:com|org|net))\b)[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}\b/],
];

const forbiddenFiles = [
  ['host registry', /^hosts\.json$/],
  ['environment file', /^\.env(?:\..*)?$/],
  ['MCP client config', /^\.mcp\.json$/],
  ['private patterns file', /^\.private-patterns$/],
  ['key file', /^id_(?:rsa|dsa|ecdsa|ed25519)[^.]*$|\.(?:pem|ppk|key)$/],
  ['known hosts file', /^known_hosts$/],
];

function localRules() {
  const file = join(root, '.private-patterns');
  if (!existsSync(file)) return [];
  const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .map((line) => {
      const regex = /^\/(.+)\/$/.exec(line);
      return ['private value from .private-patterns', new RegExp(regex ? regex[1] : escape(line), 'i')];
    });
}

const allRules = [...rules, ...localRules()];
const findings = [];

function scanLine(where, line) {
  if (line.includes(ALLOW)) return;
  for (const [label, pattern] of allRules) {
    // The matched text is deliberately not printed: hook output can end up in logs.
    if (pattern.test(line)) findings.push(`${where}: ${label}`);
  }
}

function scanName(path) {
  for (const [label, pattern] of forbiddenFiles) {
    if (pattern.test(basename(path))) findings.push(`${path}: ${label} must not be committed`);
  }
  scanLine(`${path} (file name)`, path);
}

const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });

function scanStaged() {
  for (const path of git('diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z').split('\0').filter(Boolean)) {
    scanName(path);
  }
  let file = '';
  let lineNumber = 0;
  for (const line of git('diff', '--cached', '--no-color', '-U0', '--diff-filter=ACMR').split('\n')) {
    if (line.startsWith('+++ ')) file = line.slice(4).replace(/^b\//, '');
    else if (line.startsWith('@@')) lineNumber = Number(/\+(\d+)/.exec(line)?.[1] ?? 1) - 1;
    else if (line.startsWith('+')) scanLine(`${file}:${++lineNumber}`, line.slice(1));
  }
}

function scanAll() {
  for (const path of git('ls-files', '-z').split('\0').filter(Boolean)) {
    scanName(path);
    const content = readFileSync(join(root, path));
    if (content.includes(0)) continue; // binary
    content
      .toString('utf8')
      .split('\n')
      .forEach((line, index) => scanLine(`${path}:${index + 1}`, line));
  }
}

function scanText(where, text) {
  text.split('\n').forEach((line, index) => scanLine(`${where}:${index + 1}`, line));
}

const [mode, argument] = process.argv.slice(2);
if (mode === '--staged') scanStaged();
else if (mode === '--all') scanAll();
else if (mode === '--message') scanText('commit message', readFileSync(argument, 'utf8'));
else if (mode === '--stdin') scanText('input', readFileSync(0, 'utf8'));
else {
  console.error('usage: check-private.mjs --staged | --all | --message <file> | --stdin');
  process.exit(2);
}

if (findings.length > 0) {
  console.error('Private or sensitive data found. Nothing was committed.\n');
  for (const finding of [...new Set(findings)]) console.error(`  ${finding}`);
  console.error(`\nRemove it, or if the value is not real, end the line with "${ALLOW}".`);
  process.exit(1);
}
