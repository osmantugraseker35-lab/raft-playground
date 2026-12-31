import type { Disk } from '../disk.ts';
import type { Random } from './random.ts';

export class PowerCut extends Error {}

interface File {
  data: Uint8Array;
  /** Elektrik kesilince kalacağı kesin olan kısım. */
  synced: Uint8Array;
}

type NameChange = { name: string; file: File | null };

/**
 * Bellekte tutulan disk. Elektrik kesilince `sync` edilmemiş yazmaların rastgele bir kısmı kaybolur; dosya
 * uzamış ama içeriği yazılmamış olabilir.
 */
export class SimDisk implements Disk {
  /** Bu kadar yazma işleminden sonra elektrik kesilir. */
  cutAfter = Infinity;
  private readonly random: Random;
  private names = new Map<string, File>();
  private durableNames = new Map<string, File>();
  private pendingNames: NameChange[] = [];

  constructor(random: Random) {
    this.random = random;
  }

  private step(): void {
    if (this.cutAfter-- <= 0) throw new PowerCut('elektrik kesildi');
  }

  private file(name: string): File {
    const file = this.names.get(name);
    if (!file) throw new Error(`dosya yok: ${name}`);
    return file;
  }

  private rename_(name: string, file: File | null): void {
    if (file) this.names.set(name, file);
    else this.names.delete(name);
    this.pendingNames.push({ name, file });
  }

  list(): string[] {
    return [...this.names.keys()];
  }

  read(name: string): Uint8Array {
    return this.file(name).data;
  }

  write(name: string, data: Uint8Array): void {
    this.step();
    this.rename_(name, { data: data.slice(), synced: new Uint8Array() });
  }

  append(name: string, data: Uint8Array): void {
    this.step();
    const file = this.file(name);
    const longer = new Uint8Array(file.data.length + data.length);
    longer.set(file.data);
    longer.set(data, file.data.length);
    file.data = longer;
  }

  truncate(name: string, length: number): void {
    this.step();
    const file = this.file(name);
    file.data = file.data.slice(0, length);
  }

  sync(name: string): void {
    this.step();
    const file = this.file(name);
    file.synced = file.data;
  }

  rename(from: string, to: string): void {
    this.step();
    const file = this.file(from);
    this.rename_(from, null);
    this.rename_(to, file);
  }

  remove(name: string): void {
    this.step();
    this.rename_(name, null);
  }

  syncNames(): void {
    this.step();
    for (const { name, file } of this.pendingNames) {
      if (file) this.durableNames.set(name, file);
      else this.durableNames.delete(name);
    }
    this.pendingNames = [];
  }

  /** Elektriği keser; disk bir sonraki açılışta görülecek hâline döner. */
  cut(): void {
    this.pendingNames.length = this.random.below(this.pendingNames.length + 1);
    this.cutAfter = Infinity;
    this.syncNames();
    this.names = new Map(this.durableNames);
    for (const file of new Set(this.names.values())) {
      const { data, synced } = file;
      if (data !== synced && data.length >= synced.length) {
        const kept = synced.length + this.random.below(data.length - synced.length + 1);
        const length = this.random.chance(0.3) ? data.length : kept;
        file.data = data.slice(0, length);
        file.data.fill(0, kept);
      }
      file.synced = file.data;
    }
  }
}
