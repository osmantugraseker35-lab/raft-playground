import type { Id } from '../raft/messages.ts';
import type { Reply } from '../server.ts';
import { Random } from '../sim/random.ts';
import { World } from '../sim/world.ts';

export const NAMES: readonly Id[] = ['A', 'B', 'C', 'D', 'E'];

export interface Request {
  key: string;
  value: string;
  tries: number;
  started: number;
  /** Kesinleştiği an, beklerken `null`. */
  finished: number | null;
}

export interface Happening {
  at: number;
  text: string;
}

const ATTEMPT = 300;

/** Sayfadaki küme: benzetim, yazma istekleri ve olan bitenin dökümü. */
export class Cluster {
  readonly world: World;
  readonly requests: Request[] = [];
  readonly happenings: Happening[] = [];
  /** Dönemlerin liderleri, eskiden yeniye. */
  readonly reigns: { term: number; leader: Id }[] = [];
  private readonly random: Random;
  private known: Id = NAMES[0]!;
  private alive = new Set<Id>(NAMES);
  private written = 0;
  private counter = 0;

  constructor(seed: number) {
    this.random = new Random(seed);
    this.world = new World({ random: this.random, members: [...NAMES], network: { delay: [6, 13] }, snapshotEvery: 60 });
  }

  /** `first` verilirse ilk deneme o sunucuya gider. */
  write(key: string, value: string, first?: Id): void {
    const request: Request = { key, value, tries: 0, started: this.world.now, finished: null };
    this.requests.push(request);
    if (this.requests.length > 50) this.requests.shift();
    if (first) this.known = first;
    this.attempt(request, `sayfa-${++this.written}`);
  }

  writeNext(): void {
    this.counter++;
    this.write('xyz'[this.counter % 3]!, String(this.counter));
  }

  private attempt(request: Request, client: string): void {
    request.tries++;
    let settled = false;
    const retry = (to: Id): void => {
      if (settled) return;
      settled = true;
      this.known = to;
      this.world.after(20, () => this.attempt(request, client));
    };
    const answer = (reply: Reply): void => {
      if (reply.kind === 'elsewhere') return retry(reply.leader ?? this.random.pick(NAMES));
      if (reply.kind !== 'done') return retry(this.random.pick(NAMES));
      settled = true;
      request.finished ??= this.world.now;
    };
    const { key, value } = request;
    this.world.act(this.known, (server) => server.write({ client, seq: 1, op: 'put', key, value }, answer));
    this.world.after(ATTEMPT, () => retry(this.random.pick(NAMES)));
  }

  isCut(a: Id, b: Id): boolean {
    return this.world.cuts.has(`${a}>${b}`);
  }

  toggleLink(a: Id, b: Id): void {
    const cut = this.isCut(a, b);
    for (const name of [`${a}>${b}`, `${b}>${a}`]) {
      if (cut) this.world.cuts.delete(name);
      else this.world.cuts.add(name);
    }
    this.tell(`${a}–${b} hattı ${cut ? 'bağlandı' : 'kesildi'}`);
  }

  toggleServer(id: Id): void {
    if (this.world.hosts.get(id)!.server) this.world.crash(id);
    else this.world.start(id);
  }

  crashLeader(): void {
    const { leader } = this.world;
    if (leader) this.world.crash(leader);
  }

  isolateLeader(): void {
    const { leader } = this.world;
    if (!leader) return;
    const few = [leader, this.random.pick(NAMES.filter((id) => id !== leader))];
    this.world.partition([few, NAMES.filter((id) => !few.includes(id))]);
    this.tell(`${few.join(' ve ')} öbür üçünden koptu`);
    for (let i = 0; i < 3; i++) {
      this.counter++;
      this.write('xyz'[this.counter % 3]!, String(this.counter), leader);
    }
  }

  crashThree(): void {
    const running = NAMES.filter((id) => this.world.hosts.get(id)!.server);
    for (let i = running.length; i > 2; i--) this.world.crash(running.splice(this.random.below(i), 1)[0]!);
  }

  repair(): void {
    if (this.world.cuts.size > 0) this.tell('bütün hatlar bağlandı');
    this.world.heal();
    for (const id of NAMES) this.world.start(id);
  }

  /** `time` kadar ilerler, o arada değişenleri döküme yazar. */
  run(time: number): void {
    this.world.runUntil(this.world.now + time);
    this.observe();
  }

  /** Bir sonraki ileti yerine varana kadar ilerler. */
  step(): void {
    const { counts } = this.world;
    const before = counts.delivered + counts.lost;
    while (counts.delivered + counts.lost === before && this.world.nextAt < Infinity) this.world.runUntil(this.world.nextAt);
    this.observe();
  }

  private observe(): void {
    for (const id of NAMES) {
      const { server } = this.world.hosts.get(id)!;
      if (this.alive.has(id) !== (server !== null)) {
        this.tell(`${id} ${server ? 'açıldı, günlüğünü diskten okudu' : 'kapandı'}`);
        if (server) this.alive.add(id);
        else this.alive.delete(id);
      }
      if (server?.raft.role === 'leader' && server.raft.term > (this.reigns.at(-1)?.term ?? 0)) {
        this.reigns.push({ term: server.raft.term, leader: id });
        this.tell(`${id} lider seçildi, ${server.raft.term}. dönem`);
      }
    }
  }

  private tell(text: string): void {
    this.happenings.push({ at: this.world.now, text });
    if (this.happenings.length > 60) this.happenings.shift();
  }
}
