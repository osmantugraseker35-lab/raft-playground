import type { Command } from '../kv.ts';
import type { Envelope, Id, Message } from '../raft/messages.ts';
import { Server } from '../server.ts';
import { PowerCut, SimDisk } from './disk.ts';
import type { Random } from './random.ts';

export interface Network {
  /** Milisaniye. */
  delay: [low: number, high: number];
  loss: number;
  duplicate: number;
}

export interface WorldOptions {
  random: Random;
  members: Id[];
  network?: Partial<Network>;
  tickEvery?: number;
  snapshotEvery?: number;
}

interface Host {
  disk: SimDisk;
  /** Kapalıyken `null`. */
  server: Server | null;
  /** Her açılışta artar; eski açılışın olayları yok sayılır. */
  boot: number;
  /** Bu ana kadar donuk: süreç yaşıyor ama işlemci alamıyor. */
  frozenUntil: number;
}

export interface Flight {
  from: Id;
  to: Id;
  message: Message;
  sent: number;
  arrives: number;
}

export interface Applied {
  term: number;
  command: Command | null;
}

/** Güvenlik koşullarından biri bozuldu. */
export class Violation extends Error {}

/**
 * Sunucuları, ağı ve saati tek iş parçacığında canlandırır. Zaman olaydan olaya atlar; aynı tohum aynı koşuyu verir.
 */
export class World {
  now = 0;
  readonly hosts = new Map<Id, Host>();
  readonly network: Network;
  /** Yoldaki sunucu iletileri, sayfada çizmek için. */
  readonly flights = new Set<Flight>();
  /** `a>b` biçiminde kesik yönler. */
  readonly cuts = new Set<string>();
  readonly counts = { delivered: 0, lost: 0, crashes: 0, elections: 0, snapshots: 0 };
  private readonly random: Random;
  private readonly options: WorldOptions;
  private queue: { at: number; order: number; run: () => void }[] = [];
  private order = 0;
  private leaders = new Map<number, Id>();
  /** Her yerde uygulanan ilk komut; öbür sunucular aynısını uygulamalı. */
  private history: Applied[] = [];

  constructor(options: WorldOptions) {
    this.options = options;
    this.random = options.random;
    this.network = { delay: [1, 8], loss: 0, duplicate: 0, ...options.network };
    for (const id of options.members) this.add(id);
  }

  /** Kapalı bir sunucu ekler ve açar. */
  add(id: Id): void {
    this.hosts.set(id, { disk: new SimDisk(this.random), server: null, boot: 0, frozenUntil: 0 });
    this.start(id);
  }

  after(delay: number, run: () => void): void {
    const event = { at: this.now + delay, order: this.order++, run };
    // İkili yığın
    let i = this.queue.push(event) - 1;
    while (i > 0) {
      const parent = (i - 1) >> 1;
      if (this.earlier(this.queue[parent]!, event)) break;
      this.queue[i] = this.queue[parent]!;
      i = parent;
    }
    this.queue[i] = event;
  }

  private earlier(a: { at: number; order: number }, b: { at: number; order: number }): boolean {
    return a.at < b.at || (a.at === b.at && a.order < b.order);
  }

  private pop(): { at: number; run: () => void } | undefined {
    const first = this.queue[0];
    const last = this.queue.pop();
    if (!first || !last || this.queue.length === 0) return first;
    let i = 0;
    for (;;) {
      let child = 2 * i + 1;
      if (child >= this.queue.length) break;
      if (child + 1 < this.queue.length && this.earlier(this.queue[child + 1]!, this.queue[child]!)) child++;
      if (this.earlier(last, this.queue[child]!)) break;
      this.queue[i] = this.queue[child]!;
      i = child;
    }
    this.queue[i] = last;
    return first;
  }

  runUntil(time: number): void {
    while (this.queue.length > 0 && this.queue[0]!.at <= time) {
      const event = this.pop()!;
      this.now = event.at;
      event.run();
    }
    this.now = Math.max(this.now, time);
  }

  /** Sıradaki olayın zamanı. */
  get nextAt(): number {
    return this.queue[0]?.at ?? Infinity;
  }

  /** Uygulanmış girdiler, sırasıyla. İlk girdinin yeri 1. */
  get applied(): readonly Applied[] {
    return this.history;
  }

