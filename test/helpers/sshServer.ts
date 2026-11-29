import type { AddressInfo } from 'node:net';
import ssh2 from 'ssh2';
import { fingerprint } from '../../src/ssh/hostkey.js';

const { Server, utils } = ssh2;

export const TEST_USER = 'tester';
export const TEST_PASSWORD = 'secret';

export interface TestSshServer {
  port: number;
  fingerprint: string;
  close(): Promise<void>;
}

/**
 * Starts a real SSH server on a loopback port. It accepts TEST_USER with
 * TEST_PASSWORD and answers exec requests: `fail` exits 3 with stderr,
 * `hang` never finishes, anything else echoes the command and exits 0.
 * It has no SFTP subsystem.
 */
export async function startTestSshServer(): Promise<TestSshServer> {
  // About 1 in 300 keys from ssh2's ed25519 generator is rejected by ssh2's own
  // parser ("Malformed OpenSSH private key"), so generate until one parses.
  let hostKey = utils.generateKeyPairSync('ed25519');
  let parsed = utils.parseKey(hostKey.private);
  while (parsed instanceof Error) {
    hostKey = utils.generateKeyPairSync('ed25519');
    parsed = utils.parseKey(hostKey.private);
  }

  const server = new Server({ hostKeys: [hostKey.private] }, (client) => {
    client.on('error', () => {});
    client.on('authentication', (ctx) => {
      if (ctx.method === 'password' && ctx.username === TEST_USER && ctx.password === TEST_PASSWORD) ctx.accept();
      else ctx.reject(['password']);
    });
    client.on('ready', () => {
      client.on('session', (accept) => {
        accept().on('exec', (acceptExec, _reject, info) => {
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
      });
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as AddressInfo).port,
    fingerprint: fingerprint(parsed.getPublicSSH()),
    close: () => new Promise((resolve) => server.close(() => resolve())),
  };
}
