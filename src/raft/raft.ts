import { Log } from './log.ts';
import type { Entry, Envelope, Id, Message, Snapshot } from './messages.ts';

export interface HardState {
  term: number;
  vote: Id | null;
}

/** Yeniden başlarken diskten okunan hâl. */
export interface Persisted {
  hard: HardState;
  snapshot: Snapshot | null;
  entries: Entry[];
}

export interface Options {
  id: Id;
  /** Yalnızca küme ilk kurulurken. Sonradan eklenen sunucu boş başlar, üyeleri liderden öğrenir. */
  members: Id[];
  persisted?: Persisted | null;
  random: () => number;
  /** Bu kadar vuruş liderden ses çıkmazsa seçim başlar; asıl süre bunun bir ile iki katı arasında rastgeledir. */
  electionTicks?: number;
  heartbeatTicks?: number;
  /** Bir iletide gönderilen en çok girdi. */
  batch?: number;
}

export interface Save {
  hard?: HardState;
  snapshot?: Snapshot;
  /** Diskteki günlükte `from` ve sonrası silinir, yerine `entries` yazılır. */
  from?: number;
  entries?: Entry[];
}

/**
 * Bir adımın sonucu. Sırası önemlidir: önce `save` diske işlenir, sonra iletiler gönderilir ve girdiler uygulanır.
 * Ters sırada, verdiği oyu ya da onayladığı girdiyi unutan bir sunucu çoğunluğu yanıltır.
 */
export interface Work {
  save: Save | null;
  /** Durum makinesi önce bu görüntüye döner. */
  restore: Snapshot | null;
  messages: Envelope[];
  committed: { index: number; entry: Entry }[];
  /** `index` uygulandıktan sonra yanıtlanabilecek okumalar. */
  reads: { token: number; index: number }[];
}

interface Peer {
  /** Günlüğünün liderle aynı olduğu bilinen son yer. */
  match: number;
  next: number;
  /** Nerede ayrıldıkları aranırken iletiler tek tek gider. */
  probing: boolean;
  /** Onayladığı en yeni tur. */
  round: number;
  /** Son yoklamadan beri ses verdi mi? */
  active: boolean;
  /** Görüntü yoldayken yeniden gönderilmesin. */
  snapshotTicks: number;
}

export type Role = 'follower' | 'candidate' | 'leader';

/**
 * Raft'ın kendisi: saat, ağ ve disk bilmez. Vuruş, ileti ve öneri alır; yapılacakları `take()` ile verir.
 * Aynı girdiler aynı sonucu ürettiği için bütün arızalar tekrar tekrar canlandırılabilir.
 */
export class Raft {
  readonly id: Id;
  term: number;
  vote: Id | null;
  role: Role = 'follower';
  leader: Id | null = null;
  commit: number;
  members: Id[] = [];
  readonly log: Log;
  snapshot: Snapshot | null;
  readonly peers = new Map<Id, Peer>();

  private readonly random: () => number;
  private readonly electionTicks: number;
  private readonly heartbeatTicks: number;
  private readonly batch: number;
  private readonly firstMembers: Id[];

  private elapsed = 0;
  private timeout = 0;
  private heartbeatElapsed = 0;
  private pre = false;
  private votes = new Map<Id, boolean>();
  private transferring: Id | null = null;
  /** Liderin kendi döneminde yazdığı ilk girdi. */
  private firstOwn = 0;
  private membersIndex = 0;

  private round = 0;
  private reads: { token: number; index: number; round: number }[] = [];
  private freshReads: number[] = [];

  private handed: number;
  private unsaved: number;
  private savedHard: HardState;
  private savedSnapshot: Snapshot | null;
  private restore: Snapshot | null = null;
  private outbox: Envelope[] = [];
  private broadcast = false;

  constructor(options: Options) {
    const { persisted } = options;
    this.id = options.id;
    this.random = options.random;
    this.electionTicks = options.electionTicks ?? 10;
    this.heartbeatTicks = options.heartbeatTicks ?? 2;
    this.batch = options.batch ?? 64;
    this.firstMembers = options.members;
    this.term = persisted?.hard.term ?? 0;
    this.vote = persisted?.hard.vote ?? null;
    this.savedHard = { term: this.term, vote: this.vote };
    this.snapshot = persisted?.snapshot ?? null;
    this.savedSnapshot = this.snapshot;
    this.log = new Log(this.snapshot, persisted?.entries ?? []);
    this.commit = this.log.offset;
    this.handed = this.log.offset;
    this.unsaved = this.log.last + 1;
    this.restore = this.snapshot;
    this.findMembers();
    this.resetTimeout();
  }

