#!/usr/bin/env node
import { parseArgs } from 'node:util';

import { Client } from './client.ts';
import type { Lang } from './lang.ts';
import { startNode } from './node.ts';
import { CorruptLog } from './storage.ts';

const TEXTS = {
  tr: {
    usage: `Kullanım:
  cogunluk sunucu --adres 127.0.0.1:7001 --kume 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003 --veri klasör
  cogunluk sunucu --adres 127.0.0.1:7004 --katil --veri klasör    çalışan kümeye eklenecek sunucu

  cogunluk yaz <anahtar> <değer>
  cogunluk oku <anahtar>
  cogunluk sil <anahtar>
  cogunluk uyeler <adres,adres,...>    birer birer eklenir ya da çıkarılır
  cogunluk durum

  Sunucu dışındaki komutlar kümeyi --kume ile ya da COGUNLUK_KUME değişkeninden öğrenir.
  --lang <tr|en> yazıların dili (varsayılan: en).`,
    inCluster: '--adres, --kume içinde olmalı',
    ready: 'hazır',
    unreachable: 'ulaşılamıyor',
    status: (s: Status) => `${s.gorev}  dönem ${s.donem}  kesinleşen ${s.kesinlesen}  uygulanan ${s.uygulanan}`,
    noKey: 'anahtar yok',
    corrupt: (error: CorruptLog) => error.message,
  },
  en: {
    usage: `Usage:
  cogunluk server --address 127.0.0.1:7001 --cluster 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003 --data folder
  cogunluk server --address 127.0.0.1:7004 --join --data folder    a server to be added to a running cluster

  cogunluk write <key> <value>
  cogunluk read <key>
  cogunluk delete <key>
  cogunluk members <address,address,...>    added or removed one at a time
  cogunluk status

  Commands other than server learn the cluster from --cluster or the COGUNLUK_KUME variable.
  --lang <tr|en> language of the output (default: en).`,
    inCluster: '--address must be in --cluster',
    ready: 'ready',
    unreachable: 'unreachable',
    status: (s: Status) => `${ROLES[s.gorev] ?? s.gorev}  term ${s.donem}  committed ${s.kesinlesen}  applied ${s.uygulanan}`,
    noKey: 'no such key',
    corrupt: ({ file, at, header }: CorruptLog) => `${file}: corrupt record${header ? ' header' : ''} at byte ${at}`,
  },
};

interface Status {
  gorev: string;
  donem: number;
  kesinlesen: number;
  uygulanan: number;
}

/** `/durum` yanıtındaki görev adları. */
const ROLES: Record<string, string> = { lider: 'leader', aday: 'candidate', izleyen: 'follower' };

const COMMANDS: Record<string, string> = { sunucu: 'server', yaz: 'write', oku: 'read', sil: 'delete', uyeler: 'members', durum: 'status' };

const lang: Lang = parseArgs({ strict: false, options: { lang: { type: 'string' } } }).values.lang === 'tr' ? 'tr' : 'en';
const t = TEXTS[lang];

class Usage extends Error {}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      address: { type: 'string' },
      adres: { type: 'string' },
      cluster: { type: 'string' },
      kume: { type: 'string' },
      data: { type: 'string' },
      veri: { type: 'string' },
      join: { type: 'boolean' },
      katil: { type: 'boolean' },
      lang: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.lang !== undefined && values.lang !== 'tr' && values.lang !== 'en') throw new Usage(`${values.lang}: tr, en`);
  if (values.help) return console.log(t.usage);
  const [given = '', key, value] = positionals;
  const command = Object.hasOwn(COMMANDS, given) ? COMMANDS[given] : given;
  const members = (values.cluster ?? values.kume ?? process.env.COGUNLUK_KUME ?? '').split(',').map((member) => member.trim()).filter(Boolean);

  if (command === 'server') {
    const address = values.address ?? values.adres;
    const folder = values.data ?? values.veri;
    const join = values.join ?? values.katil;
    if (!address || !folder || !/^.+:\d+$/.test(address)) throw new Usage();
    if (!join && !members.includes(address)) throw new Usage(t.inCluster);
    const node = await startNode({ id: address, members: join ? [] : members, folder });
    console.log(`${address} ${t.ready}`);
    const stop = (): void => void node.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  if (members.length === 0) throw new Usage();
  const client = new Client(members, undefined, lang);
  if (command === 'status') {
    for (const member of members) {
      const status = await fetch(`http://${member}/durum`, { signal: AbortSignal.timeout(2000) }).then((response) => response.json() as Promise<Status>, () => null);
      console.log(`${member}  ${status ? t.status(status) : t.unreachable}`);
    }
  } else if (command === 'read' && key !== undefined) {
    const found = await client.get(key);
    if (found === null) {
      console.error(t.noKey);
      process.exitCode = 1;
    } else {
      console.log(found);
    }
  } else if (command === 'write' && key !== undefined && value !== undefined) {
    await client.put(key, value);
  } else if (command === 'delete' && key !== undefined) {
    process.exitCode = (await client.delete(key)).ok ? 0 : 1;
  } else if (command === 'members' && key !== undefined) {
    await client.changeMembers(key.split(','));
  } else {
    throw new Usage();
  }
}

try {
  await main();
} catch (error) {
  const wrong = error instanceof Usage || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS');
  const message = error instanceof CorruptLog ? t.corrupt(error) : (error as Error).message;
  console.error([message, wrong ? t.usage : ''].filter(Boolean).join('\n\n'));
  process.exitCode = wrong ? 2 : 1;
}
