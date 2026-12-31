import type { Command } from '../kv.ts';
import type { Id } from '../raft/messages.ts';
import type { Reply, Server } from '../server.ts';
import type { Operation } from './history.ts';
import type { Random } from './random.ts';
import type { World } from './world.ts';

/** Benzetimdeki istemci. Yanıt gelmezse aynı isteği aynı `seq` ile başka sunucuya yineler. */
export class Client {
  readonly name: string;
  readonly history: Operation[] = [];
  running = true;
  private readonly world: World;
  private readonly random: Random;
  private readonly keys: string[];
  private readonly pause: number;
  private target: Id;
  private seq = 0;

  constructor(name: string, world: World, random: Random, keys: string[], pause: number) {
    this.name = name;
    this.world = world;
    this.random = random;
    this.keys = keys;
    this.pause = pause;
    this.target = random.pick([...world.hosts.keys()]);
    world.after(random.between(0, pause), () => this.next());
  }

  private next(): void {
    if (!this.running) return;
    const key = this.random.pick(this.keys);
    const value = `${this.name}.${this.seq + 1}`;
    const kind = this.random.below(10);
    const input: Operation['input'] =
      kind < 4 ? { op: 'get' } : kind < 7 ? { op: 'put', value } : kind < 8 ? { op: 'delete' } : { op: 'cas', expected: this.guess(key), value };
    const operation: Operation = { client: this.name, key, start: this.world.now, end: Infinity, input };
    this.history.push(operation);
    if (input.op !== 'get') this.seq++;
    this.attempt(operation, this.seq);
  }

  /** Karşılaştırmalı yazmalar ara sıra tutsun diye son görülen değer beklenir. */
  private guess(key: string): string | null {
    const last = this.history.findLast((operation) => operation.key === key && operation.output);
    if (!last) return null;
    return 'value' in last.input && last.output!.ok ? last.input.value : last.output!.previous;
  }

  private attempt(operation: Operation, seq: number): void {
    let settled = false;
    const once = (run: () => void) => (): void => {
      if (settled) return;
      settled = true;
      run();
    };
    const retry = (leader: Id | null): void => {
      this.target = leader ?? this.random.pick([...this.world.hosts.keys()]);
      this.world.after(this.random.between(5, 40), () => this.attempt(operation, seq));
    };
    const wire = (run: () => void): void => {
      if (!this.random.chance(this.world.network.loss)) this.world.after(this.random.between(...this.world.network.delay), run);
    };
    const answer = (reply: Reply): void =>
      wire(
        once(() => {
          if (reply.kind === 'elsewhere') return retry(reply.leader);
          if (reply.kind === 'unknown') return retry(null);
          operation.end = this.world.now;
          operation.output = reply.kind === 'value' ? { ok: true, previous: reply.value } : reply.result;
          this.world.after(this.random.between(0, this.pause), () => this.next());
        }),
      );
    const { key, input } = operation;
    const work = (server: Server): void => {
      if (input.op === 'get') server.read(key, answer);
      else server.write({ client: this.name, seq, key, ...input } as Command, answer);
    };
    wire(() => this.world.act(this.target, work));
    this.world.after(this.random.between(300, 600), once(() => retry(null)));
  }
}
