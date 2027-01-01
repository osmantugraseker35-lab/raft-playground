import type { Id, Message } from '../raft/messages.ts';
import { NAMES } from './cluster.ts';
import { keeper } from './kayitlar.ts';
import { type Action, readScenario, type Scenario, Session } from './session.ts';
import './tema.ts';
import { carry } from './dil.ts';
import { lang, t } from './metin.ts';

const find = <T extends Element>(selector: string): T => document.querySelector<T>(selector)!;
const make = <K extends keyof HTMLElementTagNameMap>(tag: K, className = '', text = ''): HTMLElementTagNameMap[K] => {
  const element = document.createElement(tag);
  element.className = className;
  element.textContent = text;
  return element;
};
const svg = <K extends keyof SVGElementTagNameMap>(tag: K, attributes: Record<string, string | number>): SVGElementTagNameMap[K] => {
  const element = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [name, value] of Object.entries(attributes)) element.setAttribute(name, String(value));
  return element;
};

/** Renkler altıda bir yinelenir. */
const inkOf = (term: number): string => `var(--donem-${term % 6})`;
const ROLES = { leader: 'lider', candidate: 'aday', follower: 'izleyen' } as const;
/** `data-gorev` biçem içindir, ekranda bu yazılar görünür. */
const SHOWN = { lider: t.leader, aday: t.candidate, izleyen: t.follower, kapalı: t.down };
const PLACES: Record<Id, [number, number]> = { A: [0.5, 0.13], B: [0.85, 0.4], C: [0.74, 0.85], D: [0.26, 0.85], E: [0.15, 0.4] };
const PAIRS = NAMES.flatMap((a, i) => NAMES.slice(i + 1).map((b): [Id, Id] => [a, b]));
const WRITE_EVERY = 70;
const CELL = 52;

const seed = (): number => Date.now() >>> 0;
let session = Session.fresh(seed());
let { cluster } = session;
let { world } = cluster;
const calm = matchMedia('(prefers-reduced-motion: reduce)');
let running = true;
let speed = 45;
const timeline = find<HTMLInputElement>('#zaman');
let dragging = false;

const board = find<HTMLElement>('#ag');
let size = { width: 0, height: 0 };
const place = (id: Id): { x: number; y: number } => ({ x: PLACES[id]![0] * size.width, y: PLACES[id]![1] * size.height });

const links = PAIRS.map(([a, b]) => {
  const line = svg('line', {});
  find('#hatlar').append(line);
  const breaker = make('button', 'kesici');
  breaker.type = 'button';
  breaker.addEventListener('click', () => {
    act({ do: 'link', a, b });
  });
  board.append(breaker);
  return { a, b, line, breaker };
});

const plaques = NAMES.map((id) => {
  const plaque = make('button', 'sunucu');
  plaque.type = 'button';
  const role = make('span', 'gorev');
  const term = make('span', 'donem');
  const patience = make('span', 'sabir');
  const verb = make('span', 'is');
  plaque.append(make('strong', '', id), role, term, patience, verb);
  plaque.addEventListener('click', () => {
    act({ do: 'server', id });
  });
  board.append(plaque);
  return { id, plaque, role, term, patience, verb };
});

new ResizeObserver(() => {
  size = { width: board.clientWidth, height: board.clientHeight };
  for (const { a, b, line, breaker } of links) {
    const [from, to] = [place(a), place(b)];
    line.setAttribute('x1', String(from.x));
    line.setAttribute('y1', String(from.y));
    line.setAttribute('x2', String(to.x));
    line.setAttribute('y2', String(to.y));
    breaker.style.left = `${(from.x + to.x) / 2}px`;
    breaker.style.top = `${(from.y + to.y) / 2}px`;
    breaker.style.setProperty('--aci', `${Math.atan((to.y - from.y) / (to.x - from.x || 1))}rad`);
  }
  for (const { id, plaque } of plaques) {
    plaque.style.left = `${place(id).x}px`;
    plaque.style.top = `${place(id).y}px`;
  }
  draw();
}).observe(board);

function setText(element: Element, text: string): void {
  if (element.textContent !== text) element.textContent = text;
}