  start(id: Id): void {
    const host = this.hosts.get(id)!;
    if (host.server) return;
    const boot = ++host.boot;
    this.guard(id, () => {
      host.server = new Server({
        id,
        members: this.options.members.includes(id) ? this.options.members : [],
        random: this.random.next,
        disk: host.disk,
        send: (envelope) => this.send(id, envelope),
        onApply: (index, term, command) => this.check(id, index, term, command),
        snapshotEvery: this.options.snapshotEvery ?? 10_000,
      });
    });
    const tick = (): void => {
      if (host.boot !== boot || !host.server) return;
      if (host.frozenUntil <= this.now) this.act(id, (server) => server.tick());
      // Hiçbir saat öbürüyle tam aynı hızda değildir.
      this.after((this.options.tickEvery ?? 10) * this.random.between(0.9, 1.1), tick);
    };
    this.after(this.random.between(0, 10), tick);
  }

  crash(id: Id): void {
    const host = this.hosts.get(id)!;
    if (!host.server) return;
    host.server = null;
    host.boot++;
    host.frozenUntil = 0;
    host.disk.cut();
    this.counts.crashes++;
  }

  /** Sunucuyu dondurur. Uyanınca geçen süreyi bilmez, bekleyen iletileri sırayla işler. */
  freeze(id: Id, time: number): void {
    this.hosts.get(id)!.frozenUntil = this.now + time;
  }

  /** Sunucuya bir iş yaptırır ve birikenleri işletir. Sunucu kapalıysa ya da iş sırasında kapanırsa `false`. */
  act(id: Id, work: (server: Server) => void): boolean {
    const host = this.hosts.get(id)!;
    if (!host.server) return false;
    if (host.frozenUntil > this.now) {
      const { boot } = host;
      this.after(host.frozenUntil - this.now, () => {
        if (host.boot === boot) this.act(id, work);
      });
      return true;
    }
    const { server } = host;
    const { role, snapshot } = server.raft;
    const alive = this.guard(id, () => {
      work(server);
      server.flush();
    });
    if (server.raft.role === 'leader' && role !== 'leader') {
      this.counts.elections++;
      const { term } = server.raft;
      const other = this.leaders.get(term);
      if (other !== undefined && other !== id) throw new Violation(`${term}. dönemde iki lider: ${other} ve ${id}`);
      this.leaders.set(term, id);
    }
    if (server.raft.snapshot !== snapshot) this.counts.snapshots++;
    return alive;
  }

  private guard(id: Id, work: () => void): boolean {
    try {
      work();
      return true;
    } catch (error) {
      if (!(error instanceof PowerCut)) throw error;
      const host = this.hosts.get(id)!;
      host.server = null;
      host.boot++;
      host.disk.cut();
      this.counts.crashes++;
      return false;
    }
  }

  connected(from: Id, to: Id): boolean {
    return !this.cuts.has(`${from}>${to}`);
  }

  /** Aynı gruptakiler birbirini duyar, gruplar arası kesilir. */
  partition(groups: Id[][]): void {
    this.cuts.clear();
    const groupOf = (id: Id): number => groups.findIndex((group) => group.includes(id));
    for (const a of this.hosts.keys()) for (const b of this.hosts.keys()) if (groupOf(a) !== groupOf(b)) this.cuts.add(`${a}>${b}`);
  }

  heal(): void {
    this.cuts.clear();
  }

  private send(from: Id, { to, message }: Envelope): void {
    const copies = this.random.chance(this.network.duplicate) ? 2 : 1;
    for (let i = 0; i < copies; i++) {
      if (this.random.chance(this.network.loss)) {
        this.counts.lost++;
        continue;
      }
      const delay = this.random.between(...this.network.delay);
      const flight: Flight = { from, to, message: structuredClone(message), sent: this.now, arrives: this.now + delay };
      this.flights.add(flight);
      this.after(delay, () => {
        this.flights.delete(flight);
        if (!this.connected(from, to) || !this.hosts.has(to)) {
          this.counts.lost++;
        } else if (this.act(to, (server) => server.receive(from, flight.message))) {
          this.counts.delivered++;
        }
      });
    }
  }

  private check(id: Id, index: number, term: number, command: Command | null): void {
    const known = this.history[index];
    if (known === undefined) {
      this.history[index] = { term, command };
      return;
    }
    const [now, before] = [JSON.stringify([term, command]), JSON.stringify([known.term, known.command])];
    if (now !== before) throw new Violation(`${index}. girdi ${id} üzerinde ${now}, daha önce ${before} uygulanmıştı`);
  }

  get leader(): Id | null {
    let best: Server | null = null;
    for (const { server } of this.hosts.values()) {
      if (server?.raft.role === 'leader' && (!best || server.raft.term > best.raft.term)) best = server;
    }
    return best?.raft.id ?? null;
  }
}