  /** Saatin bir vuruşu. */
  tick(): void {
    this.elapsed++;
    if (this.role !== 'leader') {
      if (this.elapsed >= this.timeout && this.members.includes(this.id)) this.campaign(true, false);
      return;
    }
    for (const peer of this.peers.values()) if (peer.snapshotTicks > 0) peer.snapshotTicks--;
    if (this.elapsed >= this.electionTicks) {
      this.elapsed = 0;
      this.transferring = null;
      // Çoğunluğu duyamayan lider bırakır, istemciler boşuna beklemez.
      const heard = this.members.filter((id) => id === this.id || this.peers.get(id)?.active).length;
      if (heard < this.quorum) return this.follow(this.term, null);
      for (const peer of this.peers.values()) peer.active = false;
    }
    if (++this.heartbeatElapsed >= this.heartbeatTicks) {
      this.heartbeatElapsed = 0;
      for (const id of this.peers.keys()) this.send(id);
    }
  }

  step(from: Id, message: Message): void {
    if (message.term > this.term) {
      if (message.type === 'vote') {
        // Lideri duyan sunucu seçime katılmaz; kümeden çıkarılmış ya da kopup dönmüş biri lideri düşüremez.
        if (!message.transfer && this.hearsLeader()) return;
        if (!message.pre) this.follow(message.term, null);
      } else if (!(message.type === 'voted' && message.pre && message.granted)) {
        this.follow(message.term, message.type === 'append' || message.type === 'snapshot' ? from : null);
      }
    } else if (message.term < this.term) {
      // Geride kalmış lider yeni dönemi bu yanıttan öğrenir.
      if (message.type === 'append' || message.type === 'snapshot') {
        this.reply(from, { type: 'appended', term: this.term, ok: false, at: 0, hint: 0, round: message.round });
      } else if (message.type === 'vote') {
        this.reply(from, { type: 'voted', term: this.term, pre: message.pre, granted: false });
      }
      return;
    }
    switch (message.type) {
      case 'vote':
        return this.onVote(from, message);
      case 'voted':
        return this.onVoted(from, message);
      case 'append':
        return this.onAppend(from, message);
      case 'snapshot':
        return this.onSnapshot(from, message);
      case 'appended':
        return this.onAppended(from, message);
      case 'timeout-now':
        if (this.members.includes(this.id)) this.campaign(false, true);
    }
  }

  /** Günlüğe yazar ve yerini verir. Lider değilse `null`. */
  propose(command: string): { index: number; term: number } | null {
    if (this.role !== 'leader' || this.transferring !== null) return null;
    return { index: this.append({ term: this.term, command }), term: this.term };
  }

  canChange(members: Id[]): boolean {
    if (this.role !== 'leader' || this.transferring !== null) return false;
    const added = members.filter((id) => !this.members.includes(id));
    const removed = this.members.filter((id) => !members.includes(id));
    if (added.length + removed.length !== 1 || members.length === 0) return false;
    // Önceki değişiklik ya da liderin kendi döneminden bir girdi kesinleşmeden yenisi başlarsa çoğunluklar ayrışabilir.
    return this.membersIndex <= this.commit && this.commit >= this.firstOwn;
  }

  /** Üyeler birer birer değişir: ardışık iki kümenin çoğunlukları hep kesişir. */
  changeMembers(members: Id[]): { index: number; term: number } | null {
    if (!this.canChange(members)) return null;
    const index = this.append({ term: this.term, members: [...members] });
    this.findMembers();
    return { index, term: this.term };
  }

  /** Günlüğe yazmadan okuma. Yanıtı `Work.reads` içinde aynı `token` ile gelir. */
  read(token: number): boolean {
    if (this.role !== 'leader') return false;
    this.freshReads.push(token);
    return true;
  }

