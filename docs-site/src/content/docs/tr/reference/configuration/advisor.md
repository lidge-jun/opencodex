---
title: Danışman
description: manual, preflight ve kanıta dayalı adaptive politikalarıyla bağımsız uzman danışması.
---

Danışman, worker'ın görevini inceleyen ve tavsiye döndüren bağımsız bir uzman modeldir. Danışmayı uçtan uca OpenCodex sahiplenir: proxy, worker'ın turuna sentetik `advisor` aracını enjekte eder, danışmayı normal yönlendirme otoritesi aracılığıyla kendisi yürütür ve tavsiyeyi geri enjekte ederek özgün worker'ın devam etmesini sağlar. Worker'ın bir şey devretmesine, spawn etmesine veya sağlayıcı kimlik bilgisi taşımasına gerek yoktur.

Bu, alt ajan yüzeyinden farklıdır (bkz. [Ajan yapılandırması](/tr/reference/configuration/agents/)): alt ajanlar, Codex'in işbirliği araçları üzerinden worker tarafından başlatılan delegasyondur. Yönlendirilen worker için danışman, istemcinin görmediği proxy tarafı bir sidecar'dır — hiçbir şey spawn etmeyen bir worker bile tavsiye alabilir.

## Harici istemciler ve tam bağlam

`autoMountMcp` varsayılan olarak `false` değerindedir. Uyumlu rotaları izlemek için `ocx advisor set --auto-mount-mcp on`, istemci seçmek için `--mcp-clients <ids>` kullanın. `auto` açık listeyi temizler, `none` hiçbir istemci seçmez. Harici istemciler `ocx advisor mcp` üzerinden `consult_advisor` kullanabilir veya `ocx advisor consult --question "..."` ile başlayıp `ocx advisor consult --consultation-id <id>` ile sonucu sorgulayabilir. Güncel onay gerekir.

`context` sınırlı bağlam paylaşır. `question-only` yalnızca soruyu gönderir ve otomatik danışmaları duraklatır. `full` sınırları genişletir. Yerel döküm hem CLI hem de yönetim API’si üzerinden yalnızca `full` modunda eklenebilir. Operatör, ilgili dökümü CLI’da `--task-id` ile veya yönetim API’sinde `sessionId`, `taskId` ya da `transcriptPath` (izin verilen bir yol) ile seçer. MCP kimlikleri yalnızca uyarlamalı politikanın danışma sınırını uygulamak için kullanılır. MCP kullanırken gerekli bilgileri `question-only` modunda `question` alanına, `context` ve `full` modlarında ise `context` alanına yazın. Döküm bulunursa içeriği ve araç sonuçları danışman sağlayıcısına gönderilebilir.

`timeoutMs` hareketsizlik sınırıdır ve gelen veri sayacı sıfırlar. Toplam üst sınır `max(4 × timeoutMs, 600000 ms)` değeridir; varsayılan 600000 ms, ayarlanabilir azami değer 1800000 ms'dir.

## Yalnızca soru

Tekrarlanan girdiyi azaltmak için Advisor sayfasındaki yalnızca soru seçeneğini açın veya çalıştırın:

```sh
ocx advisor set --context-mode question-only
```

Bu mod yalnızca sabit bir talimat ve çalışanın sorusunu gönderir (en fazla 2.000 karakter ve kesilme bildirimi). Görev, geçmiş, araç sonuçları, katalog, çalışan kimliği veya onarım kanıtı eklenmez. Çalışan gerekli bilgileri soruya eklemelidir. Boş sorular sağlayıcı çağrısı yapılmadan reddedilir. Otomatik preflight ve adaptive danışmalar duraklatılır; onay ve mevcut çağrı sınırları geçerlidir. Varsayılan `context` modu aşağıdaki davranışı korur. `--context-mode context` ile geri dönülebilir.

## Yapılandırma

