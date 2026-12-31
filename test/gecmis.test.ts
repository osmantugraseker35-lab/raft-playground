/** Denetleyicinin kendisi: yanlış geçmişi kabul ederse öbür testlerin anlamı kalmaz. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { linearizable, type Operation } from '../src/sim/history.ts';

const put = (value: string, start: number, end: number, previous: string | null): Operation => ({
  client: '', key: 'x', start, end, input: { op: 'put', value }, ...(end === Infinity ? {} : { output: { ok: true, previous } }),
});
const get = (value: string | null, start: number, end: number): Operation => ({
  client: '', key: 'x', start, end, input: { op: 'get' }, output: { ok: true, previous: value },
});

test('sıralı ve iç içe geçmişler', () => {
  assert.ok(linearizable([]));
  assert.ok(linearizable([put('1', 0, 1, null), get('1', 2, 3), put('2', 4, 5, '1')]));
  assert.ok(linearizable([put('1', 0, 10, null), get(null, 1, 2), get('1', 3, 4)]));
  assert.ok(linearizable([put('2', 0, 10, '1'), put('1', 0, 10, null)]));
});

test('eski değer okunamaz', () => {
  assert.ok(!linearizable([put('1', 0, 1, null), get(null, 2, 3)]));
  assert.ok(!linearizable([put('1', 0, 10, null), get('1', 1, 2), get(null, 3, 4)]));
});

test('iki yazma aynı değerin üstüne olamaz', () => {
  assert.ok(!linearizable([put('1', 0, 5, null), put('2', 0, 5, null)]));
});

test('yanıtsız işlem olmuş da olmamış da sayılabilir', () => {
  assert.ok(linearizable([put('1', 0, Infinity, null), get(null, 5, 6), get('1', 7, 8)]));
  assert.ok(linearizable([put('1', 0, Infinity, null), get(null, 5, 6)]));
  assert.ok(!linearizable([put('1', 5, Infinity, null), get('1', 1, 2)]));
});