  /** Liderliği `to` sunucusuna bırakır. */
  transfer(to: Id): boolean {
    const peer = this.peers.get(to);
    if (this.role !== 'leader' || !peer || !this.members.includes(to)) return false;
    this.transferring = to;
    this.elapsed = 0;
    if (peer.match === this.log.last) this.reply(to, { type: 'timeout-now', term: this.term });
    else this.broadcast = true;
    return true;
  }

  /** `index` anındaki durum `data` ile saklandı. Yavaş sunucular için son `keep` girdi bellekte kalır. */
  compact(index: number, data: string, keep = 0): void {
    if (index <= (this.snapshot?.index ?? 0) || index > this.handed) return;
    this.snapshot = { index, term: this.log.termAt(index)!, members: this.membersAt(index), data };
    const until = Math.max(this.log.offset, index - keep);
    this.log.compact(until);
  }

  take(): Work {
    if (this.freshReads.length > 0) {
      this.round++;
      const index = Math.max(this.commit, this.firstOwn);
      for (const token of this.freshReads) this.reads.push({ token, index, round: this.round });
      this.freshReads = [];
      this.broadcast = true;
    }
    if (this.broadcast && this.role === 'leader') for (const id of this.peers.keys()) this.send(id);
    this.broadcast = false;
    const reads = this.readyReads();

    const save: Save = {};
    if (this.term !== this.savedHard.term || this.vote !== this.savedHard.vote) {
      this.savedHard = save.hard = { term: this.term, vote: this.vote };
    }
    if (this.snapshot !== this.savedSnapshot) {
      this.savedSnapshot = save.snapshot = this.snapshot!;
      // Görüntüyle birlikte disk günlüğü baştan yazılır.
      this.unsaved = Math.min(this.unsaved, this.snapshot!.index + 1);
      save.from = this.snapshot!.index + 1;
      save.entries = this.log.slice(save.from);
    } else if (this.unsaved <= this.log.last) {
      save.from = this.unsaved;
      save.entries = this.log.slice(this.unsaved);
    }
    this.unsaved = this.log.last + 1;

    const committed = [];
    for (let index = this.handed + 1; index <= this.commit; index++) committed.push({ index, entry: this.log.at(index)! });
    this.handed = this.commit;

    const { restore, outbox: messages } = this;
    this.restore = null;
    this.outbox = [];
    return { save: Object.keys(save).length > 0 ? save : null, restore, messages, committed, reads };
  }

  get quorum(): number {
    return Math.floor(this.members.length / 2) + 1;
  }

  /** Liderden ses gelmezse aday olmasına kalan süre; 1 yeni duydu, 0 aday oluyor. */
  get patience(): number {
    return this.role === 'leader' ? 1 : Math.max(0, 1 - this.elapsed / this.timeout);
  }

  private hearsLeader(): boolean {
    return this.role === 'leader' || (this.leader !== null && this.elapsed < this.electionTicks);
  }

  private resetTimeout(): void {
    this.elapsed = 0;
    this.timeout = this.electionTicks + Math.floor(this.random() * this.electionTicks);
  }

  private reply(to: Id, message: Message): void {
    this.outbox.push({ to, message });
  }

  private follow(term: number, leader: Id | null): void {
    if (term > this.term) {
      this.term = term;
      this.vote = null;
    }
    this.role = 'follower';
    this.leader = leader;
    this.reads = [];
    this.freshReads = [];
    this.transferring = null;
    this.peers.clear();
    this.resetTimeout();
  }

  /** Yoklama çoğunluk bulmadan dönem artmaz; kopuk sunucu geri döndüğünde kümeyi karıştırmaz. */
  private campaign(pre: boolean, transfer: boolean): void {
    this.role = 'candidate';
    this.leader = null;
    this.pre = pre;
    this.votes = new Map([[this.id, true]]);
    this.resetTimeout();
    if (!pre) {
      this.term++;
      this.vote = this.id;
    }
    const { last: lastIndex, lastTerm } = this.log;
    for (const to of this.members) {
      if (to !== this.id) this.reply(to, { type: 'vote', term: pre ? this.term + 1 : this.term, pre, lastIndex, lastTerm, transfer });
    }
    this.countVotes();
  }

