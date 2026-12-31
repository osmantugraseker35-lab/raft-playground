import { request } from 'node:http';
import type { Socket } from 'node:net';

import type { Envelope, Id, Message } from './raft/messages.ts';

/** Bundan büyük ileti gelirse bağlantı bozuktur. */
const LARGEST = 256 << 20;
/** Yavaş ya da kopuk sunucuya giden iletiler birikmez, atılır; Raft yeniden gönderir. */
const PENDING = 16 << 20;
const RETRY = 300;

/** Boyu önde giden JSON iletileri. */
export function readFrames(socket: Socket, receive: (message: unknown) => void): void {
  let waiting: Buffer[] = [];
  let size = 0;
  socket.on('data', (chunk: Buffer) => {
    waiting.push(chunk);
    size += chunk.length;
    while (size >= 4) {
      if (waiting[0]!.length < 4) waiting = [Buffer.concat(waiting)];
      const length = waiting[0]!.readUInt32BE(0);
      if (length > LARGEST) return void socket.destroy();
      if (size < 4 + length) return;
      const all = waiting.length === 1 ? waiting[0]! : Buffer.concat(waiting);
      waiting = all.length > 4 + length ? [all.subarray(4 + length)] : [];
      size = all.length - 4 - length;
      try {
        receive(JSON.parse(all.toString('utf8', 4, 4 + length)));
      } catch {
        return void socket.destroy();
      }
    }
  });
}

/** Öbür sunuculara giden bağlantılar. İstemcilerle aynı kapıdan, HTTP yükseltmesiyle açılır. */
export class Links {
  private readonly self: Id;
  private readonly sockets = new Map<Id, Socket | 'opening' | 'resting'>();
  private closed = false;

  constructor(self: Id) {
    this.self = self;
  }

  send({ to, message }: Envelope): void {
    const socket = this.sockets.get(to);
    if (socket === undefined) return this.open(to);
    if (typeof socket === 'string' || socket.writableLength > PENDING) return;
    socket.write(this.frame(message));
  }

  private frame(message: Message): Buffer {
    const body = Buffer.from(JSON.stringify(message));
    const frame = Buffer.allocUnsafe(4 + body.length);
    frame.writeUInt32BE(body.length);
    body.copy(frame, 4);
    return frame;
  }

  private open(to: Id): void {
    if (this.closed) return;
    this.sockets.set(to, 'opening');
    const rest = (): void => {
      this.sockets.set(to, 'resting');
      setTimeout(() => this.sockets.delete(to), RETRY).unref();
    };
    const opening = request(`http://${to}/raft`, { headers: { connection: 'upgrade', upgrade: 'raft', 'x-sunucu': this.self }, timeout: 2000 });
    opening.on('upgrade', (_response, socket) => {
      socket.setNoDelay(true);
      socket.setTimeout(0);
      socket.on('error', () => socket.destroy());
      socket.on('close', rest);
      if (this.closed) return void socket.destroy();
      this.sockets.set(to, socket);
    });
    opening.on('response', (response) => {
      response.resume();
      rest();
    });
    opening.on('timeout', () => opening.destroy(new Error('zaman aşımı')));
    opening.on('error', rest);
    opening.end();
  }

  close(): void {
    this.closed = true;
    for (const socket of this.sockets.values()) if (typeof socket !== 'string') socket.destroy();
  }
}
