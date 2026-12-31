/** Rastgele arızalar altında: tek lider, aynı sıra, kayıpsız ve doğrusallanabilir geçmiş. */
import { test } from 'node:test';

import { chaos } from '../src/sim/chaos.ts';

const first = Number(process.env.TOHUM_BASI ?? 1);
const total = Number(process.env.TOHUM ?? 200);

test(`${total} arıza senaryosu`, (t) => {
  const sum = { operations: 0, crashes: 0, elections: 0, snapshots: 0, lost: 0 };
  for (let seed = first; seed < first + total; seed++) {
    try {
      const { operations, counts } = chaos(seed);
      sum.operations += operations;
      for (const name of ['crashes', 'elections', 'snapshots', 'lost'] as const) sum[name] += counts[name];
    } catch (error) {
      throw new Error(`tohum ${seed}: ${(error as Error).message}`, { cause: error });
    }
  }
  t.diagnostic(JSON.stringify(sum));
});