  private countVotes(): void {
    const count = (granted: boolean): number => this.members.filter((id) => this.votes.get(id) === granted).length;
    if (count(true) >= this.quorum) {
      if (this.pre) this.campaign(false, false);
      else this.lead();
    } else if (count(false) >= this.quorum) {
      this.follow(this.term, null);
    }
  }

  private lead(): void {
    this.role = 'leader';
    this.leader = this.id;
    this.elapsed = 0;
    this.heartbeatElapsed = 0;
    this.round = 0;
    this.peers.clear();
    // Eski dönemlerin girdileri ancak kendi döneminden bir girdiyle birlikte kesinleşir.
    this.firstOwn = this.append({ term: this.term });
    this.findMembers();
  }

  private append(entry: Entry): number {
    const index = this.log.push(entry);
    this.unsaved = Math.min(this.unsaved, index);
    this.broadcast = true;
    this.advance();
    return index;
  }

  private onVote(from: Id, message: Extract<Message, { type: 'vote' }>): void {
    const { lastIndex, lastTerm } = message;
    const upToDate = lastTerm > this.log.lastTerm || (lastTerm === this.log.lastTerm && lastIndex >= this.log.last);
    if (message.pre) {
      const granted = upToDate && message.term > this.term;
      return this.reply(from, { type: 'voted', term: granted ? message.term : this.term, pre: true, granted });
    }
    const granted = upToDate && (this.vote === from || (this.vote === null && this.leader === null));
    if (granted) {
      this.vote = from;
      this.resetTimeout();
    }
    this.reply(from, { type: 'voted', term: this.term, pre: false, granted });
  }

  private onVoted(from: Id, message: Extract<Message, { type: 'voted' }>): void {
    if (this.role !== 'candidate' || message.pre !== this.pre) return;
    if (message.pre && message.granted && message.term !== this.term + 1) return;
    this.votes.set(from, message.granted);
    this.countVotes();
  }

  private hear(from: Id): void {
    this.role = 'follower';
    this.leader = from;
    this.elapsed = 0;
  }

  private onAppend(from: Id, message: Extract<Message, { type: 'append' }>): void {
    this.hear(from);
    let { prevIndex, prevTerm, entries } = message;
    const { round } = message;
    const last = prevIndex + entries.length;
    if (prevIndex < this.log.offset) {
      // Görüntünün içindekiler kesinleşmiştir, liderdekiyle aynıdır.
      entries = entries.slice(this.log.offset - prevIndex);
      prevIndex = this.log.offset;
      prevTerm = this.log.offsetTerm;
    }
    if (this.log.termAt(prevIndex) !== prevTerm) {
      return this.reply(from, { type: 'appended', term: this.term, ok: false, at: prevIndex, hint: this.hintFor(prevIndex), round });
    }
    let changed = false;
    entries.forEach((entry, i) => {
      const index = prevIndex + 1 + i;
      const known = this.log.termAt(index);
      if (known === entry.term) return;
      if (known !== undefined) {
        if (index <= this.commit) throw new Error(`${this.id}: kesinleşmiş ${index}. girdi değişemez`);
        this.log.truncate(index);
        this.unsaved = Math.min(this.unsaved, index);
        changed = true;
      }
      this.unsaved = Math.min(this.unsaved, this.log.push(entry));
      changed ||= entry.members !== undefined;
    });
    if (changed) this.findMembers();
    this.commit = Math.max(this.commit, Math.min(message.commit, last));
    this.reply(from, { type: 'appended', term: this.term, ok: true, index: last, round });
  }

  /** Uymayan dönemin tamamı atlanır; uzun ayrılıklar girdi girdi değil dönem dönem aranır. */
  private hintFor(index: number): number {
    if (index > this.log.last) return this.log.last;
    const term = this.log.termAt(index);
    let hint = index - 1;
    while (hint > this.commit && this.log.termAt(hint) === term) hint--;
    return hint;
  }

  private onSnapshot(from: Id, message: Extract<Message, { type: 'snapshot' }>): void {
    this.hear(from);
    const { snapshot, round } = message;
    if (this.log.termAt(snapshot.index) === snapshot.term) {
      // Gecikmiş görüntü. Günlük zaten oraya uyuyor; silinirse sonrasında onaylanmış girdiler kaybolur.
      this.commit = Math.max(this.commit, snapshot.index);
    } else if (snapshot.index > this.commit) {
      this.log.reset(snapshot);
      this.snapshot = snapshot;
      this.restore = snapshot;
      this.commit = snapshot.index;
      this.handed = snapshot.index;
      this.unsaved = snapshot.index + 1;
      this.findMembers();
    }
    this.reply(from, { type: 'appended', term: this.term, ok: true, index: snapshot.index, round });
  }

