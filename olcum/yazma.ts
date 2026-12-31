/** Aynı makinede üç sunucu, her yazma üçte iki diskte kalıcı olunca yanıtlanır. `node olcum/yazma.ts` */
import { mkdtempSync, rmSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { Client } from '../src/client.ts';

const folder = mkdtempSync(join(tmpdir(), 'cogunluk-olcum-'));
const members = [7201, 7202, 7203].map((port) => `127.0.0.1:${port}`);
const main = fileURLToPath(new URL('../src/main.ts', import.meta.url));
const servers = members.map((member, i) =>
  spawn(process.execPath, [main, 'sunucu', '--adres', member, '--kume', members.join(','), '--veri', join(folder, String(i))], { stdio: ['ignore', 'pipe', 'inherit'] }),
);
await Promise.all(servers.map((server) => once(server.stdout, 'data')));
await new Client(members).put('ısınma', '1');

const TIME = 5000;
const value = 'x'.repeat(100);
for (const [name, writes] of [['yazma', true], ['okuma', false]] as const) {
  for (const count of [1, 16, 128]) {
    const times: number[] = [];
    const end = performance.now() + TIME;
    await Promise.all(
      Array.from({ length: count }, async (_, i) => {
        const client = new Client(members);
        for (let n = 0; performance.now() < end; n++) {
          const start = performance.now();
          if (writes) await client.put(`k${(i * 7919 + n) % 1000}`, value);
          else await client.get(`k${(i * 7919 + n) % 1000}`);
          times.push(performance.now() - start);
        }
      }),
    );
    times.sort((a, b) => a - b);
    const at = (part: number): string => times[Math.floor(times.length * part)]!.toFixed(1);
    console.log(`${name}  ${String(count).padStart(3)} istemci  saniyede ${Math.round(times.length / (TIME / 1000))}  ortanca ${at(0.5)} ms  %99 ${at(0.99)} ms`);
  }
}
for (const server of servers) server.kill();
await Promise.all(servers.map((server) => once(server, 'exit')));
rmSync(folder, { recursive: true });
