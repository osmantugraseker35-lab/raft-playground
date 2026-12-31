/** Tek anahtar üzerinde bir işlem. Yanıtı hiç gelmediyse `end` sonsuzdur ve `output` bilinmez. */
export interface Operation {
  client: string;
  key: string;
  start: number;
  end: number;
  input: { op: 'get' } | { op: 'put'; value: string } | { op: 'delete' } | { op: 'cas'; expected: string | null; value: string };
  output?: { ok: boolean; previous: string | null };
}

/** İşlem `value` durumunda çalışsaydı ne olurdu? Gözlenen yanıtla uyuşmuyorsa `undefined`. */
function step(value: string | null, { input, output }: Operation): string | null | undefined {
  const ok = input.op === 'cas' ? value === input.expected : input.op === 'delete' ? value !== null : true;
  if (output && (output.previous !== value || output.ok !== ok)) return undefined;
  if (input.op === 'get' || !ok) return value;
  return input.op === 'delete' ? null : input.value;
}

/**
 * Doğrusallanabilirlik (linearizability): bütün işlemler, her biri kendi başlangıcı ile bitişi arasında bir anda
 * olmuş gibi tek sıraya dizilebiliyor mu? Wing ve Gong'un araması, denenmiş hâller hatırlanarak.
 */
export function linearizable(operations: Operation[]): boolean {
  type Event = { operation: number; end: boolean; previous: Event | null; next: Event | null; match: Event | null };
  const events = operations
    .flatMap(({ start, end }, operation) => [
      { at: start, operation, end: false },
      { at: end, operation, end: true },
    ])
    .sort((a, b) => a.at - b.at || Number(a.end) - Number(b.end));
  const head: Event = { operation: -1, end: false, previous: null, next: null, match: null };
  const starts: Event[] = [];
  let tail = head;
  for (const { operation, end } of events) {
    const event: Event = { operation, end, previous: tail, next: null, match: null };
    tail.next = event;
    tail = event;
    if (end) starts[operation]!.match = event;
    else starts[operation] = event;
  }

  const unlink = (event: Event): void => {
    event.previous!.next = event.next;
    if (event.next) event.next.previous = event.previous;
  };
  const relink = (event: Event): void => {
    event.previous!.next = event;
    if (event.next) event.next.previous = event;
  };

  const seen = new Set<string>();
  const placed: { event: Event; value: string | null }[] = [];
  let done = 0n;
  let left = operations.filter(({ end }) => end !== Infinity).length;
  let value: string | null = null;
  let event = head.next;
  while (left > 0) {
    if (event && !event.end) {
      const operation = operations[event.operation]!;
      const next = step(value, operation);
      const mark = 1n << BigInt(event.operation);
      const state = `${done | mark}:${next}`;
      if (next !== undefined && !seen.has(state)) {
        seen.add(state);
        placed.push({ event, value });
        done |= mark;
        value = next;
        if (operation.end !== Infinity) left--;
        unlink(event);
        unlink(event.match!);
        event = head.next;
      } else {
        event = event.next;
      }
      continue;
    }
    // Bitmiş bir işlem hâlâ yerleşmediyse son seçim yanlıştır.
    const last = placed.pop();
    if (!last) return false;
    ({ value } = last);
    done ^= 1n << BigInt(last.event.operation);
    if (operations[last.event.operation]!.end !== Infinity) left++;
    relink(last.event.match!);
    relink(last.event);
    event = last.event.next;
  }
  return true;
}