function markOf(message: Message): SVGElement {
  const letter = (text: string): SVGElement => {
    const mark = svg('text', { class: 'ileti-oy' });
    mark.textContent = text;
    return mark;
  };
  switch (message.type) {
    case 'append': {
      const last = message.entries.at(-1);
      if (!last) return svg('circle', { class: 'ileti-nabiz', r: 3 });
      return svg('path', { class: 'ileti-girdi', d: 'M-7-5H7V5H-7z', style: `fill:${inkOf(last.term)}` });
    }
    case 'snapshot':
      return svg('path', { class: 'ileti-girdi', d: 'M-10-7H10V7H-10z', style: `fill:${inkOf(message.snapshot.term)}` });
    case 'appended':
      return svg('circle', { class: 'ileti-onay', r: 3 });
    case 'vote':
      return letter('?');
    case 'voted':
      return letter(message.granted ? '✓' : '✗');
    case 'timeout-now':
      return letter('!');
  }
}

function drawFlights(): void {
  const marks: SVGElement[] = [];
  for (const { from, to, message, sent, arrives } of world.flights) {
    const cut = !world.connected(from, to);
    const progress = calm.matches ? 0.35 : (world.now - sent) / (arrives - sent);
    if (cut && progress > 0.42) continue;
    const [start, end] = [place(from), place(to)];
    const length = Math.hypot(end.x - start.x, end.y - start.y);
    // Gidenle gelen üst üste binmesin
    const [sideX, sideY] = [(-(end.y - start.y) / length) * 7, ((end.x - start.x) / length) * 7];
    const mark = markOf(message);
    mark.setAttribute('transform', `translate(${start.x + (end.x - start.x) * progress + sideX} ${start.y + (end.y - start.y) * progress + sideY})`);
    marks.push(mark);
  }
  find('#iletiler').replaceChildren(...marks);
}

function drawBoard(): void {
  for (const id of ['lideri-kapat', 'azinlik']) find<HTMLButtonElement>(`#${id}`).disabled = world.leader === null;
  for (const { a, b, line, breaker } of links) {
    const cut = cluster.isCut(a, b);
    line.classList.toggle('kesik', cut);
    breaker.classList.toggle('acik', cut);
    breaker.setAttribute('aria-label', cut ? t.joinLink(a, b) : t.cutLink(a, b));
    breaker.title = cut ? t.joinLink(a, b) : t.cutLink(a, b);
  }
  for (const { id, plaque, role, term, patience, verb } of plaques) {
    const raft = world.hosts.get(id)!.server?.raft;
    plaque.dataset.gorev = raft ? ROLES[raft.role] : 'kapalı';
    setText(role, SHOWN[plaque.dataset.gorev as keyof typeof SHOWN]);
    setText(term, raft ? t.term(raft.term) : '');
    setText(verb, raft ? t.shut : t.start);
    patience.style.transform = `scaleX(${raft?.patience ?? 0})`;
    plaque.style.setProperty('--murekkep', raft ? inkOf(raft.term) : 'transparent');
  }
}

interface Cell {
  term: number;
  text: string;
  repeated?: boolean;
  state: 'kesin' | 'bekleyen' | 'goruntu' | 'bos';
}

const EMPTY: Cell = { term: 0, text: '', state: 'bos' };
/** İsteklerin ilk uygulandığı yer. Sonraki kopyalar günlükte durur ama uygulanmaz. */
const firstAt = new Map<string, number>();
let noted = 1;

function noteFirsts(): void {
  for (; noted < world.applied.length; noted++) {
    const client = world.applied[noted]!.command?.client;
    if (client !== undefined && !firstAt.has(client)) firstAt.set(client, noted);
  }
}

function read(command: string | undefined, index: number): { text: string; repeated: boolean } {
  if (command === undefined) return { text: t.leader, repeated: false };
  const { client, key, value } = JSON.parse(command) as { client: string; key: string; value: string };
  return { text: `${key}=${value}`, repeated: (firstAt.get(client) ?? index) < index };
}

const rows = new Map<Id, { from: number; cells: Cell[] }>();
let drawnRows = '';

