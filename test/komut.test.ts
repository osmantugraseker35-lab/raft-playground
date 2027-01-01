import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const run = (...args: string[]) => spawnSync(process.execPath, [main, ...args], { encoding: 'utf8', timeout: 20_000 });

test('komut satırı varsayılan İngilizce, --lang tr ile Türkçe', { timeout: 60_000 }, async (t) => {
  assert.match(run('--help').stdout, /^Usage:\n  cogunluk server /);
  assert.match(run('--help', '--lang', 'tr').stdout, /^Kullanım:\n  cogunluk sunucu /);
  assert.match(run('read').stderr, /^Usage:/);
  assert.equal(run('--help', '--lang', 'de').status, 2);

  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const address = `127.0.0.1:${(probe.address() as { port: number }).port}`;
  probe.close();
  const folder = mkdtempSync(join(tmpdir(), 'cogunluk-'));
  const server = spawn(process.execPath, [main, 'server', '--address', address, '--cluster', address, '--data', folder], { stdio: ['ignore', 'pipe', 'inherit'] });
  t.after(async () => {
    server.kill();
    if (server.exitCode === null && server.signalCode === null) await once(server, 'exit');
    rmSync(folder, { recursive: true, force: true });
  });
  const [ready] = (await once(server.stdout!, 'data')) as [Buffer];
  assert.equal(String(ready), `${address} ready\n`);

  const cluster = ['--cluster', address];
  assert.equal(run('write', 'city', 'Izmir', ...cluster).status, 0);
  assert.equal(run('oku', 'city', '--kume', address).stdout, 'Izmir\n');
  assert.match(run('status', ...cluster).stdout, /  leader  term \d+  committed \d+  applied \d+\n$/);
  assert.match(run('durum', ...cluster, '--lang', 'tr').stdout, /  lider  dönem \d+  kesinleşen \d+  uygulanan \d+\n$/);
  assert.equal(run('read', 'missing', ...cluster).stderr, 'no such key\n');
  assert.equal(run('read', 'missing', ...cluster, '--lang', 'tr').stderr, 'anahtar yok\n');
  assert.match(run('members', 'a:1,b:2,c:3', ...cluster).stderr, /^members change one at a time/);
  assert.match(run('uyeler', 'a:1,b:2,c:3', ...cluster, '--lang', 'tr').stderr, /^üyeler birer birer/);
});
