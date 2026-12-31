import { closeSync, fdatasyncSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, truncateSync, writeFileSync, writeSync } from 'node:fs';
import { join } from 'node:path';

import type { Disk } from './disk.ts';

export class NodeDisk implements Disk {
  private readonly folder: string;
  private open: { name: string; descriptor: number } | null = null;

  constructor(folder: string) {
    mkdirSync(folder, { recursive: true });
    this.folder = folder;
  }

  private path(name: string): string {
    return join(this.folder, name);
  }

  /** Hep aynı dosyaya yazıldığı için tanıtıcısı açık tutulur. */
  private descriptor(name: string): number {
    if (this.open?.name !== name) {
      this.close();
      this.open = { name, descriptor: openSync(this.path(name), 'a') };
    }
    return this.open!.descriptor;
  }

  close(): void {
    if (this.open) closeSync(this.open.descriptor);
    this.open = null;
  }

  list(): string[] {
    return readdirSync(this.folder);
  }

  read(name: string): Uint8Array {
    return readFileSync(this.path(name));
  }

  write(name: string, data: Uint8Array): void {
    writeFileSync(this.path(name), data);
  }

  append(name: string, data: Uint8Array): void {
    const descriptor = this.descriptor(name);
    for (let at = 0; at < data.length; ) at += writeSync(descriptor, data, at);
  }

  truncate(name: string, length: number): void {
    truncateSync(this.path(name), length);
  }

  sync(name: string): void {
    fdatasyncSync(this.descriptor(name));
  }

  rename(from: string, to: string): void {
    // Windows açık dosyanın adını değiştirmez.
    this.close();
    renameSync(this.path(from), this.path(to));
  }

  remove(name: string): void {
    if (this.open?.name === name) this.close();
    rmSync(this.path(name));
  }

  syncNames(): void {
    // Windows'ta klasör açılıp eşitlenemez, NTFS ad değişikliğini kendi günlüğüne yazar.
    if (process.platform === 'win32') return;
    const descriptor = openSync(this.folder, 'r');
    fsyncSync(descriptor);
    closeSync(descriptor);
  }
}
