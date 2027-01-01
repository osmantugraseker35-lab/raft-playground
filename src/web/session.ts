import type { Id } from '../raft/messages.ts';
import { Cluster, NAMES } from './cluster.ts';
import { t } from './metin.ts';

/** Kümeye dışarıdan yapılanlar. Gerisini tohum belirler. */
export type Action =
  | { do: 'write'; key: string; value: string }
  | { do: 'write-next' }
  | { do: 'link'; a: Id; b: Id }
  | { do: 'server'; id: Id }
  | { do: 'loss'; percent: number }
  | { do: 'crash-leader' | 'isolate-leader' | 'crash-three' | 'repair' };

export interface Scenario {
  seed: number;
  /** Kaydın sonu, benzetim saatiyle ms. */
  end: number;
  actions: { at: number; action: Action }[];
}

/** Baştan oynatılırken bu aralıklarla bakılır, dökümdeki saatler kaymasın. */
const GRAIN = 5;

/** Yapılanların kaydını tutan küme. Aynı kayıt hep aynı şeyi yaşar, bu yüzden istenen ana dönülebilir. */
export class Session {
  cluster: Cluster;
  private scenario: Scenario;
  /** Sırası gelmemiş ilk kayıt. */
  private next = 0;

  constructor(scenario: Scenario) {
    this.scenario = structuredClone(scenario);
    this.cluster = new Cluster(scenario.seed);
  }

  static fresh(seed: number): Session {
    return new Session({ seed, end: 0, actions: [] });
  }

  /** Kaydı `at` anına kadar oynatıp oradan sürdürür. */
  static resume(scenario: Scenario, at: number): Session {
    const session = new Session(scenario);
    session.seek(at);
    return session;
  }

  get now(): number {
    return this.cluster.world.now;
  }

  get end(): number {
    return this.scenario.end;
  }

  /** Kaydın içindeyken yeni yazma eklenmez, olanlar yeniden oynar. */
  get replaying(): boolean {
    return this.now < this.end;
  }

  get saved(): Scenario {
    return structuredClone(this.scenario);
  }

  /** Geçmişte bir şey yapılınca sonrası silinir, oradan yeni bir kol başlar. */
  act(action: Action): void {
    this.scenario.actions.length = this.next;
    this.scenario.actions.push({ at: this.now, action });
    this.scenario.end = this.now;
    this.next++;
    this.apply(action);
    this.cluster.run(0);
  }

  run(time: number): void {
    this.reach(this.now + time);
  }

  step(): void {
    const following = this.scenario.actions[this.next];
    if (following && following.at <= this.cluster.world.nextAt) this.reach(following.at);
    else this.cluster.step();
    this.scenario.end = Math.max(this.end, this.now);
  }

  seek(time: number): void {
    if (time < this.now) {
      this.cluster = new Cluster(this.scenario.seed);
      this.next = 0;
    }
    this.reach(Math.min(time, this.end));
  }

  private reach(target: number): void {
    for (;;) {
      const following = this.scenario.actions[this.next];
      const stop = following && following.at <= target ? following.at : target;
      while (this.now < stop) this.cluster.run(Math.min(GRAIN, stop - this.now));
      if (stop !== following?.at) break;
      this.next++;
      this.apply(following.action);
      this.cluster.run(0);
    }
    this.scenario.end = Math.max(this.end, this.now);
  }

  private apply(action: Action): void {
    const { cluster } = this;
    switch (action.do) {
      case 'write':
        return cluster.write(action.key, action.value);
      case 'write-next':
        return cluster.writeNext();
      case 'link':
        return cluster.toggleLink(action.a, action.b);
      case 'server':
        return cluster.toggleServer(action.id);
      case 'loss':
        cluster.world.network.loss = action.percent / 100;
        return;
      case 'crash-leader':
        return cluster.crashLeader();
      case 'isolate-leader':
        return cluster.isolateLeader();
      case 'crash-three':
        return cluster.crashThree();
      case 'repair':
        return cluster.repair();
    }
  }
}

const KINDS = new Set(['write', 'write-next', 'link', 'server', 'loss', 'crash-leader', 'isolate-leader', 'crash-three', 'repair']);

/** Dosyadan okunan senaryo. Bozuksa nedenini söyler. */
export function readScenario(text: string): Scenario {
  let value: Scenario;
  try {
    value = JSON.parse(text) as Scenario;
  } catch {
    throw new Error(t.notScenario);
  }
  const known = (id: unknown): boolean => NAMES.includes(id as Id);
  const fine = Number.isFinite(value?.seed) && Number.isFinite(value.end) && value.end >= 0 && Array.isArray(value.actions) && value.actions.every(({ at, action }, i, all) => {
    if (!Number.isFinite(at) || at < (all[i - 1]?.at ?? 0) || at > value.end || !KINDS.has(action?.do)) return false;
    if (action.do === 'link') return known(action.a) && known(action.b) && action.a !== action.b;
    if (action.do === 'server') return known(action.id);
    if (action.do === 'loss') return action.percent >= 0 && action.percent <= 100;
    return action.do !== 'write' || (typeof action.key === 'string' && typeof action.value === 'string');
  });
  if (!fine) throw new Error(t.broken);
  return value;
}
