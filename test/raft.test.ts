/** Rastgele arızaların seyrek denk getirdiği kurallar, adım adım kurulmuş durumlarla. */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Entry, Id, Message } from '../src/raft/messages.ts';
import { type Persisted, Raft, type Work } from '../src/raft/raft.ts';

const three = ['a', 'b', 'c'];

function make(id: Id, persisted: Partial<Persisted> = {}, members = three): Raft {
  const raft = new Raft({ id, members, random: () => 0, persisted: { hard: { term: 0, vote: null }, snapshot: null, entries: [], ...persisted } });
  raft.take();
  return raft;
}

const sent = (work: Work, to: Id): Message[] => work.messages.filter((envelope) => envelope.to === to).map(({ message }) => message);

/** `voters` oylarıyla lider yapar. */
function elect(raft: Raft, voters: Id[]): Work {
  for (let i = 0; i < 10; i++) raft.tick();
  raft.take();
  for (const id of voters) raft.step(id, { type: 'voted', term: raft.term + 1, pre: true, granted: true });
  raft.take();
  for (const id of voters) raft.step(id, { type: 'voted', term: raft.term, pre: false, granted: true });
  assert.equal(raft.role, 'leader');
  return raft.take();
}

const vote = (term: number, lastIndex = 0, lastTerm = 0): Message => ({ type: 'vote', term, pre: false, lastIndex, lastTerm, transfer: false });

test('aynı dönemde ikinci adaya oy verilmez, yeniden başlasa da', () => {
  const raft = make('a');
  raft.step('b', vote(5));
  const work = raft.take();
  assert.deepEqual(work.save, { hard: { term: 5, vote: 'b' } });
  assert.deepEqual(sent(work, 'b'), [{ type: 'voted', term: 5, pre: false, granted: true }]);

  const again = make('a', { hard: work.save!.hard! });
  again.step('c', vote(5));
  assert.deepEqual(sent(again.take(), 'c'), [{ type: 'voted', term: 5, pre: false, granted: false }]);
});

test('dönemi önceden öğrenilmiş oy da diske yazılır', () => {
  const raft = make('a', { hard: { term: 5, vote: null } });
  raft.step('b', vote(5));
  assert.deepEqual(raft.take().save, { hard: { term: 5, vote: 'b' } });
});

test('günlüğü geride olana oy verilmez', () => {
  const entries: Entry[] = [{ term: 1 }, { term: 2 }];
  for (const [lastIndex, lastTerm, granted] of [[5, 1, false], [1, 2, false], [2, 2, true], [1, 3, true]] as const) {
    const raft = make('a', { hard: { term: 2, vote: null }, entries });
    raft.step('b', vote(4, lastIndex, lastTerm));
    assert.equal((sent(raft.take(), 'b')[0] as { granted: boolean }).granted, granted);
  }
});

test('eski dönemin girdisi çoğunlukta diye kesinleşmez (makaledeki şekil 8)', () => {
  const raft = make('a', { hard: { term: 3, vote: 'a' }, entries: [{ term: 1 }, { term: 2, command: 'eski' }] });
  elect(raft, ['b']);
  assert.equal(raft.term, 4);
  raft.step('b', { type: 'appended', term: 4, ok: true, index: 2, round: 0 });
  assert.equal(raft.commit, 0);
  raft.step('b', { type: 'appended', term: 4, ok: true, index: 3, round: 0 });
  assert.equal(raft.commit, 3);
});

test('okuma, lider olduğunu çoğunluğa sormadan yanıtlanmaz', () => {
  const raft = make('a');
  elect(raft, ['b']);
  raft.step('b', { type: 'appended', term: 1, ok: true, index: 1, round: 0 });
  raft.take();
  raft.read(7);
  const asked = raft.take();
  assert.deepEqual(asked.reads, []);
  const { round } = sent(asked, 'b')[0] as { round: number };
  raft.step('b', { type: 'appended', term: 1, ok: true, index: 1, round: round - 1 });
  assert.deepEqual(raft.take().reads, []);
  raft.step('b', { type: 'appended', term: 1, ok: true, index: 1, round });
  assert.deepEqual(raft.take().reads, [{ token: 7, index: 1 }]);
});

test('üyeler birer birer ve önceki değişiklik kesinleşince değişir', () => {
  const raft = make('a');
  elect(raft, ['b']);
  assert.equal(raft.changeMembers(['a', 'b', 'c', 'd']), null, 'kendi döneminden kesinleşmiş girdi yok');
  raft.step('b', { type: 'appended', term: 1, ok: true, index: 1, round: 0 });
  assert.equal(raft.changeMembers(['a', 'b', 'c', 'd', 'e']), null, 'iki üye birden');
  assert.deepEqual(raft.changeMembers(['a', 'b', 'c', 'd']), { index: 2, term: 1 });
  assert.equal(raft.quorum, 3, 'yeni üyeler hemen geçerli');
  assert.equal(raft.changeMembers(['a', 'b', 'c']), null, 'önceki kesinleşmedi');
  raft.step('b', { type: 'appended', term: 1, ok: true, index: 2, round: 0 });
  assert.equal(raft.commit, 1);
  raft.step('c', { type: 'appended', term: 1, ok: true, index: 2, round: 0 });
  assert.equal(raft.commit, 2);
  assert.notEqual(raft.changeMembers(['a', 'b', 'c']), null);
});

test('gecikmiş görüntü sonraki girdileri silmez', () => {
  const raft = make('a', { hard: { term: 1, vote: null }, entries: [{ term: 1 }, { term: 1, command: 'x' }, { term: 1, command: 'y' }] });
  raft.step('b', { type: 'snapshot', term: 1, snapshot: { index: 2, term: 1, members: three, data: '' }, round: 0 });
  assert.equal(raft.log.last, 3);
  assert.equal(raft.commit, 2);
  assert.equal(raft.take().restore, null);
});

test('kopan sunucu dönemi artırmaz, dönünce lideri düşürmez', () => {
  const raft = make('a', { hard: { term: 3, vote: null } });
  for (let i = 0; i < 200; i++) raft.tick();
  assert.equal(raft.term, 3);

  const follower = make('b', { hard: { term: 3, vote: null } });
  follower.step('c', { type: 'append', term: 3, prevIndex: 0, prevTerm: 0, entries: [], commit: 0, round: 0 });
  follower.take();
  follower.step('a', vote(9, 50, 8));
  assert.equal(follower.term, 3);
  assert.deepEqual(follower.take().messages, []);
});

test('çoğunluğu duymayan lider bırakır', () => {
  const raft = make('a');
  elect(raft, ['b']);
  for (let i = 0; i < 20; i++) raft.tick();
  assert.equal(raft.role, 'follower');
  assert.equal(raft.propose('x'), null);
});

test('ayrışan günlük dönem dönem geri alınır', () => {
  const long = Array.from({ length: 500 }, (): Entry => ({ term: 2 }));
  const follower = make('b', { hard: { term: 2, vote: null }, entries: [{ term: 1 }, ...long] });
  const leader = make('a', { hard: { term: 4, vote: null }, entries: [{ term: 1 }, ...Array.from({ length: 600 }, (): Entry => ({ term: 3 }))] });
  let work = elect(leader, ['c']);
  let trips = 0;
  while (follower.log.last !== leader.log.last) {
    assert.ok(++trips < 20, 'girdi girdi aranıyor');
    for (const message of sent(work, 'b')) follower.step('a', message);
    for (const { message } of follower.take().messages) leader.step('b', message);
    work = leader.take();
  }
  assert.equal(follower.log.termAt(300), 3);
});
