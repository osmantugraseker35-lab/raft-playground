export type Id = string;

/** Günlük girdisi. İkisi de yoksa liderin göreve başlarken yazdığı boş girdidir. */
export interface Entry {
  term: number;
  command?: string;
  /** Bu girdiden sonra geçerli üyeler. */
  members?: Id[];
}

export interface Snapshot {
  /** Kapsadığı son girdi. */
  index: number;
  term: number;
  members: Id[];
  data: string;
}

export type Message =
  /** `pre`: dönem artırılmadan yapılan yoklama. `transfer`: lider görevi kendisi bıraktı. */
  | { type: 'vote'; term: number; pre: boolean; lastIndex: number; lastTerm: number; transfer: boolean }
  | { type: 'voted'; term: number; pre: boolean; granted: boolean }
  /** `round` yanıtta aynen döner; okumadan önce liderliğin sürdüğünü gösterir. */
  | { type: 'append'; term: number; prevIndex: number; prevTerm: number; entries: Entry[]; commit: number; round: number }
  | { type: 'appended'; term: number; ok: true; index: number; round: number }
  /** `at`: uymayan yer, `hint`: denenecek son yer. */
  | { type: 'appended'; term: number; ok: false; at: number; hint: number; round: number }
  | { type: 'snapshot'; term: number; snapshot: Snapshot; round: number }
  | { type: 'timeout-now'; term: number };

export interface Envelope {
  to: Id;
  message: Message;
}
