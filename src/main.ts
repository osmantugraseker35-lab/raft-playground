#!/usr/bin/env node
import { parseArgs } from 'node:util';

import { Client } from './client.ts';
import { startNode } from './node.ts';

const USAGE = `Kullanım:
  cogunluk sunucu --adres 127.0.0.1:7001 --kume 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003 --veri klasör
  cogunluk sunucu --adres 127.0.0.1:7004 --katil --veri klasör    çalışan kümeye eklenecek sunucu

  cogunluk yaz <anahtar> <değer>
  cogunluk oku <anahtar>
  cogunluk sil <anahtar>
  cogunluk uyeler <adres,adres,...>    birer birer eklenir ya da çıkarılır
  cogunluk durum

  Sunucu dışındaki komutlar kümeyi --kume ile ya da COGUNLUK_KUME değişkeninden öğrenir.`;

class Usage extends Error {}

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { adres: { type: 'string' }, kume: { type: 'string' }, veri: { type: 'string' }, katil: { type: 'boolean' } },
  });
  const [command, key, value] = positionals;
  const members = (values.kume ?? process.env.COGUNLUK_KUME ?? '').split(',').map((member) => member.trim()).filter(Boolean);

  if (command === 'sunucu') {
    const { adres, veri, katil } = values;
    if (!adres || !veri || !/^.+:\d+$/.test(adres)) throw new Usage();
    if (!katil && !members.includes(adres)) throw new Usage('--adres, --kume içinde olmalı');
    const node = await startNode({ id: adres, members: katil ? [] : members, folder: veri });
    console.log(`${adres} hazır`);
    const stop = (): void => void node.close().then(() => process.exit(0));
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    return;
  }

  if (members.length === 0) throw new Usage();
  const client = new Client(members);
  if (command === 'durum') {
    for (const member of members) {
      const status = await fetch(`http://${member}/durum`, { signal: AbortSignal.timeout(2000) }).then((response) => response.json(), () => null);
      if (!status) console.log(`${member}  ulaşılamıyor`);
      else console.log(`${member}  ${status.gorev}  dönem ${status.donem}  kesinleşen ${status.kesinlesen}  uygulanan ${status.uygulanan}`);
    }
  } else if (command === 'oku' && key !== undefined) {
    const found = await client.get(key);
    if (found === null) {
      console.error('anahtar yok');
      process.exitCode = 1;
    } else {
      console.log(found);
    }
  } else if (command === 'yaz' && key !== undefined && value !== undefined) {
    await client.put(key, value);
  } else if (command === 'sil' && key !== undefined) {
    process.exitCode = (await client.delete(key)).ok ? 0 : 1;
  } else if (command === 'uyeler' && key !== undefined) {
    await client.changeMembers(key.split(','));
  } else {
    throw new Usage();
  }
}

try {
  await main();
} catch (error) {
  const wrong = error instanceof Usage || (error as { code?: string }).code?.startsWith('ERR_PARSE_ARGS');
  console.error([(error as Error).message, wrong ? USAGE : ''].filter(Boolean).join('\n\n'));
  process.exitCode = wrong ? 2 : 1;
}
