/** `client` ve `seq` aynı isteğin iki kez uygulanmasını önler: yanıtı kaybolan istek güvenle yinelenir. */
export type Command = { client: string; seq: number } & (
  | { op: 'put'; key: string; value: string }
  | { op: 'delete'; key: string }
  /** `expected` `null` ise anahtar yokken yazar. */
  | { op: 'cas'; key: string; expected: string | null; value: string }
);

export interface Result {
  ok: boolean;
  /** İşlemden önceki değer. */
  previous: string | null;
}

/** Bundan çok istemci görülürse en uzun süredir yazmayanın kaydı unutulur. */
const SESSIONS = 10_000;

/** Kesinleşen komutları sırayla uygulayan durum. Aynı komutlar her sunucuda aynı durumu verir. */
export class Store {
  private values = new Map<string, string>();
  private sessions = new Map<string, { seq: number; result: Result }>();

  apply(command: Command): Result {
    const session = this.sessions.get(command.client);
    if (session && command.seq <= session.seq) return session.result;
    const result = this.execute(command);
    this.sessions.delete(command.client);
    this.sessions.set(command.client, { seq: command.seq, result });
    if (this.sessions.size > SESSIONS) this.sessions.delete(this.sessions.keys().next().value!);
    return result;
  }

  get(key: string): string | null {
    return this.values.get(key) ?? null;
  }

  get size(): number {
    return this.values.size;
  }

  entriesFrom(prefix: string): [string, string][] {
    return [...this.values].filter(([key]) => key.startsWith(prefix)).sort(([a], [b]) => (a < b ? -1 : 1));
  }

  save(): string {
    return JSON.stringify({ values: [...this.values], sessions: [...this.sessions] });
  }

  load(data: string): void {
    const { values, sessions } = JSON.parse(data);
    this.values = new Map(values);
    this.sessions = new Map(sessions);
  }

  private execute(command: Command): Result {
    const previous = this.get(command.key);
    switch (command.op) {
      case 'put':
        this.values.set(command.key, command.value);
        return { ok: true, previous };
      case 'delete':
        this.values.delete(command.key);
        return { ok: previous !== null, previous };
      case 'cas':
        if (previous !== command.expected) return { ok: false, previous };
        this.values.set(command.key, command.value);
        return { ok: true, previous };
    }
  }
}