function drawLogs(): void {
  const strip = find<HTMLElement>('#serit');
  const columns = Math.max(4, Math.floor((strip.clientWidth - 40) / CELL));
  noteFirsts();
  let last = 0;
  for (const { server } of world.hosts.values()) last = Math.max(last, server?.raft.log.last ?? 0);
  for (const { from, cells } of rows.values()) last = Math.max(last, from + cells.length - 1);
  const from = Math.max(1, last - columns + 1);

  for (const id of NAMES) {
    const raft = world.hosts.get(id)!.server?.raft;
    // Kapalı sunucunun diskinde kalan, son görülendir.
    if (!raft) continue;
    const cells: Cell[] = [];
    for (let index = from; index <= raft.log.last; index++) {
      if (index <= raft.log.offset) {
        cells.push({ term: world.applied[index]?.term ?? 0, text: '', state: 'goruntu' });
      } else {
        const entry = raft.log.at(index)!;
        cells.push({ term: entry.term, ...read(entry.command, index), state: index <= raft.commit ? 'kesin' : 'bekleyen' });
      }
    }
    rows.set(id, { from, cells });
  }

  const cellAt = (id: Id, index: number): Cell => {
    const row = rows.get(id);
    return row?.cells[index - row.from] ?? EMPTY;
  };
  const off = NAMES.map((id) => !world.hosts.get(id)!.server);
  const signature = JSON.stringify([from, columns, off, NAMES.map((id) => Array.from({ length: columns }, (_, i) => cellAt(id, from + i)))]);
  if (signature === drawnRows) return;
  drawnRows = signature;

  const table = make('table');
  table.style.setProperty('--sutun', String(columns));
  const head = make('tr');
  head.append(make('th'));
  for (let i = 0; i < columns; i++) head.append(make('th', '', String(from + i)));
  table.append(head);
  NAMES.forEach((id, n) => {
    const row = make('tr', off[n] ? 'kapali' : '');
    const name = make('th', '', id);
    name.scope = 'row';
    row.append(name);
    for (let i = 0; i < columns; i++) {
      const { term, text, state, repeated } = cellAt(id, from + i);
      const cell = make('td', repeated ? `${state} yineleme` : state, text);
      if (state !== 'bos') {
        cell.style.setProperty('--murekkep', inkOf(term));
        cell.title = t.entry(from + i, term, state, text, repeated === true);
      }
      row.append(cell);
    }
    table.append(row);
  });
  strip.replaceChildren(table);
}

function drawLists(): void {
  const requests = cluster.requests.slice(-4).reverse().map(({ key, value, tries, started, finished }) => {
    const item = make('li', finished === null ? 'bekliyor' : '');
    item.append(
      make('span', 'yazilan', `${key}=${value}`),
      make('span', '', finished === null ? t.waiting(tries) : t.committed(Math.round(finished - started), tries)),
    );
    return item;
  });
  replaceIfChanged(find('#istekler'), requests);

  const reigns = cluster.reigns.slice(-5).map(({ term, leader }) => {
    const item = make('li', '', t.reign(term, leader));
    item.style.setProperty('--murekkep', inkOf(term));
    return item;
  });
  replaceIfChanged(find('#donemler'), reigns);

  const happenings = cluster.happenings.slice(-8).reverse().map(({ at, text }) => {
    const item = make('li');
    item.append(make('span', 'an', `${(at / 1000).toFixed(2)} ${t.seconds}`), text);
    return item;
  });
  replaceIfChanged(find('#olaylar'), happenings);
  const count = Math.max(0, world.applied.length - 1);
  setText(find('#denetim'), count === 0 ? '' : t.checked(count));
}

function replaceIfChanged(list: Element, items: HTMLElement[]): void {
  const next = items.map((item) => item.outerHTML).join('');
  if (list.innerHTML !== next) list.replaceChildren(...items);
}

function drawTime(): void {
  const seconds = (time: number): string => (time / 1000).toLocaleString(lang, { minimumFractionDigits: 1, maximumFractionDigits: 1 });
  timeline.max = String(Math.max(1, Math.ceil(session.end)));
  if (!dragging) timeline.value = String(Math.round(session.now));
  setText(find('#an'), session.replaying ? `${seconds(session.now)} / ${seconds(session.end)} ${t.seconds}` : `${seconds(session.now)} ${t.seconds}`);
  timeline.setAttribute('aria-valuetext', t.secondsLong(seconds(session.now)));
}

function draw(): void {
  drawTime();
  drawBoard();
  drawFlights();
  drawLogs();
  drawLists();
}

/** Geri sarınca küme baştan kurulur, ona bakan her şey yenilenir. */
function attach(): void {
  if (cluster === session.cluster) return;
  ({ cluster } = session);
  ({ world } = cluster);
  firstAt.clear();
  noted = 1;
  rows.clear();
  drawnRows = '';
}

function act(action: Action): void {
  session.act(action);
  showLoss();
  draw();
}

function seek(time: number): void {
  session.seek(time);
  attach();
  showLoss();
  draw();
}

function showLoss(): void {
  const percent = Math.round(world.network.loss * 100);
  find<HTMLInputElement>('#kayip').value = String(percent);
  find('#kayip-orani').textContent = t.percent(percent);
}

