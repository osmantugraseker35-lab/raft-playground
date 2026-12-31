/** Ayrı süreçler, gerçek disk ve ağ. Lider defalarca SIGKILL ile öldürülürken yazılanlar kaybolmamalı. */
import assert from 'node:assert/strict';
import { type ChildProcess, spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { Client, Rejected } from '../src/client.ts';
import { linearizable, type Operation } from '../src/sim/history.ts';

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const folder = mkdtempSync(join(tmpdir(), 'cogunluk-'));
const running = new Map<string, ChildProcess>();
const sleep = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));

async function addresses(count: number): Promise<string[]> {
  const servers = await Promise.all(
    Array.from({ length: count }, async () => {
      const server = createServer().listen(0, '127.0.0.1');
      await once(server, 'listening');
      return server;
    }),
  );
  const found = servers.map((server) => `127.0.0.1:${(server.address() as { port: number }).port}`);
  for (const server of servers) server.close();
  return found;
}

async function start(address: string, members: string[] | null): Promise<void> {
  const args = [main, 'sunucu', '--adres', address, '--veri', join(folder, address.split(':')[1]!)];
  const child = spawn(process.execPath, [...args, ...(members ? ['--kume', members.join(',')] : ['--katil'])], { stdio: ['ignore', 'pipe', 'inherit'] });
  running.set(address, child);
  await Promise.race([once(child.stdout!, 'data'), once(child, 'exit').then(() => assert.fail(`${address} açılmadı`))]);
}

async function kill(address: string): Promise<void> {
  const child = running.get(address)!;
  child.kill('SIGKILL');
  if (child.exitCode === null && child.signalCode === null) await once(child, 'exit');
}

async function leaderOf(members: string[]): Promise<string> {
  for (let i = 0; i < 100; i++) {
    for (const member of members) {
      const status = await fetch(`http://${member}/durum`, { signal: AbortSignal.timeout(500) }).then((response) => response.json(), () => null);
      if (status?.gorev === 'leader') return member;
    }
    await sleep(100);
  }
  return assert.fail('lider çıkmadı');
}

after(async () => {
  await Promise.all([...running.keys()].map(kill));
  rmSync(folder, { recursive: true, force: true });
});

test('lider öldürülürken yazılanlar', { timeout: 90_000 }, async () => {
  const members = await addresses(3);
  await Promise.all(members.map((member) => start(member, members)));
  const history: Operation[] = [];
  let going = true;
  const work = async (name: string): Promise<void> => {
    const client = new Client(members, 30_000);
    for (let n = 1; going; n++) {
      const key = `anahtar ${n % 3}`;
      const value = `${name}.${n}`;
      const begin = performance.now();
      const read = n % 4 === 0;
      const operation: Operation = { client: name, key, start: begin, end: Infinity, input: read ? { op: 'get' } : { op: 'put', value } };
      history.push(operation);
      operation.output = read ? { ok: true, previous: await client.get(key) } : await client.put(key, value);
      operation.end = performance.now();
      await sleep(5);
    }
  };
  const workers = ['p', 'q', 'r'].map(work);
  for (let round = 0; round < 4; round++) {
    await sleep(700);
    const leader = await leaderOf(members);
    await kill(leader);
    await sleep(800);
    await start(leader, members);
  }
  await sleep(500);
  going = false;
  await Promise.all(workers);
  assert.ok(history.length > 100, `yalnızca ${history.length} işlem`);
  for (const key of new Set(history.map((operation) => operation.key))) {
    assert.ok(linearizable(history.filter((operation) => operation.key === key)), key);
  }

  await Promise.all(members.map(kill));
  await Promise.all(members.map((member) => start(member, members)));
  const last = await new Client(members).get('anahtar 1');
  assert.ok(last !== null, 'hepsi kapanıp açılınca veri durmalı');
});

test('kümeye sunucu eklenir, eskisi çıkarılır', { timeout: 60_000 }, async () => {
  const [a, b, c, d] = (await addresses(4)) as [string, string, string, string];
  await Promise.all([a, b, c].map((member) => start(member, [a, b, c])));
  const client = new Client([a, b, c]);
  await client.put('şehir', 'İzmir');
  assert.deepEqual(await client.cas('şehir', 'Ankara', 'x'), { ok: false, previous: 'İzmir' });
  assert.deepEqual(await client.cas('yeni', null, '1'), { ok: true, previous: null });
  assert.deepEqual(await client.cas('yeni', null, '2'), { ok: false, previous: '1' });
  assert.equal(await client.get('olmayan'), null);

  await start(d, null);
  await assert.rejects(client.changeMembers([a]), Rejected);
  await client.changeMembers([a, b, c, d]);
  await client.changeMembers([b, c, d]);
  await kill(a);
  const rest = new Client([b, c, d]);
  assert.equal(await rest.get('şehir'), 'İzmir');
  assert.deepEqual(await rest.delete('şehir'), { ok: true, previous: 'İzmir' });
  // İki sunucuyla da çoğunluk var: eklenen sunucu gerçekten oy veriyor.
  await kill(b);
  await rest.put('son', '1');
  assert.equal(await rest.get('son'), '1');
});
