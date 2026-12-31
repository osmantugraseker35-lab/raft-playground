import type { Disk } from './disk.ts';
import { type Command, type Result, Store } from './kv.ts';
import type { Envelope, Id, Message } from './raft/messages.ts';
import { type Options, Raft, type Work } from './raft/raft.ts';
import { Storage } from './storage.ts';

export type Reply =
  | { kind: 'done'; result: Result }
  | { kind: 'value'; value: string | null }
  /** Bu sunucu lider değil; biliniyorsa liderin adı. */
  | { kind: 'elsewhere'; leader: Id | null }
  /** Liderlik istek sonuçlanmadan bitti. Uygulanmış da olabilir, aynı `seq` ile yinelenmeli. */
  | { kind: 'unknown' };

export interface ServerOptions extends Pick<Options, 'id' | 'members' | 'random' | 'electionTicks' | 'heartbeatTicks' | 'batch'> {
  disk: Disk;
  send: (envelope: Envelope) => void;
  /** Uygulanan her komuttan sonra; testler ve sayfa izler. */
  onApply?: (index: number, term: number, command: Command | null) => void;
  /** Son görüntüden beri bu kadar girdi birikince yenisi alınır. */
  snapshotEvery?: number;
}

type Waiting = { term: number; answer: (reply: Reply) => void };

/**
 * Tek sunucu: Raft, disk ve durum bir arada. Ağı ve saati dışarıdan alır; benzetimde de gerçekte de bu sınıf çalışır.
 * Girdiler birikir, `flush()` hepsini tek disk yazmasıyla işler.
 */
export class Server {
  readonly raft: Raft;
  readonly store = new Store();
  applied = 0;
  private readonly storage: Storage;
  private readonly options: ServerOptions;
  private readonly snapshotEvery: number;
  private writes = new Map<number, Waiting>();
  private reads = new Map<number, { key: string; answer: (reply: Reply) => void }>();
  private ready: { index: number; token: number }[] = [];
  private nextToken = 1;

  constructor(options: ServerOptions) {
    this.options = options;
    this.snapshotEvery = options.snapshotEvery ?? 10_000;
    this.storage = new Storage(options.disk);
    this.raft = new Raft({ ...options, persisted: this.storage.loaded });
    this.flush();
  }

  tick(): void {
    this.raft.tick();
  }

  receive(from: Id, message: Message): void {
    this.raft.step(from, message);
  }

  write(command: Command, answer: (reply: Reply) => void): void {
    const place = this.raft.propose(JSON.stringify(command));
    if (!place) return answer({ kind: 'elsewhere', leader: this.otherLeader });
    this.writes.set(place.index, { term: place.term, answer });
  }

  read(key: string, answer: (reply: Reply) => void): void {
    const token = this.nextToken++;
    if (!this.raft.read(token)) return answer({ kind: 'elsewhere', leader: this.otherLeader });
    this.reads.set(token, { key, answer });
  }

  changeMembers(members: Id[], answer: (reply: Reply) => void): void {
    const place = this.raft.changeMembers(members);
    if (!place) return answer({ kind: 'elsewhere', leader: this.otherLeader });
    this.writes.set(place.index, { term: place.term, answer });
  }

  /** Birikenleri diske yazar, sonra gönderir ve uygular. */
  flush(): void {
    const work = this.raft.take();
    if (work.save) this.storage.write(work.save);
    for (const envelope of work.messages) this.options.send(envelope);
    this.apply(work);
    if (this.raft.role !== 'leader') this.giveUp();
    if (this.applied - (this.raft.snapshot?.index ?? 0) >= this.snapshotEvery) {
      this.raft.compact(this.applied, this.store.save(), Math.floor(this.snapshotEvery / 10));
      const { save } = this.raft.take();
      if (save) this.storage.write(save);
    }
  }

  private apply(work: Work): void {
    if (work.restore) {
      this.store.load(work.restore.data);
      this.applied = work.restore.index;
    }
    for (const { index, entry } of work.committed) {
      const command = entry.command === undefined ? null : (JSON.parse(entry.command) as Command);
      const result = command ? this.store.apply(command) : { ok: true, previous: null };
      this.applied = index;
      this.options.onApply?.(index, entry.term, command);
      const waiting = this.writes.get(index);
      if (!waiting) continue;
      this.writes.delete(index);
      // Yerine başka liderin girdisi geldiyse bizimki silinmiştir.
      waiting.answer(waiting.term === entry.term ? { kind: 'done', result } : { kind: 'unknown' });
    }
    this.ready.push(...work.reads);
    this.ready = this.ready.filter(({ index, token }) => {
      if (index > this.applied) return true;
      const read = this.reads.get(token);
      this.reads.delete(token);
      read?.answer({ kind: 'value', value: this.store.get(read.key) });
      return false;
    });
  }

  private giveUp(): void {
    const answers = [...this.writes.values(), ...this.reads.values()].map(({ answer }) => answer);
    this.writes.clear();
    this.reads.clear();
    this.ready = [];
    for (const answer of answers) answer({ kind: 'unknown' });
  }

  private get otherLeader(): Id | null {
    return this.raft.leader === this.raft.id ? null : this.raft.leader;
  }
}
