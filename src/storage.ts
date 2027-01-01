import { crc32 } from './crc32.ts';
import type { Disk } from './disk.ts';
import type { HardState, Persisted, Save } from './raft/raft.ts';

/** Kayıt başı: gövde uzunluğu, gövdenin özeti, ilk sekiz baytın özeti. */
const HEADER = 12;
const NAME = /^gunluk-(\d{10})$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

export class CorruptLog extends Error {
  readonly file: string;
  readonly at: number;
  /** Kaydın başı mı gövdesi mi bozuk. */
  readonly header: boolean;

  constructor(file: string, at: number, header: boolean) {
    super(`${file}: ${at}. bayttaki ${header ? 'kayıt başı' : 'kayıt'} bozuk`);
    this.file = file;
    this.at = at;
    this.header = header;
  }
}

function frame(save: Save): Uint8Array {
  const body = encoder.encode(JSON.stringify(save));
  const record = new Uint8Array(HEADER + body.length);
  const view = new DataView(record.buffer);
  view.setUint32(0, body.length);
  view.setUint32(4, crc32(body));
  view.setUint32(8, crc32(record.subarray(0, 8)));
  record.set(body, HEADER);
  return record;
}

/**
 * Kayıtları okur ve sağlam kısmın boyunu verir. Yarım kalmış son kayıt hiç onaylanmamıştır, atılır.
 * Ortadaki bozukluk ise onaylanmış veriyi kaybetmek demektir; sunucu sessizce devam etmek yerine açılmaz.
 */
function parse(name: string, bytes: Uint8Array): { saves: Save[]; length: number } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const saves: Save[] = [];
  let at = 0;
  while (at < bytes.length) {
    if (at + HEADER > bytes.length) break;
    const header = bytes.subarray(at, at + 8);
    if (view.getUint32(at + 8) !== crc32(header)) {
      // Dosya uzayıp içeriği yazılamadan elektrik giderse yazılmayan yerde sıfırlar kalır.
      if (bytes.subarray(at + HEADER).every((byte) => byte === 0)) break;
      throw new CorruptLog(name, at, true);
    }
    const end = at + HEADER + view.getUint32(at);
    if (end > bytes.length) break;
    const body = bytes.subarray(at + HEADER, end);
    if (view.getUint32(at + 4) !== crc32(body)) {
      if (end === bytes.length) break;
      throw new CorruptLog(name, at, false);
    }
    saves.push(JSON.parse(decoder.decode(body)) as Save);
    at = end;
  }
  return { saves, length: at };
}

function apply(state: Persisted, save: Save): void {
  if (save.hard) state.hard = save.hard;
  if (save.snapshot) state.snapshot = save.snapshot;
  if (save.from !== undefined) {
    const kept = save.snapshot ? 0 : save.from - 1 - (state.snapshot?.index ?? 0);
    state.entries.length = kept;
    state.entries.push(...(save.entries ?? []));
  }
}

/**
 * Sona eklenen günlük. Yeni görüntü gelince günlük, görüntü ve kalan girdilerle yeni bir dosyada baştan başlar;
 * eski dosya ancak yenisi kalıcı olduktan sonra silinir.
 */
export class Storage {
  /** Açılışta diskte bulunan. İlk açılışta `null`. */
  readonly loaded: Persisted | null;
  private readonly disk: Disk;
  private generation = 0;
  private hard: HardState = { term: 0, vote: null };
  /** Şimdiki dosyanın boyu. */
  size = 0;

  constructor(disk: Disk) {
    this.disk = disk;
    const found = disk.list().flatMap((name) => NAME.exec(name)?.[1] ?? []).map(Number).sort((a, b) => b - a);
    for (const name of disk.list()) if (name.endsWith('.yeni')) disk.remove(name);
    this.loaded = null;
    if (found.length === 0) return;

    this.generation = found[0]!;
    const { saves, length } = parse(this.name, disk.read(this.name));
    const state: Persisted = { hard: this.hard, snapshot: null, entries: [] };
    for (const save of saves) apply(state, save);
    this.hard = state.hard;
    this.loaded = saves.length > 0 ? state : null;
    this.size = length;
    disk.truncate(this.name, length);
    disk.sync(this.name);
    for (const old of found.slice(1)) disk.remove(this.nameOf(old));
    disk.syncNames();
  }

  /** Döndüğünde `save` kalıcıdır. */
  write(save: Save): void {
    this.hard = save.hard ?? this.hard;
    if (save.snapshot || this.generation === 0) return this.restart({ ...save, hard: this.hard });
    const record = frame(save);
    this.disk.append(this.name, record);
    this.disk.sync(this.name);
    this.size += record.length;
  }

  private restart(save: Save): void {
    const old = this.generation;
    const record = frame(save);
    this.generation++;
    this.disk.write(`${this.name}.yeni`, record);
    this.disk.sync(`${this.name}.yeni`);
    this.disk.rename(`${this.name}.yeni`, this.name);
    this.disk.syncNames();
    if (old > 0) this.disk.remove(this.nameOf(old));
    this.size = record.length;
  }

  private get name(): string {
    return this.nameOf(this.generation);
  }

  private nameOf(generation: number): string {
    return `gunluk-${String(generation).padStart(10, '0')}`;
  }
}
