import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Random } from '../src/sim/random.ts';
import { NAMES } from '../src/web/cluster.ts';
import { readScenario, Session, type Action } from '../src/web/session.ts';

const picture = ({ cluster }: Session) => ({
  now: cluster.world.now,
  applied: cluster.world.applied,
  cuts: [...cluster.world.cuts],
  requests: cluster.requests,
  reigns: cluster.reigns,
  servers: NAMES.map((id) => {
    const raft = cluster.world.hosts.get(id)!.server?.raft;
    return raft && [raft.role, raft.term, raft.commit, raft.log.last];
  }),
});

function play(seed: number): { session: Session; marks: { at: number; picture: unknown }[] } {
  const random = new Random(seed);
  const session = Session.fresh(seed);
  const marks: { at: number; picture: unknown }[] = [];
  const actions: Action[] = [
    { do: 'write', key: 'a', value: '1' }, { do: 'write-next' }, { do: 'link', a: 'A', b: 'C' }, { do: 'server', id: 'B' },
    { do: 'loss', percent: 20 }, { do: 'crash-leader' }, { do: 'isolate-leader' }, { do: 'crash-three' }, { do: 'repair' },
  ];
  for (let i = 0; i < 60; i++) {
    session.run(random.below(1000) / 7);
    if (random.below(3) === 0) session.act(random.pick(actions));
    if (random.below(10) === 0) session.step();
    // Aynı anda önce bakılıp sonra bir şey yapılabilir, işaret son hâli tutar.
    if (marks.at(-1)?.at === session.now) marks.pop();
    marks.push({ at: session.now, picture: structuredClone(picture(session)) });
  }
  return { session, marks };
}

test('geri dönülen an, ilk yaşandığı gibidir', () => {
  for (let seed = 1; seed <= 25; seed++) {
    const { session, marks } = play(seed);
    const reopened = new Session(readScenario(JSON.stringify(session.saved)));
    for (const { at, picture: seen } of [marks.at(-1)!, marks[30]!, marks[7]!, marks[45]!]) {
      session.seek(at);
      reopened.seek(at);
      assert.deepEqual(picture(session), seen, `tohum ${seed}, ${at}`);
      assert.deepEqual(picture(reopened), seen, `tohum ${seed}, ${at}, dosyadan`);
    }
  }
});

test('geçmişte bir şey yapılınca sonrası silinir', () => {
  const { session, marks } = play(3);
  session.seek(marks[20]!.at);
  assert.ok(session.replaying);
  session.act({ do: 'repair' });
  assert.equal(session.end, marks[20]!.at);
  assert.equal(session.saved.actions.at(-1)!.action.do, 'repair');
  assert.ok(!session.replaying);
});

test('bozuk dosya açılmaz', () => {
  for (const text of ['', '{}', '{"seed":1,"end":5,"actions":[{"at":9,"action":{"do":"repair"}}]}', '{"seed":1,"end":5,"actions":[{"at":1,"action":{"do":"server","id":"Z"}}]}']) assert.throws(() => readScenario(text), /kaydı değil/);
});

test('dil değişince küme kaldığı andan sürer', () => {
  const { session } = play(3);
  session.seek(session.end / 2);
  assert.deepEqual(picture(Session.resume(session.saved, session.now)), picture(session));
});