Kontrol panelindeki **Advisor** sayfasında katalogdan model seçin. Yerel, sağlayıcı, hesap, özel model ve combo tanımlayıcıları aynen kaydedilir. Devre dışı veya ilk seçimi bekleyen modeller yeni seçenek olarak sunulmaz. Listede bulunmayan kayıtlı tanımlayıcı, değiştirilene veya temizlenene kadar uyarıyla korunur. Yükleme hatası seçimi korur ve yeniden deneme sunar. Metin önerisi verebilen bir model seçin; katalog danışma uyumluluğunu garanti etmez. CLI ve API, yönlendiricinin desteklediği model dizelerini kabul etmeye devam eder.

```json
{
  "advisor": {
    "enabled": true,
    "model": "gpt-6-astra",
    "effort": "max",
    "policy": "preflight",
    "contextSharingConsent": "v1"
  }
}
```

| Alan | Tür | Varsayılan | Anlam |
| --- | --- | --- | --- |
| `enabled?` | `boolean` | `false` | Ana anahtar. Kapalıyken istek yolunda hiçbir danışman davranışı olmaz. |
| `model?` | `string` | — | Uzman model. Yönlendiricinin kabul ettiği herhangi bir model dizisi: çıplak yerel model (`gpt-6-astra`), açık `provider/model` (`anthropic/claude-sonnet-4-6`, `xai/grok-...`) veya hesap nitelemeli yerel model. Sağlayıcılar arası tam desteklenir. |
| `effort?` | `string` | `"max"` (`goal` için ayarlanmamışsa `"low"`) | Danışman çağrısının muhakeme düzeyi (`low`–`ultra`). |
| `policy?` | `"manual" \| "preflight" \| "adaptive" \| "goal"` | `"manual"` | Ne zaman danışılır. |
| `contextMode?` | `"context" \| "full" \| "question-only"` | `"context"` | Bağlam paylaşımı. `question-only` çalışanın açık sorusunu gerektirir ve otomatik danışmaları duraklatır. |
| `maxConsultationsPerTask?` | `integer` | `3` | Uyarlanabilir görev bütçesi: manuel çağrılar dahil 1–3 deneme. |
| `timeoutMs?` | `number` | `600000` | Loopback danışma zaman aşımı. |
| `contextSharingConsent?` | `"v1"` | yok | Yapılandırılmış danışman sağlayıcısına görev bağlamını gönderme onayı. Güncel değer yalnızca `"v1"`. Yok, eskimiş veya başka bir değer görev içeriğinin gönderilmemesi demektir. `enabled: true` bu onay değildir. |

Panodaki **Advisor** sayfası veya `ocx advisor status|on|off|set --model <model> --effort <effort> --policy <manual|preflight|adaptive|goal>` ile yönetin.

