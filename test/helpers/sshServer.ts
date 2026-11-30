import {
  closeSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
  existsSync,
  type Stats,
} from 'node:fs';
import { timingSafeEqual } from 'node:crypto';
import { connect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import ssh2 from 'ssh2';
import { fingerprint, knownHostsName } from '../../src/ssh/hostkey.js';

const { Server, utils } = ssh2;
const { STATUS_CODE, flagsToString } = utils.sftp;

export const TEST_USER = 'tester';
export const TEST_PASSWORD = 'secret';

export interface TestSshServer {
  port: number;
  fingerprint: string;
  /** Local directory that the server's SFTP subsystem serves as its root. */
  root: string;
  /** A private key file, without a passphrase, that TEST_USER may log in with. */
  clientKeyPath: string;
  /** The line a known_hosts file needs to trust this server under a host name or address. */
  knownHostsLine(host: string): string;
  /** How many onward connections the server has been asked to make, as a jump host. */
  forwarded(): number;
  /** Cuts every open connection, as a network failure would. */
  dropConnections(): void;
  /** Set by a test to watch, or interfere with, SFTP writes as they arrive. */
  hooks: { onWrite?: (path: string, offset: number) => void };
  close(): Promise<void>;
}

/**
 * Starts a real SSH server on a loopback port. It accepts TEST_USER with
 * TEST_PASSWORD, or with the key in `clientKeyPath`. It makes onward
 * connections when asked, so it can stand in for a jump host.
 *
 * Exec requests: `fail` exits 3 with stderr, `hang` never finishes, `noreply`
 * is never answered at all, and anything else echoes the command and exits 0.
 *
 * SFTP requests are served from a temporary directory. A request for a path
 * containing `stall` is never answered, to imitate a host that stops responding,
 * and opening a path containing `deny` is refused.
 * Like a plain SFTP v3 server, it has no atomic-replace extension and its
 * rename refuses to overwrite.
 */
export async function startTestSshServer(): Promise<TestSshServer> {
  // About 1 in 300 keys from ssh2's ed25519 generator is rejected by ssh2's own
  // parser ("Malformed OpenSSH private key"), so generate until one parses.
  const newKey = () => {
    for (;;) {
      const pair = utils.generateKeyPairSync('ed25519');
      const parsed = utils.parseKey(pair.private);
      if (!(parsed instanceof Error)) return { pair, parsed };
    }
  };
  const { pair: hostKey, parsed } = newKey();
  const { pair: clientKey, parsed: clientPublic } = newKey();

  const root = mkdtempSync(join(tmpdir(), 'mcp-ssh-sftp-'));
  const keyDir = mkdtempSync(join(tmpdir(), 'mcp-ssh-key-'));
  const clientKeyPath = join(keyDir, 'id_test');
  writeFileSync(clientKeyPath, clientKey.private, { mode: 0o600 });
  let forwards = 0;

  const hooks: TestSshServer['hooks'] = {};
  // The socket is destroyed, not closed politely, so the other side sees what a network failure looks like.
  const clients = new Set<{ _sock?: { destroy(): void } }>();

  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    clients.add(client as unknown as { _sock?: { destroy(): void } });
    client.on('close', () => clients.delete(client as unknown as { _sock?: { destroy(): void } }));
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.username !== TEST_USER) return ctx.reject(['password', 'publickey']);
      if (ctx.method === 'password' && ctx.password === TEST_PASSWORD) return ctx.accept();
      if (ctx.method === 'publickey') {
        const expected = clientPublic.getPublicSSH();
        const sameKey =
          ctx.key.algo === clientPublic.type && ctx.key.data.length === expected.length && timingSafeEqual(ctx.key.data, expected);
        // A client first asks whether the key would do, without a signature, and then proves it holds it.
        if (sameKey && (!ctx.signature || clientPublic.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) === true)) return ctx.accept();
      }
      ctx.reject(['password', 'publickey']);
    });
    client.on('ready', () => {
      client.on('tcpip', (accept, reject, info) => {
        forwards++;
        let opened = false;
        const onward = connect(info.destPort, info.destIP);
        onward.on('connect', () => {
          opened = true;
          const channel = accept();
          channel.pipe(onward).pipe(channel);
          channel.on('close', () => onward.destroy());
          onward.on('close', () => channel.end());
        });
        onward.on('error', () => {
          if (!opened) reject();
        });
      });
      client.on('session', (accept) => {
        const session = accept();
        session.on('exec', (acceptExec, _reject, info) => {
          if (info.command === 'noreply') return;
          const stream = acceptExec();
          if (info.command === 'hang') return;
          if (info.command === 'fail') {
            stream.stderr.write('boom\n');
            stream.exit(3);
          } else {
            stream.write(`ran: ${info.command}\n`);
            stream.exit(0);
          }
          stream.end();
        });
        session.on('sftp', (acceptSftp) => serveSftp(acceptSftp(), root, hooks));
      });
    });
  });

  await new Promise<void>((resolvePromise) => server.listen(0, '127.0.0.1', resolvePromise));
  return {
    port: (server.address() as AddressInfo).port,
    fingerprint: fingerprint(parsed.getPublicSSH()),
    root,
    clientKeyPath,
    knownHostsLine: (host) => `${knownHostsName(host, (server.address() as AddressInfo).port)} ${parsed.type} ${parsed.getPublicSSH().toString('base64')}`,
    forwarded: () => forwards,
    hooks,
    dropConnections: () => {
      for (const client of clients) client._sock?.destroy();
    },
    close: () =>
      new Promise((resolvePromise) =>
        server.close(() => {
          rmSync(root, { recursive: true, force: true });
          rmSync(keyDir, { recursive: true, force: true });
          resolvePromise();
        }),
      ),
  };
}

