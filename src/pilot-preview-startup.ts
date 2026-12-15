// Operator-owned socket only; never a listener or a regular file sink.
import { readFileSync, readlinkSync } from 'node:fs';
import { PilotMessagesPreview, type PilotFixtureAllowlist } from './pilot-messages-preview.js';

const OPTION = '--pilot-preview-fd';
const MAX_HANDOFF_BYTES = 256 * 1024;
const DNA_EXCERPT = Object.freeze({ excerpt: 'A fictional archive team.' });
const PUBLIC_SPECIMEN: PilotFixtureAllowlist = Object.freeze({
  'A/request/system/0/text': DNA_EXCERPT,
  'A/response/content/0/text': 'Thursday noted.',
  'B/request/system/0/text': DNA_EXCERPT,
  'B/response/content/0/text': 'Archive noted.',
  'Review/request/system/0/text': DNA_EXCERPT,
  'Review/request/messages/4/content/1/text': Object.freeze({
    excerpt: '[Host Memory Review: private pass] This message comes from the Host, not from a conversation participant.',
  }),
  'Review/response/content/1/text': '{"action":"no_change","summary":"No durable fixture update.","candidates":[]}',
});

export function pilotPreviewDescriptor(args: string[]): number | undefined {
  const options = args.filter(arg => arg === OPTION || arg.startsWith(OPTION + '='));
  if (!options.length) return undefined;
  const digits = options[0]!.slice(OPTION.length + 1);
  const fd = Number(digits);
  if (options.length !== 1 || !/^[1-9][0-9]{0,9}$/.test(digits) || fd < 3 || fd > 0x7fffffff) {
    throw new Error('Pilot preview requires one --pilot-preview-fd=<descriptor> above stderr');
  }
  return fd;
}

function requireOperatorSocket(fd: number): void {
  // Linux x64 is the qualified Pilot tuple. Stock Bun 1.4.3 sets FD_CLOEXEC
  // on inherited higher descriptors (use 4 or above, not 3). Require it
  // rather than relying on child spawn to enumerate/close fds.
  try {
    if (process.platform !== 'linux' || process.arch !== 'x64') throw new Error();
    const inode = /^socket:\[(\d+)\]$/.exec(readlinkSync('/proc/self/fd/' + fd))?.[1];
    const flags = /^flags:\s+([0-7]+)$/m.exec(readFileSync('/proc/self/fdinfo/' + fd, 'utf8'))?.[1];
    if (!inode || !flags || !(parseInt(flags, 8) & 0o2000000)) throw new Error();
    const connected = readFileSync('/proc/self/net/unix', 'utf8').split('\n').some(line => {
      const [, , , flags, type, state, id] = line.trim().split(/\s+/, 7);
      return id === inode && flags === '00000000' && type === '0001' && state === '03';
    });
    if (!connected) throw new Error();
  } catch {
    throw new Error('Pilot preview requires an inherited close-on-exec connected local stream socket on Linux x64');
  }
}

export async function attachPilotPreview(fd: number): Promise<{ preview: PilotMessagesPreview; close: () => void }> {
  requireOperatorSocket(fd);
  const preview = new PilotMessagesPreview(PUBLIC_SPECIMEN);
  let done = false;
  const discard = () => {
    done = true;
    preview.discard();
  };
  const close = (peer: Bun.Socket) => {
    discard();
    try { peer.end(); } catch { /* Never interfere with Host shutdown. */ }
  };
  // Bun 1.4.3 implements adoption by fd, but its declarations expose
  // FdSocketOptions without the corresponding connect overload.
  const connect = Bun.connect as typeof Bun.connect & ((options: Bun.FdSocketOptions) => Promise<Bun.Socket>);
  let socket: Bun.Socket;
  try {
    socket = await connect({
      fd,
      socket: {
        // One read-only request (ASCII "?"), with one nonblocking write.
        // A short write has no final newline and is not a snapshot. No
        // retries, output queue, file, or shutdown wait.
        data(peer, chunk) {
          if (done) return;
          try {
            const frame = chunk.length === 1 && chunk[0] === 0x3f
              ? JSON.stringify(preview.snapshot()) + '\n'
              : '';
            discard();
            if (frame && Buffer.byteLength(frame) <= MAX_HANDOFF_BYTES) {
              peer.end(frame);
              return;
            }
          } catch { /* Optional handoff, never an itinerary outcome. */ }
          close(peer);
        },
        close: discard,
        error: close,
      },
    });
  } catch {
    throw new Error('Pilot preview could not adopt the inherited local socket');
  }
  socket.unref();
  return { preview, close: () => close(socket) };
}
