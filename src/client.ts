import type { Result } from './kv.ts';
import type { Lang } from './lang.ts';

const ATTEMPT = 2000;
const pause = (time: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, time));

/**
 * Lideri bulur, yanıt gelmezse aynı isteği aynı sırayla başka sunucuya yineler; istek en çok bir kez uygulanır.
 * Yazmalar birbirini bekler, aynı anda yazmak için ayrı `Client` kullanılır.
 */
export class Client {
  private readonly servers: string[];
  private readonly patience: number;
  private readonly name = crypto.randomUUID();
  private target: string;
  private readonly lang: Lang;
  private seq = 0;
  private last: Promise<unknown> = Promise.resolve();

  /** `patience`: küme yanıt vermezse vazgeçmeden önce beklenecek süre, milisaniye. `lang`: hata yazılarının dili. */
  constructor(servers: string[], patience = 15_000, lang: Lang = 'en') {
    if (servers.length === 0) throw new Error(lang === 'tr' ? 'en az bir sunucu adresi gerekir' : 'at least one server address is needed');
    this.lang = lang;
    this.servers = servers;
    this.patience = patience;
    this.target = servers[Math.floor(Math.random() * servers.length)]!;
  }

  async get(key: string): Promise<string | null> {
    const { status, body } = await this.ask('GET', `/k/${encodeURIComponent(key)}`);
    return status === 404 ? null : (body.deger as string);
  }

  put(key: string, value: string): Promise<Result> {
    return this.write('PUT', `/k/${encodeURIComponent(key)}`, value);
  }

  delete(key: string): Promise<Result> {
    return this.write('DELETE', `/k/${encodeURIComponent(key)}`);
  }

  /** Değer `expected` ise yazar. `null`: anahtar yoksa. */
  cas(key: string, expected: string | null, value: string): Promise<Result> {
    const query = expected === null ? 'yoksa' : `beklenen=${encodeURIComponent(expected)}`;
    return this.write('PUT', `/k/${encodeURIComponent(key)}?${query}`, value);
  }

  async changeMembers(members: string[]): Promise<void> {
    await this.ask('PUT', '/uyeler', members.join(','));
  }

  private write(method: string, path: string, value?: string): Promise<Result> {
    const seq = ++this.seq;
    const result = this.last.then(async () => {
      const { body } = await this.ask(method, path, value, { 'x-istemci': this.name, 'x-sira': String(seq) });
      return { ok: body.tamam as boolean, previous: body.onceki as string | null };
    });
    this.last = result.catch(() => {});
    return result;
  }

  private async ask(
    method: string,
    path: string,
    value?: string,
    headers: Record<string, string> = {},
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const deadline = Date.now() + this.patience;
    let reason = '';
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`http://${this.target}${path}`, {
          method, headers: { ...headers, 'accept-language': this.lang }, redirect: 'manual', signal: AbortSignal.timeout(ATTEMPT), ...(value === undefined ? {} : { body: value }),
        });
        const body = (await response.json()) as Record<string, unknown>;
        if (response.status === 307) {
          this.target = body.lider as string;
          continue;
        }
        if (response.status < 500) {
          if (response.status >= 400 && 'hata' in body && response.status !== 404) throw new Rejected(String(body.hata));
          return { status: response.status, body };
        }
        reason = String(body.hata);
      } catch (error) {
        if (error instanceof Rejected) throw error;
        reason = `${this.target}: ${(error as Error).message}`;
      }
      const others = this.servers.filter((server) => server !== this.target);
      if (others.length > 0) this.target = others[Math.floor(Math.random() * others.length)]!;
      await pause(50 + Math.random() * 100);
    }
    throw new Error(`${this.lang === 'tr' ? 'küme yanıt vermedi' : 'the cluster did not answer'} (${reason})`);
  }
}

/** Yinelemekle düzelmeyecek yanıt. */
export class Rejected extends Error {}