  private onAppended(from: Id, message: Extract<Message, { type: 'appended' }>): void {
    const peer = this.peers.get(from);
    if (this.role !== 'leader' || !peer) return;
    peer.active = true;
    peer.round = Math.max(peer.round, message.round);
    if (!message.ok) {
      // Gecikmiş ret ya da görüntü daha yolda
      if (message.at <= peer.match || peer.snapshotTicks > 0) return;
      peer.next = Math.max(peer.match + 1, Math.min(peer.next, message.hint + 1));
      peer.probing = true;
      return this.send(from);
    }
    peer.probing = false;
    if (message.index > peer.match) {
      peer.match = message.index;
      peer.snapshotTicks = 0;
      this.advance();
      if (this.role !== 'leader') return;
    }
    peer.next = Math.max(peer.next, peer.match + 1);
    if (this.transferring === from && peer.match === this.log.last) this.reply(from, { type: 'timeout-now', term: this.term });
    if (peer.next <= this.log.last) this.send(from);
  }

  private send(to: Id): void {
    const peer = this.peers.get(to)!;
    const { term, round, log } = this;
    if (peer.next <= log.offset) {
      if (peer.snapshotTicks > 0) return;
      peer.snapshotTicks = this.electionTicks;
      return this.reply(to, { type: 'snapshot', term, snapshot: this.snapshot!, round });
    }
    const prevIndex = peer.next - 1;
    const entries = log.slice(peer.next, peer.next + this.batch);
    this.reply(to, { type: 'append', term, prevIndex, prevTerm: log.termAt(prevIndex)!, entries, commit: this.commit, round });
    if (!peer.probing) peer.next += entries.length;
  }

  /** Çoğunluğun yazdığı yere kadar kesinleştirir. */
  private advance(): void {
    if (this.role !== 'leader') return;
    const written = this.members.map((id) => (id === this.id ? this.log.last : (this.peers.get(id)?.match ?? 0))).sort((a, b) => b - a);
    const index = written[this.quorum - 1]!;
    // Eski dönemin girdisi çoğunlukta olsa da sonradan silinebilir (Raft makalesi, şekil 8).
    if (index <= this.commit || this.log.termAt(index) !== this.term) return;
    this.commit = index;
    if (!this.members.includes(this.id) && this.membersIndex <= this.commit) this.follow(this.term, null);
  }

  private readyReads(): { token: number; index: number }[] {
    if (this.role !== 'leader') return [];
    const confirmed = (round: number): boolean =>
      this.members.filter((id) => id === this.id || (this.peers.get(id)?.round ?? 0) >= round).length >= this.quorum;
    let count = 0;
    while (count < this.reads.length && confirmed(this.reads[count]!.round)) count++;
    return this.reads.splice(0, count).map(({ token, index }) => ({ token, index }));
  }

  private membersAt(until: number): Id[] {
    for (let index = Math.min(until, this.log.last); index > this.log.offset; index--) {
      const { members } = this.log.at(index)!;
      if (members) return members;
    }
    return this.snapshot?.members ?? this.firstMembers;
  }

  /** Üye değişikliği kesinleşmeden, günlüğe yazılır yazılmaz geçerlidir. */
  private findMembers(): void {
    this.membersIndex = 0;
    for (let index = this.log.last; index > this.log.offset && this.membersIndex === 0; index--) {
      if (this.log.at(index)!.members) this.membersIndex = index;
    }
    this.members = this.membersAt(this.log.last);
    if (this.role !== 'leader') return;
    for (const id of this.peers.keys()) if (!this.members.includes(id)) this.peers.delete(id);
    for (const id of this.members) {
      if (id !== this.id && !this.peers.has(id)) {
        this.peers.set(id, { match: 0, next: this.log.last + 1, probing: true, round: 0, active: true, snapshotTicks: 0 });
      }
    }
  }
}
