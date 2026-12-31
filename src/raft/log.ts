import type { Entry, Snapshot } from './messages.ts';

/** Bellekteki günlük. Yerler 1'den başlar, `offset` ve öncesi görüntünün içindedir. */
export class Log {
  offset: number;
  offsetTerm: number;
  private entries: Entry[];

  constructor(snapshot: Snapshot | null, entries: Entry[]) {
    this.offset = snapshot?.index ?? 0;
    this.offsetTerm = snapshot?.term ?? 0;
    this.entries = entries.slice();
  }

  get last(): number {
    return this.offset + this.entries.length;
  }

  get lastTerm(): number {
    return this.entries.at(-1)?.term ?? this.offsetTerm;
  }

  at(index: number): Entry | undefined {
    return index > this.offset ? this.entries[index - this.offset - 1] : undefined;
  }

  /** Girdi yoksa ya da görüntünün içinde kaldıysa `undefined`. */
  termAt(index: number): number | undefined {
    return index === this.offset ? this.offsetTerm : this.at(index)?.term;
  }

  /** `from` dahil, `to` dahil değil. */
  slice(from: number, to: number = this.last + 1): Entry[] {
    return this.entries.slice(from - this.offset - 1, to - this.offset - 1);
  }

  push(entry: Entry): number {
    this.entries.push(entry);
    return this.last;
  }

  /** `index` ve sonrasını siler. */
  truncate(index: number): void {
    this.entries.length = index - this.offset - 1;
  }

  /** `index` ve öncesini bırakır. */
  compact(index: number): void {
    const term = this.termAt(index);
    if (term === undefined) throw new Error(`sıkıştırılacak yer günlükte yok: ${index}`);
    this.entries = this.slice(index + 1);
    this.offset = index;
    this.offsetTerm = term;
  }

  reset(snapshot: Snapshot): void {
    this.entries = [];
    this.offset = snapshot.index;
    this.offsetTerm = snapshot.term;
  }
}
