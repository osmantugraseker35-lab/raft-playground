import type { Id } from '../raft/messages.ts';
import { Client } from './clients.ts';
import { linearizable } from './history.ts';
import { Random } from './random.ts';
import { Violation, World } from './world.ts';

export interface Outcome {
  operations: number;
  counts: World['counts'];
}

const NAMES = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];

/** Bir tohumun bütün koşusu: arızalar, istemciler, sonra iyileşme ve denetim. Bir koşul bozulursa hata fırlatır. */
export function chaos(seed: number, duration = 20_000): Outcome {
  const random = new Random(seed);
  const members = NAMES.slice(0, random.pick([3, 3, 5]));
  const world = new World({
    random,
    members,
    snapshotEvery: random.pick([10, 40, 10_000]),
    network: { delay: [1, random.pick([8, 30, 120])], loss: random.pick([0, 0.02, 0.15]), duplicate: random.pick([0, 0.05]) },
  });
  const keys = ['x', 'y', 'z'];
  const clients = Array.from({ length: 5 }, (_, i) => new Client(`i${i}`, world, random, keys, random.pick([5, 60])));

  const all = (): Id[] => [...world.hosts.keys()];
  const trouble = (): void => {
    if (world.now >= duration) return;
    const id = random.chance(0.4) ? (world.leader ?? random.pick(all())) : random.pick(all());
    switch (random.below(11)) {
      case 0:
      case 1:
        world.crash(id);
        world.after(random.between(0, 1500), () => world.start(id));
        break;
      case 2:
        // Disk yazmasının ortasında
        world.hosts.get(id)!.disk.cutAfter = random.below(8);
        world.after(random.between(200, 1500), () => world.start(id));
        break;
      case 3: {
        const side = all().filter(() => random.chance(0.5));
        world.partition([side, all().filter((other) => !side.includes(other))]);
        break;
      }
      case 4:
        // Tek yönlü kopukluk
        world.cuts.add(`${id}>${random.pick(all())}`);
        break;
      case 5:
        world.heal();
        break;
      case 6:
        for (const each of all()) world.crash(each);
        for (const each of all()) world.after(random.between(0, 500), () => world.start(each));
        break;
      case 7: {
        const leader = world.leader;
        if (leader) world.act(leader, (server) => server.raft.transfer(random.pick(server.raft.members)));
        break;
      }
      case 8: {
        const leader = world.leader;
        if (!leader) break;
        const now = world.hosts.get(leader)!.server!.raft.members;
        const spare = NAMES.find((name) => !now.includes(name))!;
        const grow = now.length <= 3 || (now.length < 6 && random.chance(0.5));
        if (grow && !world.hosts.has(spare)) world.add(spare);
        const next = grow ? [...now, spare] : now.filter((name) => name !== random.pick(now));
        world.act(leader, (server) => server.changeMembers(next, () => {}));
        // Birincisi kesinleşmeden ikinci değişiklik geri çevrilmeli.
        const third = next.filter((name) => name !== leader).slice(1);
        if (random.chance(0.5)) world.act(leader, (server) => server.changeMembers([leader, ...third], () => {}));
        break;
      }
      default:
        world.freeze(id, random.between(50, 1500));
    }
    world.after(random.between(50, 1500), trouble);
  };
  world.after(500, trouble);
  world.runUntil(duration);

  // Arızalar bitince küme kendiliğinden toparlanmalı ve bekleyen her istek yanıt almalı.
  world.heal();
  world.network.loss = 0;
  world.network.delay = [1, 8];
  for (const id of all()) {
    world.freeze(id, 0);
    world.hosts.get(id)!.disk.cutAfter = Infinity;
    world.start(id);
  }
  for (const client of clients) client.running = false;
  world.runUntil(duration + 20_000);

  const operations = clients.flatMap((client) => client.history);
  const stuck = operations.filter(({ end }) => end === Infinity);
  if (stuck.length > 0) throw new Violation(`küme iyileşti ama ${stuck.length} istek yanıtsız: ${JSON.stringify(stuck[0])}`);
  for (const key of keys) {
    if (!linearizable(operations.filter((operation) => operation.key === key))) throw new Violation(`${key} geçmişi tek sıraya dizilemiyor`);
  }
  const leader = world.hosts.get(world.leader!)!.server!;
  for (const id of leader.raft.members) {
    const { store, applied } = world.hosts.get(id)!.server!;
    if (applied !== leader.applied || JSON.stringify(store.entriesFrom('')) !== JSON.stringify(leader.store.entriesFrom(''))) {
      throw new Violation(`${id} liderle aynı duruma gelmedi: ${applied}, lider ${leader.applied}`);
    }
  }
  return { operations: operations.length, counts: world.counts };
}
