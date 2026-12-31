import assert from 'node:assert/strict';
import { test } from 'node:test';

import { SimDisk } from '../src/sim/disk.ts';
import { Random } from '../src/sim/random.ts';
import { CorruptLog, Storage } from '../src/storage.ts';

const command = (n: number) => ({ term: 1, command: `k${n}` });

function filled(): SimDisk {
  const disk = new SimDisk(new Random(1));
  const storage = new Storage(disk);
  storage.write({ hard: { term: 1, vote: 'a' }, from: 1, entries: [command(1), command(2)] });
  storage.write({ from: 3, entries: [command(3)] });
  storage.write({ hard: { term: 2, vote: null }, from: 2, entries: [command(9)] });
  return disk;
}

test('yazılanlar sırasıyla geri okunur', () => {
  const { loaded } = new Storage(filled());
  assert.deepEqual(loaded, { hard: { term: 2, vote: null }, snapshot: null, entries: [command(1), command(9)] });
});

test('görüntüden sonra eski dosya kalmaz, dönem ve oy korunur', () => {
  const disk = filled();
  const snapshot = { index: 2, term: 1, members: ['a'], data: 'durum' };
  new Storage(disk).write({ snapshot, from: 3, entries: [command(3)] });
  assert.equal(disk.list().length, 1);
  assert.deepEqual(new Storage(disk).loaded, { hard: { term: 2, vote: null }, snapshot, entries: [command(3)] });
});

test('yarım kalan son kayıt atılır, öncekiler durur', () => {
  const [name] = filled().list() as [string];
  const whole = filled().read(name);
  const starts = [0];
  while (starts.at(-1)! < whole.length) starts.push(starts.at(-1)! + 12 + new DataView(whole.buffer).getUint32(starts.at(-1)!));
  const last = starts.at(-2)!;
  for (let length = last; length < whole.length; length++) {
    for (const zeros of [0, whole.length - length]) {
      const disk = filled();
      const torn = new Uint8Array(length + zeros);
      torn.set(whole.subarray(0, length));
      disk.write(name, torn);
      assert.deepEqual(new Storage(disk).loaded!.entries, [command(1), command(2), command(3)], `${length} bayt, ${zeros} sıfır`);
    }
  }
});

test('ortadaki tek bit bile değişse açılmaz', () => {
  const [name] = filled().list() as [string];
  const whole = filled().read(name);
  const first = 12 + new DataView(whole.buffer).getUint32(0);
  for (let at = 0; at < first; at++) {
    const disk = filled();
    const broken = whole.slice();
    broken[at]! ^= 1 << at % 8;
    disk.write(name, broken);
    assert.throws(() => new Storage(disk), CorruptLog, `${at}. bayt`);
  }
});
