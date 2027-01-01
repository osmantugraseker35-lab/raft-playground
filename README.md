# Raft Playground

A replicated key-value store built on Raft that you can break and rewind in the browser.

**[Open in the browser](https://osmantugraseker35-lab.github.io/raft-playground/?lang=en)** · **[Download for Windows](https://github.com/osmantugraseker35-lab/raft-playground/releases/latest/download/raft-playground.exe)**

English · [Türkçe](#türkçe-çoğunluk)

![Raft Playground](docs/screenshot-en.webp)

It is a key-value store spread over several servers. It works as long as more than half of the servers are up and can hear each other, and it loses no acknowledged write. It uses the [Raft](https://raft.github.io/raft.pdf) algorithm for consensus. It is written in TypeScript and needs no package to run. In Turkish the app is called çoğunluk. It includes pre-vote, check-quorum, linearizable reads (ReadIndex), membership changes, leadership transfer, snapshots and exactly-once writes.

In the browser demo a cluster of five servers runs inside the tab. You can shut down the leader, cut links, and watch the logs diverge and join again. Drag the time bar and it rewinds: the cluster is replayed from the same seed, so you can return to any moment and try something else. What you did can be saved and shared as a file.

In a typical partition, two servers are cut off and the old leader among them cannot confirm the writes it took (hatched in the page) because they cannot reach a majority. The other three elect a new leader and commit the same requests in a new term. When the links come back the hatched entries are erased.

## Download

For Windows: [raft-playground.exe](https://github.com/osmantugraseker35-lab/raft-playground/releases/latest/download/raft-playground.exe). Download and double-click; no installation. It is the same page as the browser demo.

It is unsigned, so Windows warns on first launch: "More info", then "Run anyway". It needs WebView2, which Windows 11 includes, and checks GitHub for a new version once at each launch.

If you use the old `cogunluk.exe`, it cannot update itself: download `raft-playground.exe` once by hand. Your saved data stays.

## Running

Needs Node 24 or newer. There is no build step; Node runs the TypeScript files directly.

```
git clone https://github.com/osmantugraseker35-lab/raft-playground
cd raft-playground
```

In three separate terminals, writing `7001`, `7002`, `7003` in turn in place of `7001`:

```
node src/main.ts server --address 127.0.0.1:7001 --data veri/7001 --cluster 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003
```

In a fourth one, to `write`, `read` and see the `status`:

```
node src/main.ts write city Izmir --cluster 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003
node src/main.ts read city --cluster 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003
node src/main.ts status --cluster 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003
```

The same things can be done over HTTP. A server that is not the leader redirects to it with 307.

| Request | What it does |
| --- | --- |
| `GET /k/<key>` | Reads. Returns the last committed value, never an old one. |
| `PUT /k/<key>` | Writes the body. With `?beklenen=<value>` only if the value is that, with `?yoksa` only if the key is absent. |
| `DELETE /k/<key>` | Deletes. |
| `PUT /uyeler` | Changes the cluster's members, one at a time. |
| `GET /durum` | The server's role, term and position in the log. |

A write with no answer may still have been applied. A request sent with the `x-istemci` and `x-sira` headers is not applied twice if repeated with the same headers; `src/client.ts` does this itself.

The command line and server messages are in English; `--lang tr` switches them to Turkish. Over HTTP, send `accept-language: tr` for Turkish errors.

## How it is verified

Bugs in this kind of program show up only when messages are delayed in a certain order and servers crash at a certain moment. So `src/raft` does not use the clock, network or disk itself; they are passed in. The same code runs in the real server, in the page in the browser and in the fault simulation.

In the simulation one seed decides the whole run: 3 or 5 servers, 5 clients, lost, delayed and repeated messages, one-way and two-way partitions, frozen servers, power cut in the middle of a disk write, membership and leader changes. Every run checks:

- There is at most one leader in a term.
- Every server applies the same entries in the same order.
- The history the clients see is linearizable: each operation can be placed at a single moment between its start and its answer.
- When the faults stop, the cluster recovers on its own and every pending request gets an answer.

CI runs 4,000 seeds never tried before each time. A failing seed can be replayed on its own:

```
npm install
npm test
TOHUM_BASI=566 TOHUM=1 node --test test/ariza.test.ts
```

Two bugs the simulation found while this was written:

- A half-written record header was treated as a "corrupt log", and a server that lost power never started again.
- A snapshot delayed on the way deleted entries the server had confirmed after it. It was seen in about one of two thousand runs and could have lost data.

The tests themselves were tested too. 12 bugs were planted in the code on purpose, such as not writing the vote to disk, answering before writing to disk, committing an old term's entry early, not asking the majority before reading. The simulation caught nine, the rule tests in `test/raft.test.ts` the other three.

`test/surec.test.ts` works with real processes: while clients write and read, the leader is killed four times and the history goes through the same check.

## Speed

Three processes on the same Windows machine, 100-byte values. Each write is answered after `fdatasync` has finished on at least two servers. Measure again with `node olcum/yazma.ts`.

| Concurrent clients | Writes/s | Median | Reads/s | Median |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 238 | 4.1 ms | 4,230 | 0.2 ms |
| 16 | 1,466 | 10.8 ms | 11,120 | 1.3 ms |
| 128 | 6,362 | 19.5 ms | 9,876 | 12.0 ms |

Writes get faster with more clients because those arriving together are gathered into a single disk write.

## The code

| Place | What is in it |
| --- | --- |
| `src/raft/` | The algorithm: election, replication, reading, membership change, leader transfer, snapshot |
| `src/storage.ts` | Append-only log, record checksums, dropping a half write |
| `src/kv.ts` | The state commands are applied to and client sessions |
| `src/server.ts` | The server that joins the three, unaware of clock and network |
| `src/node.ts`, `src/links.ts` | Real clock, HTTP interface, connections between servers |
| `src/sim/` | Simulation: clock, network, disk, clients, linearizability checker |
| `src/web/` | The live page |

## Limits

- No authentication or encryption; the servers must stay on a trusted network.
- All data is held in memory and a snapshot is sent in one message. Not suited to hundreds of megabytes.
- A value is at most 1 MB and stored as text.
- Raft does not protect against servers that lie, only against ones that crash, freeze or cannot be reached.

## License

MIT. The font in the page is Barlow Semi Condensed, SIL Open Font License 1.1.

---

# Türkçe: çoğunluk

Tarayıcıda bozup geri sarabildiğin, Raft ile çalışan dağıtık anahtar-değer deposu.

**[Tarayıcıda aç](https://osmantugraseker35-lab.github.io/raft-playground/?lang=tr)** · **[Windows için indir](https://github.com/osmantugraseker35-lab/raft-playground/releases/latest/download/raft-playground.exe)**

[English](#raft-playground) · Türkçe

![Raft Playground, Türkçe arayüz](docs/screenshot-tr.webp)

Birkaç sunucuya yayılmış anahtar-değer deposu. Sunucuların yarısından fazlası ayakta olduğu ve birbirini duyduğu sürece çalışır, yanıtlanmış hiçbir yazmayı kaybetmez. Uzlaşma için [Raft](https://raft.github.io/raft.pdf) algoritmasını kullanır. TypeScript ile yazıldı, çalışırken hiçbir pakete ihtiyacı yok.

**[Tarayıcıda dene](https://osmantugraseker35-lab.github.io/raft-playground/)**: beş sunuculu bir küme sekmenin içinde çalışır. Lideri kapatabilir, hatları kesebilir, günlüklerin ayrışıp yeniden birleşmesini izleyebilirsin. Zaman çubuğunu çekince geri sarar: küme aynı tohumdan yeniden oynatılır, istediğin ana dönüp başka bir şey deneyebilirsin. Yaptıkların kaydedilip dosya olarak paylaşılabilir.

![D ve E öbür üçünden kopmuş, yazdıkları kesinleşmemiş](docs/kume.jpg)

Resimde D ile E kopuk kalmış. D eski lider, aldığı dört yazmayı (taralı) çoğunluğa ulaştıramadığı için onaylamamış. Öbür üçü B'yi seçip aynı istekleri yeni dönemde kesinleştirmiş. Hatlar bağlanınca taralı girdiler silinir.

## İndir

Eski `cogunluk.exe` dosyasını kullanıyorsan kendini güncelleyemez: `raft-playground.exe` dosyasını bir kez elle indir. Kayıtların durur.

Windows için [raft-playground.exe](https://github.com/osmantugraseker35-lab/raft-playground/releases/latest/download/raft-playground.exe): indirip çift tıkla, kurulum istemez. Deneme sayfasının aynısıdır.

Exe imzasız olduğu için Windows ilk açılışta uyarır: "Ek bilgi", sonra "Yine de çalıştır". WebView2 ister, Windows 11'de hazır gelir. Her açılışta bir kez yeni sürüm için GitHub'a bakar.

## Çalıştırma

Node 24 ya da sonrası gerekir. Derleme adımı yok, Node TypeScript dosyalarını doğrudan çalıştırır.

```
git clone https://github.com/osmantugraseker35-lab/raft-playground
cd raft-playground
```

Üç ayrı terminalde, `7001` yerine sırayla `7001`, `7002`, `7003` yazarak:

```
node src/main.ts sunucu --adres 127.0.0.1:7001 --veri veri/7001 --kume 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003
```

Dördüncüsünde:

```
node src/main.ts yaz şehir İzmir --kume 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003
node src/main.ts oku şehir --kume 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003
node src/main.ts durum --kume 127.0.0.1:7001,127.0.0.1:7002,127.0.0.1:7003
```

Aynı işler HTTP ile de yapılır. Lider olmayan sunucu 307 ile lidere yönlendirir.

| İstek | Yaptığı |
| --- | --- |
| `GET /k/<anahtar>` | Okur. Kesinleşmiş son değeri verir, eskisini vermez. |
| `PUT /k/<anahtar>` | Gövdeyi yazar. `?beklenen=<değer>` ile yalnızca değer buysa, `?yoksa` ile anahtar yoksa. |
| `DELETE /k/<anahtar>` | Siler. |
| `PUT /uyeler` | Kümenin üyelerini değiştirir, birer birer. |
| `GET /durum` | Sunucunun görevi, dönemi, günlüğün neresinde olduğu. |

Yanıtı gelmeyen bir yazma uygulanmış da olabilir. `x-istemci` ve `x-sira` başlıklarıyla gönderilen istek aynı başlıklarla yinelenirse ikinci kez uygulanmaz; `src/client.ts` bunu kendisi yapar.

Komut satırı ve sunucu yazıları İngilizcedir, `--lang tr` ile Türkçeye geçer. HTTP'de Türkçe hata için `accept-language: tr` gönderilir.

## Nasıl doğrulandı

Bu tür programların hataları, ancak iletiler belli bir sırayla gecikip sunucular belli bir anda çöktüğünde ortaya çıkar. O yüzden `src/raft` saati, ağı ve diski kendisi kullanmaz, dışarıdan alır. Aynı kod gerçek sunucuda, tarayıcıdaki sayfada ve arıza benzetiminde çalışır.

Benzetimde bir tohum bütün koşuyu belirler: 3 ya da 5 sunucu, 5 istemci, kaybolan, geciken, yinelenen iletiler, tek ve çift yönlü kopmalar, donan sunucular, disk yazmasının ortasında kesilen elektrik, üye ve lider değişiklikleri. Her koşuda şunlar denetlenir:

- Bir dönemde en çok bir lider olur.
- Her sunucu aynı girdileri aynı sırada uygular.
- İstemcilerin gördüğü geçmiş doğrusallanabilir: her işlem, başlangıcı ile yanıtı arasında tek bir anda olmuş gibi dizilebilir.
- Arızalar bitince küme kendiliğinden toparlanır, bekleyen her istek yanıt alır.

CI her seferinde daha önce denenmemiş 4.000 tohum koşturur. Bozulan bir tohum tek başına yeniden oynatılabilir:

```
npm install
npm test
TOHUM_BASI=566 TOHUM=1 node --test test/ariza.test.ts
```

Benzetimin yazarken bulduğu iki hata:

- Yarım yazılmış kayıt başı "bozuk günlük" sayılıyor, elektriği kesilen sunucu bir daha açılmıyordu.
- Yolda gecikmiş bir görüntü (snapshot), sunucunun ondan sonra onayladığı girdileri siliyordu. Yaklaşık iki bin koşunun birinde görüldü, veri kaybına yol açabilirdi.

Testlerin kendisi de denendi. Koda bilerek 12 hata kondu: oyu diske yazmamak, diske yazmadan yanıt vermek, eski dönemin girdisini erken kesinleştirmek, okumadan önce çoğunluğa sormamak gibi. Dokuzunu benzetim yakaladı, kalan üçünü `test/raft.test.ts` içindeki kural testleri.

`test/surec.test.ts` ise gerçek süreçlerle çalışır: istemciler yazıp okurken lider dört kez öldürülür, geçmiş aynı denetimden geçirilir.

## Hız

Aynı Windows makinesinde üç süreç, 100 baytlık değerler. Her yazma en az iki sunucuda `fdatasync` bittikten sonra yanıtlanır. Yeniden ölçmek için `node olcum/yazma.ts`.

| Eşzamanlı istemci | Yazma/sn | Ortanca | Okuma/sn | Ortanca |
| ---: | ---: | ---: | ---: | ---: |
| 1 | 238 | 4,1 ms | 4.230 | 0,2 ms |
| 16 | 1.466 | 10,8 ms | 11.120 | 1,3 ms |
| 128 | 6.362 | 19,5 ms | 9.876 | 12,0 ms |

İstemci sayısı artınca yazmanın hızlanması, aynı anda gelenlerin tek disk yazmasında toplanmasındandır.

## Kod

| Yer | İçinde ne var |
| --- | --- |
| `src/raft/` | Algoritma: seçim, kopyalama, okuma, üye değişikliği, lider devri, görüntü |
| `src/storage.ts` | Sona eklenen günlük, kayıt özetleri, yarım yazmanın ayıklanması |
| `src/kv.ts` | Komutların uygulandığı durum ve istemci oturumları |
| `src/server.ts` | Üçünü birleştiren, saat ve ağdan habersiz sunucu |
| `src/node.ts`, `src/links.ts` | Gerçek saat, HTTP arayüzü, sunucular arası bağlantı |
| `src/sim/` | Benzetim: saat, ağ, disk, istemciler, doğrusallanabilirlik denetleyicisi |
| `src/web/` | Canlı sayfa |

## Sınırlar

- Kimlik doğrulama ve şifreleme yok, sunucular yalnızca güvenilen bir ağda durmalı.
- Bütün veri bellekte durur, görüntü tek iletide gider. Yüzlerce megabaytlık veri için uygun değil.
- Değer en çok 1 MB, metin olarak saklanır.
- Raft yalan söyleyen sunuculara karşı korumaz; yalnızca çöken, donan ve ulaşılamayanlara karşı korur.

## Lisans

MIT. Sayfadaki yazı tipi Barlow Semi Condensed, SIL Open Font License 1.1.
