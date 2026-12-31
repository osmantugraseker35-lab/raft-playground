/** Günlüğün istediği kadar dosya sistemi. Gerçeği `node-disk.ts`, elektriği kesileni `sim/disk.ts`. */
export interface Disk {
  list(): string[];
  read(name: string): Uint8Array;
  /** Dosyayı baştan yazar. */
  write(name: string, data: Uint8Array): void;
  append(name: string, data: Uint8Array): void;
  truncate(name: string, length: number): void;
  /** Dosyanın içeriğini kalıcı yapar. */
  sync(name: string): void;
  rename(from: string, to: string): void;
  remove(name: string): void;
  /** Dosya adlarındaki değişiklikleri kalıcı yapar. */
  syncNames(): void;
}
