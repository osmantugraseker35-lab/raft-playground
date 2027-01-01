import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { Socket } from 'node:net';

import type { Command } from './kv.ts';
import { Links, readFrames } from './links.ts';
import { NodeDisk } from './node-disk.ts';
import type { Id, Message } from './raft/messages.ts';
import { type Reply, Server } from './server.ts';

export interface NodeOptions {
  /** `makine:kapı`. Hem sunucunun adı hem adresi. */
  id: Id;
  members: Id[];
  folder: string;
  tickEvery?: number;
  snapshotEvery?: number;
}

export interface RunningNode {
  server: Server;
  close(): Promise<void>;
}

const LARGEST_VALUE = 1 << 20;
const WAIT = 5000;
const ROLES = { leader: 'lider', candidate: 'aday', follower: 'izleyen' };

/** Yanıtlardaki `hata` yazıları. İstek `accept-language: tr` demedikçe İngilizcedir. */
const MESSAGES = {
  tr: {
    large: 'değer 1 MB sınırını aşıyor',
    encoding: 'gövde UTF-8 değil',
    noKey: 'anahtar yok',
    noLeader: 'şu anda lider yok',
    unknown: 'sonuç belirsiz, aynı istemci ve sıra ile yinele',
    members: 'üyeler birer birer ve önceki değişiklik kesinleştikten sonra değişir',
    noPath: 'böyle bir adres yok',
    badKey: 'anahtar çözülemedi',
    method: 'GET, PUT ya da DELETE',
    seq: 'x-sira pozitif tam sayı olmalı',
    unexpected: 'beklenmeyen hata',
  },
  en: {
    large: 'the value is over the 1 MB limit',
    encoding: 'the body is not UTF-8',
    noKey: 'no such key',
    noLeader: 'there is no leader right now',
    unknown: 'the result is unknown, repeat with the same client and sequence',
    members: 'members change one at a time, after the previous change is committed',
    noPath: 'no such address',
    badKey: 'the key could not be decoded',
    method: 'GET, PUT or DELETE',
    seq: 'x-sira must be a positive integer',
    unexpected: 'unexpected error',
  },
};
type Problem = keyof (typeof MESSAGES)['en'];

class Refused extends Error {
  declare readonly message: Problem;

  readonly status: number;

  constructor(status: number, message: Problem) {
    super(message);
    this.status = status;
  }
}

async function bodyOf(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > LARGEST_VALUE) throw new Refused(413, 'large');
    chunks.push(chunk);
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new Refused(400, 'encoding');
  }
}