`goal` CLI ile yapılandırılır ve yalnızca desteklenen otomatik Codex hedef devamlarında ilerlemeyi ve tamamlanma adaylarını değerlendirir. Son doğrulama ve hedef durumu ana modelin sorumluluğundadır. [English reference](/reference/configuration/advisor/#goal-review).

Güncel onay yokken `ocx advisor on` sağlayıcılar arası gönderimi açmaz: açıklamayı basar ve durur. `ocx advisor on --ack-context-sharing` ile `ocx advisor consent` `v1` kaydeder. `ocx advisor consent --revoke` onayı kaldırır. Henüz gönderilmemiş danışmalar engellenir, ancak gönderilmiş bir danışma iptal edilemez ve proxy'den ayrılmış bağlam geri alınamaz. `ocx advisor set` onay vermez. Panodaki onay kutusu önceden işaretli değildir.

## Politikalar

- **`manual`** — yalnızca worker sentetik `advisor` aracını açıkça çağırdığında danışılır. Çağrı proxy tarafından yakalanır, istemciye hiç gösterilmez ve yerel araç olarak yürütülmez.
- **`preflight`** — OpenCodex ayrıca görev başına bir danışmayı otomatik olarak dener. Worker ilk yönelim kanıtını (son kullanıcı mesajından sonra bir asistan araç çağrısı VEYA araç sonucu) ürettikten sonra, worker aracı hiç çağırmasa da proxy uzmana danışır ve worker'ın bir sonraki turundan önce tavsiyeyi enjekte eder. Tetikleyici deterministik, belgelenmiş bir yaklaşımdır; anlamsal bir "takıldı" dedektörü değildir. Danışma başarısız olursa worker çalışmaya devam eder. Yeniden deneme süresi hatanın nedenine bağlıdır.

## Onay

Operatör bağlam paylaşımı onayı `v1` kaydetmeden görev bağlamı gönderilmez. Onay sürümlüdür: açıklama genişlerse bu izin yeniden kullanılmaz, `v2` gerekir. Çalışma zamanı bunu zorlar. Eksik veya eskimiş değer danışmanı çalışmaz kılar (`advisor_context_sharing_consent_required`) ve kodlama isteğini düşürmez. Worker, danışman modeli ve görev metnindeki bir dize onay veremez.

## Danışmanın gördüğü şey

Bir danışma şunları gönderebilir:

- son kullanıcı isteği
- ayrıştırılmış konuşmada görünen kullanıcı, asistan ve geliştirici metni
- araç çağrıları ve argümanları
- araç sonuçları
- worker araç kataloğu ve açıklamaları
- worker kimliği ve yapılandırılmış danışman modeli
- worker `advisor()` çağırdığında isteğe bağlı odak sorusu

Yapılandırılmış danışman sağlayıcısı, worker sağlayıcısından farklı olabilir.

Danışmalar hem çağıranın yakalanan API anahtarı model kapsamına, ücretli combo onayına ve cihaz yedekleme sınırlarına, hem de Advisor'ın kendi kabul anahtarının ana makine sınırlarına uyar: ayarlıysa `OPENCODEX_API_AUTH_TOKEN` veya bu proxy'nin kabul ettiği hizmet belirteci dosyası, aksi halde yapılandırılmış ilk API anahtarı. Anahtar sırası yalnızca bu son durumda önemlidir: Advisor modeline ulaşabilen bir anahtarı başa koyun, aksi halde her danışma kullanılamaz. Bir ortam veya hizmet belirteci ayarlıysa danışmayı o belirteç belirler. Bu kurallar combo seçimlerine, iç içe karar modellerine ve yeniden denemelere de uygulanır. Bu kurallar danışmayı engellerse worker tavsiye almadan çalışmaya devam eder.

Örneğin `allowMeteredComboTargets: false` olan bir `laptop` anahtarı Advisor üzerinden ücretli combo hedeflerine harcama yapamaz ve `fallback.devices.laptop.provider: false` Advisor'ın sağlayıcı yedekleme adımlarını da engeller. Anahtarsız bir loopback çağıranı yine de combo'nun `allowMeteredTargets: true` onayına ihtiyaç duyar. Her iki anahtar da `allowMeteredComboTargets: true` ayarlarsa ve combo `allowMeteredTargets: true` ayarlarsa, Advisor ücretli hedefleri genel bir bağlamanın loopback dinleyicisi üzerinden de kullanabilir. Sunucu çağıran politikasını isteği doğruladığı anda, gövde kapasitesini beklemeden veya gövdeyi okumadan önce yakalar; sonraki anahtar veya yedekleme düzenlemeleri o danışmayı genişletemez. Bu, yönlendirilmiş görsel yardımcıları, compact isteklerini ve karar modellerini ve bir WebSocket turundaki her aday yeniden denemesini de kapsar. Her yeni WebSocket turu kendi politikasını yakalar.

OpenCodex bu isteme sağlayıcı API anahtarlarını, Authorization başlıklarını, OAuth belirteçlerini, yalnızca arka uca ait yapılandırma sırlarını, süreç ortamını veya gizli düşünce zincirini koymaz. Şifreli sağlayıcıya özel akıl yürütmeyi çözüp iletmez. **Görev içeriği sırlardan arındırılmaz.** Göreve yapıştırılan bir anahtar, araçların okuduğu dosyadaki bir sır veya bir aracın ya da günlüğün yazdırdığı belirteç gönderilebilir. OpenCodex genel bir DLP çalıştırmaz.

## Yetki

Elle danışma, worker'ın kendisinin yaptığı `advisor` çağrısının araç sonucudur. Sonuç bir JSON nesnesidir. `advice` alanı danışman modelinin metnidir. `status` alanını çalışma zamanı yazar.

fetch tabanlı web arama turlarında arama döngüsü, yalnızca geçerli `tool_choice` izin veriyorsa sentetik `advisor` aracını sunar ve elle danışma çağrılarını yakalar. `allowed_tools` seçimini `web_search` ile sınırlamak, elle danışmaya izin vermez. Barındırılan aramayı etkinleştirmek bu araç izinlerini genişletmez.

Otomatik tavsiyenin alıntılanmış JSON içeriği ayrı bir user rolü danışma mesajında taşınır. Developer mesajında yalnızca sabit çalışma zamanı yönergesi kalır; danışmanın ürettiği metin developer/system içeriğine girmez. OpenAI Chat ve Anthropic bunu sahte araç çağrısı olmadan destekler. JSON alıntılama yapısal kaçışı ve alan sahteciliğini önler; doğal dildeki saldırılara karşı kusursuz yalıtım sağlamaz. Özel bir protokol tavsiyeyi kullanıcı isteğinden daha açık ayırabilir. Her istekte en fazla üç danışma ve dört worker sürdürmesi vardır. Danışma sınırında advisor aracı kaldırılır; yinelenen çağrıya sınır sonucu ile yalnızca bir son sürdürme verilir. Sonraki çağrı yeni gönderim yapılmadan 502 advisor_continuation_limit ile biter. Boş tamamlama tekrarları da aynı sınırı paylaşır.

Bastırma, danışmanın dizelerini okumaz. Otomatik yineleme ayıklama sunucunun defterine aittir. Taşıma metnini kopyalayan bir developer iletisi de preflight'ı bastırmaz.

## Maliyet ve hesap

Her danışma gerçek bir ek model çağrısıdır. Worker'ın token sayılarına asla katılmaz; **danışman modeli** altında kullanımda görünür ve her danışma tetikleyici, süre, durum ve kullanımı içeren bir `[advisor]` günlük satırı yazar — böylece bir danışman çağrısı her zaman günlüklerden kanıtlanabilir.

## Hata davranışı

Hız sınırı, erişim reddi veya model reddi doğrulandığında OpenCodex aynı görev ve ayarlar için otomatik danışmayı ve sentetik Advisor araç çağrılarını en az bir saat duraklatır. `Retry-After` daha uzun bir süre belirtiyorsa bu süreyi bekler. Çalışan model yinelenen otomatik hata bildirimleri olmadan görevine devam eder. Önceden istenmiş araç çağrısına kısa bir sonuç döner. Kararlı bir görev kimliği yoksa duraklama yalnızca o istek için geçerlidir. Ayarlar değiştiğinde yeniden denenebilir. CLI veya MCP üzerinden açık danışma istekleri kullanılabilir. Zaman aşımı gibi diğer hatalarda mevcut kullanılamama bildirimi korunur. İptal, devre dışı bırakma, model eksikliği veya geçerli onayın bulunmaması otomatik bildirim oluşturmaz. Onay olmadan yapılan elle çağrı, bağlam göndermeden onay gerektiğini bildirir. Oturumun ana modeli değişmez.

Harici bir danışma başarısız olur ve yeniden denemeden önce bir bekleme süresi belirlenirse API, `backoffStartedAt` (milisaniye cinsinden Unix zamanı) ve `backoffMs` (milisaniye cinsinden süre) değerlerini döndürür. MCP iletisi, otomatik yeniden denemelerden hangi saate kadar kaçınılması gerektiğini UTC olarak gösterir. Tarih desteklenen aralığın dışındaysa bekleme süresini belirtir. Aynı kimlikle sonucu sorgulamak bu süreyi uzatmaz ve ek deneme hakkı harcamaz. Uyarlanabilir ilkede yeni bir danışma ayrı bir deneme sayılır.

Danışma tamamlandıktan sonra 30 dakika boyunca aynı proxy üzerinden sonucu sorgulayabilirsiniz. Proxy, sonraki bir danışmayı veya sonuç sorgusunu işlerken süresi dolmuş kayıtları siler. Kimliğin süresi dolduğunda veya proxy yeniden başlatıldığında sonuç sorgusu `404` döndürür ve soruyu yeniden göndermez.

## PR1 sınırlamaları

- Yerel OpenAI passthrough turları (ChatGPT havuzu worker'ları) sentetik aracı almaz; danışman desteği yönlendirilen (çevrilen) sağlayıcıları kapsar. Preflight danışması run-turn bağdaştırıcılarına uygulanır; araç uygulanmaz.
- Çevrilen `/v1/messages` istekleri (örneğin çevrilen bir sağlayıcıya yönlendirilen Claude Code), `/v1/responses` ve `/v1/chat/completions` gibi sentetik aracı ve preflight danışmasını alır. Aynı `policy` ve bağlam paylaşımı onayı kuralları geçerlidir ve ayarlar güncel yapılandırmadan okunur; bu yüzden onayın geri alınması, devam eden isteklerin henüz gönderilmemiş bir danışma başlatmasını engeller. Gönderilmiş bir danışmayı iptal etmez ve proxy'den ayrılmış bağlamı geri almaz.
- Anlamsal takılma algılama, tamamlanma incelemesi, yükseltme katmanları, çoklu danışman veya oylama yoktur.
- Preflight tekilleştirme defteri süreç içindedir; proxy yeniden başlatıldıktan sonra devam eden bir görev bir preflight danışması daha alabilir.

## Kanıta dayalı uyarlanabilir danışma ve etkinlik

`adaptive`, ilk danışmaya ek olarak aynı çalışma dizinindeki aynı doğrulama başarısız olduğunda, sonraki dosya düzenlemesi tamamlandığında ve yeni doğrulama tekrar başarısız olduğunda danışır. Başarı hata durumunu temizler; düzenleme öncesinde başlayan kontrol onarım sonrası deneme sayılmaz. İlk danışma ve başarısız onarım ayrı ayrı tekilleştirilir. Otomasyon sabit bir konuşma kimliği gerektirir. Eşleşen araç çağrıları/sonuçları ve açık çıkış kodu gerekir. Karmaşık betikler, toplu çağrılar, shell düzenlemeleri ve belirsiz çıktılar tetiklemez.

`ocx advisor set --policy adaptive --max-consultations 2` ile ayarlayın. Manuel ve otomatik denemeler görev başına 1–3 bütçesini paylaşır. Sunucu göndermeden önce `OPENCODEX_HOME/advisor-budget.sqlite` dosyasına rezervasyon yazar; yeniden başlatma veya worker değişimi sayacı sıfırlamaz. Yalnızca görev özetleri, sayaçlar ve süreler tutulur: ilk denemeden itibaren 24 saat, en fazla 512 görev. Bütçe kullanılamıyorsa worker devam eder. Gönderilen başarısız veya iptal edilen çağrılar ücretlenmiş olabileceğinden rezervasyon iade edilmez. Sabit kimlik yoksa yalnızca istek düzeyinde sınırlı manuel çağrılar kullanılabilir.

Advisor sayfası ve `ocx advisor activity --json` (`GET /api/advisor/activity`), bu işlemin son 24 saatinden en fazla 100 meta veri kaydını gösterir. Görünür sayfa beş saniyede bir yenilenir. Neden, durum, modeller, süre, bildirilen girdi/çıktı tokenları, istenen ve adaptörün eşlediği akıl yürütme düzeyi gösterilir. Görev metni, komutlar, tavsiye veya konuşma kimliği tutulmaz; yeniden başlatmada kayıtlar silinir. Eşleme gönderilen parametreyi gösterir, sağlayıcının iç akıl yürütmesini garanti etmez. Eksik veriler bilinmiyor olarak kalır; tavsiye benimsenmesi ve kesin maliyet çıkarılmaz.