let sinceWrite = 0;

function advance(time: number): void {
  if (find<HTMLInputElement>('#kendiliginden').checked && !session.replaying) {
    sinceWrite += time;
    const waiting = cluster.requests.filter(({ finished }) => finished === null).length;
    if (sinceWrite >= WRITE_EVERY && waiting < 4) {
      sinceWrite = 0;
      session.act({ do: 'write-next' });
    }
  }
  session.run(time);
  showLoss();
}

let previous = performance.now();

function frame(now: number): void {
  const elapsed = Math.min(now - previous, 100) / 1000;
  previous = now;
  try {
    if (running) {
      advance(elapsed * speed);
      draw();
    }
    requestAnimationFrame(frame);
  } catch (error) {
    const alert = find<HTMLElement>('#bozuk');
    alert.textContent = t.stopped((error as Error).message);
    alert.hidden = false;
    throw error;
  }
}

const pause = find<HTMLButtonElement>('#durdur');
const step = find<HTMLButtonElement>('#adim');
function setRunning(value: boolean): void {
  running = value;
  pause.textContent = running ? t.pause : t.resume;
  step.disabled = running;
}
pause.addEventListener('click', () => setRunning(!running));
step.addEventListener('click', () => {
  session.step();
  showLoss();
  draw();
});

/** Bundan uzun kayıt sürüklerken değil, bırakınca oynatılır. */
const LONG = 120_000;
let wanted: number | null = null;
timeline.addEventListener('input', () => {
  setRunning(false);
  dragging = true;
  if (session.end > LONG) return;
  // Hızlı sürüklerken her ara değer için baştan oynatılmasın.
  if (wanted === null) {
    requestAnimationFrame(() => {
      seek(wanted!);
      wanted = null;
    });
  }
  wanted = Number(timeline.value);
});
timeline.addEventListener('change', () => {
  dragging = false;
  if (session.end > LONG) seek(Number(timeline.value));
});

function start(next: Session): void {
  session = next;
  sinceWrite = 0;
  attach();
  showLoss();
  draw();
}
const kept = keeper<Scenario>({
  key: 'cogunluk',
  extension: '.cogunluk.json',
  accept: '.json,application/json',
  suggest: t.scenario,
  current: () => session.saved,
  // Kendiliğinden yazılanlar kaydedilmemiş iş sayılmaz.
  work: ({ actions }) => actions.filter(({ action }) => action.do !== 'write-next'),
  open: (scenario) => {
    start(new Session(scenario));
    setRunning(true);
  },
  toFile: (scenario) => JSON.stringify(scenario),
  fromFile: readScenario,
});
find('#bastan').after(...kept.buttons);
find('#bastan').addEventListener('click', () => kept.leave(() => {
  start(Session.fresh(seed()));
  setRunning(true);
  kept.forget();
}));
kept.forget();

const auto = find<HTMLInputElement>('#kendiliginden');
const fields = ['anahtar', 'deger'].map((name) => find<HTMLInputElement>(`#yaz [name=${name}]`));
const carried = carry('cogunluk-acik', () => ({ scenario: session.saved, now: session.now, running, speed, auto: auto.checked, fields: fields.map(({ value }) => value) }));
if (carried) {
  auto.checked = carried.auto;
  fields.forEach((field, i) => (field.value = carried.fields[i]!));
  start(Session.resume(carried.scenario, carried.now));
  setRunning(carried.running);
  speed = carried.speed;
  find<HTMLSelectElement>('#hiz').value = String(speed);
}

find<HTMLSelectElement>('#hiz').addEventListener('change', (event) => {
  speed = Number((event.target as HTMLSelectElement).value);
});
find<HTMLInputElement>('#kayip').addEventListener('input', (event) => {
  const percent = Number((event.target as HTMLInputElement).value);
  act({ do: 'loss', percent });
});
find<HTMLFormElement>('#yaz').addEventListener('submit', (event) => {
  event.preventDefault();
  const form = new FormData(event.target as HTMLFormElement);
  act({ do: 'write', key: String(form.get('anahtar')).trim() || 'x', value: String(form.get('deger')) });
});
const actions = { 'lideri-kapat': 'crash-leader', azinlik: 'isolate-leader', 'uc-kapali': 'crash-three', duzelt: 'repair' } as const;
for (const [id, action] of Object.entries(actions)) find(`#${id}`).addEventListener('click', () => act({ do: action }));

requestAnimationFrame(frame);