/** Gerçek saat, disk ve ağ üzerinde bir sunucu. */
export async function startNode(options: NodeOptions): Promise<RunningNode> {
  const { id } = options;
  const disk = new NodeDisk(options.folder);
  const links = new Links(id);
  const server = new Server({
    id,
    members: options.members,
    random: Math.random,
    disk,
    send: (envelope) => links.send(envelope),
    ...(options.snapshotEvery ? { snapshotEvery: options.snapshotEvery } : {}),
  });

  // Aynı turda gelen her şey tek disk yazmasında toplanır.
  let scheduled = false;
  const act = (work: () => void): void => {
    work();
    if (scheduled) return;
    scheduled = true;
    setImmediate(() => {
      scheduled = false;
      server.flush();
    });
  };

  const json = (response: ServerResponse, status: number, value: unknown, headers: Record<string, string> = {}): void => {
    response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...headers });
    response.end(`${JSON.stringify(value)}\n`);
  };

  const messages = (request: IncomingMessage) => MESSAGES[request.headers['accept-language']?.startsWith('tr') ? 'tr' : 'en'];

  const respond = (request: IncomingMessage, response: ServerResponse, reply: Reply): void => {
    const say = messages(request);
    switch (reply.kind) {
      case 'value':
        return reply.value === null ? json(response, 404, { hata: say.noKey }) : json(response, 200, { deger: reply.value });
      case 'done':
        return json(response, reply.result.ok ? 200 : 409, { tamam: reply.result.ok, onceki: reply.result.previous });
      case 'elsewhere':
        if (reply.leader) return json(response, 307, { lider: reply.leader }, { location: `http://${reply.leader}${request.url}` });
        return json(response, 503, { hata: say.noLeader }, { 'retry-after': '1' });
      case 'unknown':
        return json(response, 503, { hata: say.unknown }, { 'retry-after': '1' });
    }
  };

  const ask = (work: (answer: (reply: Reply) => void) => void): Promise<Reply> =>
    new Promise((resolve) => {
      const late = setTimeout(() => resolve({ kind: 'unknown' }), WAIT);
      act(() =>
        work((reply) => {
          clearTimeout(late);
          resolve(reply);
        }),
      );
    });

  const handle = async (request: IncomingMessage, response: ServerResponse): Promise<void> => {
    const url = new URL(request.url!, `http://${id}`);
    if (url.pathname === '/durum' && request.method === 'GET') {
      const { raft, applied, store } = server;
      return json(response, 200, {
        ad: id, gorev: ROLES[raft.role], donem: raft.term, lider: raft.leader, uyeler: raft.members,
        kesinlesen: raft.commit, uygulanan: applied, gunlugun_sonu: raft.log.last, anahtar_sayisi: store.size,
      });
    }
    if (url.pathname === '/uyeler' && request.method === 'PUT') {
      const members = (await bodyOf(request)).split(',').map((member) => member.trim()).filter(Boolean);
      if (server.raft.role === 'leader' && !server.raft.canChange(members)) {
        throw new Refused(409, 'members');
      }
      return respond(request, response, await ask((answer) => server.changeMembers(members, answer)));
    }
    const match = /^\/k\/(.+)$/.exec(url.pathname);
    if (!match) throw new Refused(404, 'noPath');
    let key: string;
    try {
      key = decodeURIComponent(match[1]!);
    } catch {
      throw new Refused(400, 'badKey');
    }
    if (request.method === 'GET') return respond(request, response, await ask((answer) => server.read(key, answer)));
    if (request.method !== 'PUT' && request.method !== 'DELETE') throw new Refused(405, 'method');

    const seq = Number(request.headers['x-sira'] ?? 1);
    if (!Number.isSafeInteger(seq) || seq < 1) throw new Refused(400, 'seq');
    // Adsız istek yinelenemez, kendine özel bir oturum alır.
    const client = String(request.headers['x-istemci'] ?? crypto.randomUUID());
    const value = await bodyOf(request);
    const expected = url.searchParams.get('beklenen');
    const command: Command =
      request.method === 'DELETE'
        ? { client, seq, op: 'delete', key }
        : url.searchParams.has('yoksa') || expected !== null
          ? { client, seq, op: 'cas', key, expected, value }
          : { client, seq, op: 'put', key, value };
    respond(request, response, await ask((answer) => server.write(command, answer)));
  };

  const http = createServer((request, response) => {
    handle(request, response).catch((error: Error) => {
      if (response.headersSent) return void response.destroy();
      if (error instanceof Refused) return json(response, error.status, { hata: messages(request)[error.message] }, { connection: 'close' });
      console.error(error);
      json(response, 500, { hata: messages(request).unexpected });
    });
  });
  const incoming = new Set<Socket>();
  http.on('upgrade', (request, stream, head) => {
    const socket = stream as Socket;
    const from = request.headers['x-sunucu'];
    if (request.url !== '/raft' || request.headers.upgrade !== 'raft' || typeof from !== 'string') return void socket.destroy();
    socket.write('HTTP/1.1 101 Switching Protocols\r\nconnection: upgrade\r\nupgrade: raft\r\n\r\n');
    socket.setNoDelay(true);
    incoming.add(socket);
    socket.on('close', () => incoming.delete(socket));
    socket.on('error', () => socket.destroy());
    readFrames(socket, (message) => act(() => server.receive(from, message as Message)));
    if (head.length > 0) socket.unshift(head);
  });

  const colon = id.lastIndexOf(':');
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject);
    http.listen(Number(id.slice(colon + 1)), id.slice(0, colon), resolve);
  });
  const ticking = setInterval(() => act(() => server.tick()), options.tickEvery ?? 50);

  return {
    server,
    async close() {
      clearInterval(ticking);
      links.close();
      for (const socket of incoming) socket.destroy();
      http.closeAllConnections();
      await new Promise((resolve) => http.close(resolve));
      disk.close();
    },
  };
}