type Sftp = ReturnType<ssh2.AcceptSftpConnection>;

interface OpenHandle {
  fd?: number;
  entries?: string[];
  path: string;
}

/** A minimal SFTP v3 server over a local directory: enough for the client code under test. */
function serveSftp(sftp: Sftp, root: string, hooks: TestSshServer['hooks']): void {
  const handles = new Map<number, OpenHandle>();
  let nextHandle = 0;

  const toLocal = (path: string) => {
    const local = resolve(root, `.${sep}${path.replace(/^\/+/, '')}`);
    if (local !== root && !local.startsWith(root + sep)) throw Object.assign(new Error('outside root'), { code: 'EACCES' });
    return local;
  };
  const register = (handle: OpenHandle) => {
    const id = nextHandle++;
    handles.set(id, handle);
    const buffer = Buffer.alloc(4);
    buffer.writeUInt32BE(id);
    return buffer;
  };
  const lookup = (buffer: Buffer) => (buffer.length === 4 ? handles.get(buffer.readUInt32BE(0)) : undefined);
  const attrsOf = (stats: Stats) => ({
    mode: stats.mode,
    uid: 0,
    gid: 0,
    size: stats.size,
    atime: Math.floor(stats.atimeMs / 1000),
    mtime: Math.floor(stats.mtimeMs / 1000),
  });

  /** Runs a handler, answering with a failure status if it throws and ignoring "stall" paths. */
  const respond = (reqid: number, path: string | undefined, run: () => void) => {
    if (path?.includes('stall')) return;
    try {
      run();
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      sftp.status(reqid, code === 'ENOENT' ? STATUS_CODE.NO_SUCH_FILE : STATUS_CODE.FAILURE);
    }
  };
  const ok = (reqid: number) => sftp.status(reqid, STATUS_CODE.OK);

  sftp.on('OPEN', (reqid, filename, flags) =>
    respond(reqid, filename, () => {
      const path = toLocal(filename);
      if (filename.includes('deny')) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED);
      sftp.handle(reqid, register({ fd: openSync(path, flagsToString(flags) ?? 'r'), path }));
    }),
  );
  sftp.on('READ', (reqid, handle, offset, length) =>
    respond(reqid, undefined, () => {
      const buffer = Buffer.alloc(length);
      const read = readSync(lookup(handle)!.fd!, buffer, 0, length, offset);
      if (read === 0) sftp.status(reqid, STATUS_CODE.EOF);
      else sftp.data(reqid, buffer.subarray(0, read));
    }),
  );
  sftp.on('WRITE', (reqid, handle, offset, data) =>
    respond(reqid, undefined, () => {
      const open = lookup(handle)!;
      hooks.onWrite?.(open.path, offset);
      writeSync(open.fd!, data, 0, data.length, offset);
      ok(reqid);
    }),
  );
  sftp.on('FSTAT', (reqid, handle) =>
    respond(reqid, undefined, () => sftp.attrs(reqid, attrsOf(fstatSync(lookup(handle)!.fd!)))),
  );
  const onStat = (reqid: number, path: string) =>
    respond(reqid, path, () => sftp.attrs(reqid, attrsOf(statSync(toLocal(path)))));
  sftp.on('STAT', onStat);
  sftp.on('LSTAT', onStat);
  sftp.on('FSETSTAT', (reqid) => ok(reqid));
  sftp.on('SETSTAT', (reqid) => ok(reqid));
  sftp.on('CLOSE', (reqid, handle) =>
    respond(reqid, undefined, () => {
      const open = lookup(handle);
      if (open?.fd !== undefined) closeSync(open.fd);
      handles.delete(handle.readUInt32BE(0));
      ok(reqid);
    }),
  );
  sftp.on('OPENDIR', (reqid, path) =>
    respond(reqid, path, () => {
      const local = toLocal(path);
      sftp.handle(reqid, register({ entries: readdirSync(local), path: local }));
    }),
  );
  sftp.on('READDIR', (reqid, handle) =>
    respond(reqid, undefined, () => {
      const open = lookup(handle)!;
      if (!open.entries) return sftp.status(reqid, STATUS_CODE.EOF);
      const names = open.entries.map((filename) => ({
        filename,
        longname: filename,
        attrs: attrsOf(statSync(join(open.path, filename))),
      }));
      open.entries = undefined;
      if (names.length === 0) sftp.status(reqid, STATUS_CODE.EOF);
      else sftp.name(reqid, names);
    }),
  );
  sftp.on('MKDIR', (reqid, path) =>
    respond(reqid, path, () => {
      mkdirSync(toLocal(path));
      ok(reqid);
    }),
  );
  sftp.on('REMOVE', (reqid, path) =>
    respond(reqid, path, () => {
      unlinkSync(toLocal(path));
      ok(reqid);
    }),
  );
  sftp.on('RENAME', (reqid, oldPath, newPath) =>
    respond(reqid, oldPath, () => {
      if (existsSync(toLocal(newPath))) return sftp.status(reqid, STATUS_CODE.FAILURE);
      renameSync(toLocal(oldPath), toLocal(newPath));
      ok(reqid);
    }),
  );
}
