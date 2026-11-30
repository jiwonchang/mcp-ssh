import { readFileSync, readdirSync } from 'node:fs';
import { basename, dirname, isAbsolute, join } from 'node:path';
import { expandHome } from '../config.js';
import { matchesPattern, matchesPatternList } from './hostkey.js';

/**
 * The settings this server takes from an OpenSSH client configuration for one
 * host. Everything else in the file is ignored, including the options that
 * relax host key checking.
 */
export interface SshConfigSettings {
  hostName?: string;
  user?: string;
  port?: number;
  identityFiles: string[];
  identityAgent?: string;
  proxyJump?: string;
  hostKeyAlias?: string;
}

const MAX_INCLUDE_DEPTH = 16;

/** Splits the arguments of a configuration line, keeping double-quoted text together. */
function splitArguments(text: string): string[] {
  const out: string[] = [];
  for (const match of text.matchAll(/"([^"]*)"|(\S+)/g)) out.push(match[1] ?? match[2]!);
  return out;
}

/** The files an `Include` argument names. A wildcard is honoured in the file name only. */
function includedFiles(argument: string, base: string): string[] {
  const expanded = expandHome(argument);
  const path = isAbsolute(expanded) ? expanded : join(base, expanded);
  const name = basename(path);
  if (!/[*?]/.test(name)) return [path];
  try {
    return readdirSync(dirname(path))
      .filter((entry) => matchesPattern(name, entry))
      .sort()
      .map((entry) => join(dirname(path), entry));
  } catch {
    return [];
  }
}

/**
 * Looks a host up in OpenSSH client configuration files the way `ssh` does:
 * files are read in order, the first value found for a setting wins, and
 * `IdentityFile` accumulates. `Host` blocks (with wildcards and negation),
 * `Match all` and `Include` are understood; other `Match` blocks are skipped
 * because their conditions cannot be evaluated here. A missing file is not an
 * error.
 */
export function lookupSshConfig(alias: string, files: string[]): SshConfigSettings {
  const settings: SshConfigSettings = { identityFiles: [] };
  const name = alias.toLowerCase();

  const read = (file: string, base: string, applies: boolean, depth: number) => {
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      return;
    }
    // A block opened in an included file ends with that file, so the state is local.
    let active = applies;
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const parts = /^([A-Za-z][A-Za-z0-9]*)\s*=?\s*(.*)$/.exec(line);
      if (!parts) continue;
      const keyword = parts[1]!.toLowerCase();
      const values = splitArguments(parts[2]!);
      const first = values[0];

      if (keyword === 'host') {
        active = applies && matchesPatternList(values.map((value) => value.toLowerCase()), name);
        continue;
      }
      if (keyword === 'match') {
        active = applies && values.length === 1 && first!.toLowerCase() === 'all';
        continue;
      }
      if (!active || first === undefined) continue;

      switch (keyword) {
        case 'include':
          if (depth < MAX_INCLUDE_DEPTH) {
            for (const value of values) {
              for (const included of includedFiles(value, base)) read(included, base, true, depth + 1);
            }
          }
          break;
        case 'hostname':
          settings.hostName ??= first;
          break;
        case 'user':
          settings.user ??= first;
          break;
        case 'port': {
          const port = Number(first);
          if (Number.isInteger(port) && port >= 1 && port <= 65535) settings.port ??= port;
          break;
        }
        case 'identityfile':
          settings.identityFiles.push(first);
          break;
        case 'identityagent':
          settings.identityAgent ??= first;
          break;
        case 'proxyjump':
          settings.proxyJump ??= values.join('');
          break;
        case 'hostkeyalias':
          settings.hostKeyAlias ??= first;
          break;
      }
    }
  };

  for (const file of files) read(file, dirname(file), true, 0);
  return settings;
}
