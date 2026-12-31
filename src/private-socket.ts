// https://github.com/anima-research/connectome-host/issues/827
import { connect, type Server } from 'node:net';
import { chmodSync, linkSync, lstatSync, mkdtempSync, rmSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';

export interface PrivateSocketNames {
  socket: string;
  client: string;
  scratchPrefix: string;
}

const CHMOD_UNSUPPORTED = new Set(['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']);

export function listenPrivately(
  server: Server, socketPath: string, names: PrivateSocketNames, log: (line: string) => void,
): () => void {
  const unavailable = (why: string): void =>
    log(`${names.socket} unavailable, so ${names.client} can't reach this host (ipc.sock is unchanged): ${why}`);
  let closed = false;
  let owned: { dev: bigint; ino: bigint } | null = null;
  let privateDir: string | null = null;
  const dropPrivateDir = (): void => {
    if (privateDir === null) return;
    try { rmSync(privateDir, { recursive: true, force: true }); } catch (error) {
      log(`${names.socket}'s private directory not removed: ${String(error)}`);
    }
    privateDir = null;
  };
  const unlinkOwned = (): void => {
    if (owned === null) return;
    const mine = owned;
    owned = null;
    try {
      const now = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
      if (now?.isSocket() && now.dev === mine.dev && now.ino === mine.ino) unlinkSync(socketPath);
      else log(`${socketPath} is no longer this host's ${names.socket}, so it was left as it is`);
    } catch (error) {
      log(`${names.socket} unlink failed: ${String(error)}`);
    }
  };
  let listening = false;
  server.on('error', (error) => {
    if (listening) {
      log(`${names.socket} server error: ${String(error)}`);
      return;
    }
    unavailable(String(error));
    dropPrivateDir();
  });

  const place = async (bound: string): Promise<void> => {
    try {
      // Some filesystems, virtiofs by report, refuse chmod on a socket. It then keeps the mode it was made with,
      // and is placed only if that lets this host's user, and nobody else, write to it, which connecting takes.
      let refused: string | null = null;
      try {
        chmodSync(bound, 0o600);
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code === undefined || !CHMOD_UNSUPPORTED.has(code)) throw error;
        refused = code;
      }
      const made = lstatSync(bound, { bigint: true });
      const mode = (Number(made.mode) & 0o777).toString(8).padStart(4, '0');
      if (refused !== null && ((made.mode & 0o222n) !== 0o200n || Number(made.uid) !== process.getuid?.())) {
        unavailable(`chmod on the socket failed (${refused}), and it was made with mode ${mode} and owner uid ${made.uid}, ` +
          "which doesn't give write permission to this host's user alone; check the host's umask (022 usually works), " +
          'and what mode and owner the data directory gives new files');
        server.close();
        return;
      }
      for (let attempt = 0; ; attempt++) {
        if (closed) return;
        try {
          linkSync(bound, socketPath);
          break;
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST' || attempt >= 2) throw error;
        }
        const found = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
        if (found === undefined) continue;
        if (!found.isSocket()) {
          unavailable(`${socketPath} is there and isn't a socket; it was left as it is`);
          server.close();
          return;
        }
        const heard = await probe(socketPath);
        if (closed) return;
        if (heard === 'gone') continue;
        if (heard !== 'refused') {
          unavailable(`${socketPath} is a socket ${heard === 'live' ? 'something listens on' : 'that may be live'}; it was left as it is`);
          server.close();
          return;
        }
        const now = lstatSync(socketPath, { bigint: true, throwIfNoEntry: false });
        if (now?.isSocket() && now.dev === found.dev && now.ino === found.ino) {
          unlinkSync(socketPath);
          log(`removed stale ${names.socket}`);
        }
      }
      owned = { dev: made.dev, ino: made.ino };
      if (refused !== null) {
        log(`${names.socket} keeps mode ${mode}, as chmod on it failed (${refused}); only its owner can write to it, which connecting takes`);
      }
      log(`${names.socket} listening at ${socketPath}`);
    } catch (error) {
      unavailable(String(error));
      server.close();
    } finally {
      dropPrivateDir();
    }
  };

  try {
    privateDir = mkdtempSync(join(dirname(socketPath), names.scratchPrefix));
    chmodSync(privateDir, 0o700);
  } catch (error) {
    unavailable(String(error));
    dropPrivateDir();
    return () => {};
  }
  const bound = join(privateDir, 's');
  server.listen(bound, () => {
    listening = true;
    void place(bound);
  });
  return () => {
    if (closed) return;
    closed = true;
    unlinkOwned();
    try { server.close(); } catch { }
    dropPrivateDir();
  };
}

/** Whether something listens on a Unix socket: `refused` only when the kernel says nothing does. */
function probe(path: string): Promise<'live' | 'refused' | 'gone' | 'unknown'> {
  return new Promise((done) => {
    const socket = connect(path);
    const settle = (heard: 'live' | 'refused' | 'gone' | 'unknown'): void => {
      clearTimeout(timer);
      socket.destroy();
      done(heard);
    };
    const timer = setTimeout(() => settle('unknown'), 1_000);
    socket.once('connect', () => settle('live'));
    socket.once('error', (error: NodeJS.ErrnoException) => settle(
      error.code === 'ECONNREFUSED' ? 'refused' : error.code === 'ENOENT' ? 'gone' : 'unknown'));
  });
}
