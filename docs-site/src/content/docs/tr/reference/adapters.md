---
title: Adaptörler
description: Sağlayıcı adaptörleri — her birinin neyi hedeflediği, istekleri nasıl oluşturduğu ve kendine özgü yanları.
---

Bir **adaptör**, opencodex'in dahili istek/yanıt modeli ile bir sağlayıcının hat
formatı arasında çeviri yapar. Her adaptör `ProviderAdapter` arayüzünü
(`src/adapters/base.ts`) uygular:

```ts
interface ProviderAdapter {
  name: string;
  buildRequest(parsed, incoming?): AdapterRequest | Promise<AdapterRequest>;
  fetchResponse?(request, context): Promise<Response>;   // özel yeniden deneme/aktarım
  parseStream(response): AsyncGenerator<AdapterEvent>;
  parseResponse?(response): Promise<AdapterEvent[]>;   // akışsız
  runTurn?(parsed, incoming, emit): Promise<void>;      // çift yönlü aktarım
}
```

`buildRequest`, bir `OcxParsedRequest`'i bir yukarı akış HTTP isteğine indirir;
`parseStream` / `parseResponse`, sağlayıcının yanıtını tekrar dahili
`AdapterEvent`'lere yükseltir. `fetchResponse`, bir adaptörün yeniden
denemelere/zaman aşımlarına sahip olmasına izin verirken `runTurn`, tek bir HTTP
getirmesini takip eden tek bir yanıt akışı olarak temsil edilemeyen aktarımları
destekler. [`bridge.ts`](/tr/reference/architecture/#köprü-bridge) daha sonra
olayları Responses SSE'ye dönüştürür.

## `openai-chat`

**Hedefler:** OpenAI **Chat Completions** (`POST {baseUrl}/chat/completions`;
`baseUrl` üzerindeki sondaki `/chat/completions` veya `/` önce kaldırılır) ve
her uyumlu sağlayıcı — xAI, Kimi, DeepSeek, GLM, Groq, OpenRouter, Ollama (yerel) ve daha fazlası.
**Kimlik Doğrulama:** `key` (Bearer).

- Dahili mesajları OpenAI rollerine dönüştürür; araçları `{type:"function",
  function:{…}}` ve `tool_choice` (`auto`/`none`/`required` veya adlandırılmış
  bir fonksiyon) ile eşler.
- **Araç sonucu görselleri**, `role:"tool"` içeriği salt metin olduğundan, araç
  turu kapandıktan sonra yayınlanan bir takip kullanıcı vizyon mesajında
  (`image_url` parçaları) gider; `[image]` işaretçisi çapa olarak araç mesajında
  kalır.
- Yönlendirilen modellerin OpenAI olduğunu iddia etmemesi için **Codex'in GPT-5
  kimlik istemini** modelden bağımsız bir girişe **yeniden yazar**.
- Tam bir katman kullanılamadığında **`reasoning_effort`'ı modelin bildirilen
  alt kümesine sabitler**; bir sağlayıcı açıkça bir takma ad yapılandırmadıkça
  `xhigh` ve `max` ayrı etiketler olarak kalır. Adaptör,
  `provider.noReasoningModels` içindeki kimlikler için bunu **tamamen atlar**.
- `delta.content` (metin), `delta.reasoning_content` (düşünme) ve
  `delta.tool_calls[]` akışını sağlar; `usage` toplar.
- ClinePass, canlı olarak doğrulanmış `reasoning: { enabled: true, effort }` (veya akıl yürütme devre dışı bırakıldığında `{ enabled: false }`) ağ
  geçidi formatını kullanır; genel API belgeleri şu anda bu istek şeklini
  belirtmemektedir. Adaptör istenen `low`, `medium`, `high`, `xhigh` ve `max` katmanlarını
  korur, `delta.reasoning_content` veya `delta.reasoning`'den gelen akıl
  yürütme farklarını kabul eder, `stream_options.include_usage` ile akışlı
  kullanım ister ve akışsız yanıt zarflarından kullanımı okur.

## `ollama-native`

**Hedefler:** OpenAI uyumlu yüzey yerine Ollama'nın kendi **Chat API'si** (`POST /api/chat`).
Yerleşik `ollama-cloud` sağlayıcısı kayıt defteri tarafından bu adaptöre seçilir; ayrıca ayrı adlı
özel veya kendi kendine barındırılan bir Ollama sağlayıcısında `adapter: "ollama-native"` ile
yapılandırılabilir.
**Kimlik Doğrulama:** bulut/özel hedefler için `key` (Bearer). Loopback veya `authMode: "local"`
hedeflerine kimlik bilgisi gönderilmez.

- **Kayıt defteri seçimi belirleyicidir.** Yerleşik `ollama-cloud` satırı, `/v1/models` canlı
  keşfi için `https://ollama.com/v1` temel URL'sini korurken çıkarım
  `POST https://ollama.com/api/chat` üzerine normalleştirilir. Sağlayıcı satırındaki yapılandırılmış
  `adapter` değeri atılır. Sıradan yerleşik yerel Ollama `openai-chat` üzerinde kalır; yerel veya
  self-hosted bir hedef için `ollama-native` seçmek açık bir sağlayıcı yapılandırma kararıdır ve
  ana bilgisayara göre belirlenir, böylece Ollama olmayan bir hedef hiçbir zaman sessizce
  yeniden yazılmaz.
- **Model meta verileri:** `/v1/models` model başına meta veri taşımaz; bu yüzden kanonik Ollama
  Cloud için sağlayıcı, keşfedilen her kimliği *sınırlı* bir `POST /api/show` ile zenginleştirir
  (yanıt başına 256 KiB, istek başına 8 sn, eşzamanlılık 4, 48 istek, tüm aşama için 12 sn süre) ve
  gerçek bağlam penceresi ile vision yeteneğini doldurur. show isteği aynı kaynaktadır ve asla bir
  yönlendirmeyi izlemez; hata yalnızca o modeli düşürür, keşfi asla bozmaz.
- **Akış:** Ollama'nın yerel NDJSON'u. Metin ve `message.thinking` delta'ları geldikçe iletilir;
  bir tur yalnızca `done: true` terminal kaydında tamamlanır ve tamponlanmış `done: false` ya da
  eksik terminal, kısmi metni ve araç çağrılarını tamamen bastırır.
- **Reasoning:** Ollama'nın yerel `think` alanına (`low`/`medium`/`high`/`max` ve booleans)
  eşlenir, modelin duyurulan merdivenine kırpılır ve üst katmanda yapılandırılan `__omit__`
  sentinel semantiğine uyar.
- **Görseller:** model vision destekliyorsa mesajın `images` dizisinde yerel olarak gönderilir;
  video yanlış gönderilmek yerine reddedilir ve uzak görsel URL'leri alınmaz.
- **Araçlar:** Ollama'nın yerel biçiminde bildirilir; akış halindeki araç çağrıları `arguments`
  alanı nesne olan bütün çağrı kayıtlarıdır ve araç sonucu yeniden oynatma, çağrı kimliği ve araç
  adına göre sıkı şekilde eşleştirilir. `tool_choice: "none"` ve `auto` normal çalışır;
  **`required` veya tam adlandırılmış seçim fail closed** olur, çünkü Ollama'nın `/api/chat`
  arabiriminde bunu dayatacak bir `tool_choice` alanı yoktur.
- **Yapılandırılmış çıktı kanonik Ollama Cloud'da reddedilir.** Ollama şu anda yapılandırılmış
  çıktıyı Cloud'da desteklemediğini belgeliyor ve Cloud `format` alanını zorunlu kılmıyor; bu
  yüzden OpenCodex, şema tanımlı bir isteğe karşılık serbest metin döndürmek yerine isteği kapatarak
  başarısız kılar. Yerel ve özel `ollama-native` uç noktaları Ollama'nın yerel `format` eşlemesini
  korur (`json_object` → `"json"`, `json_schema` → şema nesnesinin kendisi).

## `openai-responses`

**Hedefler:** OpenAI **Responses API**. **`passthrough: true`** — ham istek
gövdesini iletir ve yanıtı **çevrilmemiş** olarak geri akışlar.
**Kimlik Doğrulama:** `forward` (arayanın başlıklarını iletme) veya `key`.

`key` kimlik doğrulaması için [`retryOn429`](/tr/reference/configuration/)
burada da geçerlidir: akış öncesi bir 429, çevrilen `openai-chat` / Anthropic
istek yolunda olduğu gibi herhangi bir işlemden önce aynı anahtar üzerinde aynı
isteği bekler ve yeniden oynatır. Özel `runTurn` aktarımları HTTP yeniden deneme
döngüsünün bir parçası değildir.

- DeepSeek'in durum bilgisi olmayan Responses ayrıştırıcısı sağlayıcı kapsamlı
  geçmiş normalleştirmesi alır: kanca ile enjekte edilen bağlam belirsiz olmayan
  bir araç çağrısı/sonuç grubundan sonra taşınır. Paralel çağrılar eşleşen
  çıktılarından önce gruplandırılmış olarak kalır, böylece her çağrı akıl
  yürütme taşıyan asistan turunda kalır. Toleranslı sağlayıcılar ve belirsiz
  yinelenen, eksik veya sıra dışı çağrı kimlikleri orijinal girdi sıralarını
  korur.

- `forward` URL'si → `{baseUrl}/responses`. Bir `key` sağlayıcısı varsayılan
  olarak eski `{baseUrl}/v1/responses` yapısını kullanır.
- Bir `key` sağlayıcısı doğrulanmış bir göreli `responsesPath` ayarlayabilir;
  adaptör `baseUrl`'den sondaki bir eğik çizgiyi kaldırır ve
  `{trimmedBaseUrl}{responsesPath}` gönderir. Ark Agent Plan için
  `responsesPath: "/responses"` ile `baseUrl:
  "https://ark.cn-beijing.volces.com/api/plan/v3"` kullanın.
- `forward` modunda yalnızca güvenli bir başlık izin listesi iletilir
  (`FORWARD_HEADERS`): yetkilendirme, ChatGPT hesap kimliği ve OpenAI
  beta/originator/oturum başlıkları. Bu, [sidecar'ları](/tr/guides/sidecars/) da
  çalıştıran ChatGPT girişi yoludur.

## `anthropic`

İsteğe bağlı OAuth uyumluluğu ve sistem talimatlarının önceliğini kaybetmesi için [İngilizce kaynak belgeye](/reference/adapters/#anthropic) bakın.

**Hedefler:** Anthropic **Messages** (`/v1/messages`).
**Kimlik Doğrulama:** `key` (varsayılan olarak `x-api-key` veya
`apiKeyTransport: "bearer"` ile `Authorization: Bearer`) veya `oauth` (Claude
Pro/Max için Bearer + `anthropic-beta`).

- Mesajları Anthropic içerik bloklarına (metin, base64 görsel, `tool_use`,
  `thinking`) dönüştürür.
- **Genişletilmiş düşünme matematiği:** Anthropic `max_tokens >
  thinking.budget_tokens` gerektirir. Adaptör akıl yürütme çabasını bir bütçeye
  (en az 1024 … en çok 32000) eşler, ardından çıktı payı ile güvenli bir
  `max_tokens` hesaplar ve düşünme etkinleştirildiğinde
  **`temperature`/`top_p`'yi bırakır** (Anthropic orada bunları yasaklar).
- **Uyarlanabilir thinking gösterimi:** uyarlanabilir thinking modellerine (Opus 4.7+, Sonnet 5, Fable) `thinking.display: "summarized"` gönderilir; böylece uzun bir düşünme, Chat ve Responses istemcilerine dakikalarca heartbeat yerine reasoning deltaları olarak ulaşır. Reasoning özetini gizleyen bir istek (`reasoning.summary: "none"`) sağlayıcının varsayılanını korur. Ancak `api.anthropic.com` üzerindeki Opus 5.5 ve sonrası varsayılan olarak `display: "updates"` kullanır; açıkça `reasoning.summary: "concise"` veya `"detailed"` gönderildiğinde updates betası olmadan `"summarized"` seçilir. Bkz. [Opus 5.5 ilerleme güncellemeleri](/guides/providers/#claude-opus-55-progress-updates).
- **Yapılandırılmış çıktı:** `type: "json_schema"` içeren Responses
  `text.format` ve Chat Completions `response_format` istekleri Anthropic
  `output_config.format` haline gelir. Format, uyumlu bir
  `output_config.effort`'ı koruyarak mevcut bir uyarlanabilir düşünme çıktı
  yapılandırmasıyla birleşir. Yönlendirilen Anthropic Messages istekleri
  saklanan OAuth çevirisi aracılığıyla aynı formatı korur. Adaptör, Anthropic
  TypeScript SDK'sının desteklenen JSON Şeması alt kümesini yansıtır:
  desteklenmeyen kısıtlamalar model rehberliği olarak `description` içine
  taşınır, `oneOf` `anyOf` haline gelir ve nesne şemaları `additionalProperties:
  false` alır. Bir kök `$ref`, yerel referansın çözümlenebilir kalması için
  bitişik `$defs`'ini korur. Şema `name`, zarf `description` ve `strict` gibi
  OpenAI zarf alanları Anthropic hat formatının bir parçası değildir. Şemasız
  JSON nesne modunun Anthropic eşdeğeri yoktur ve çevrilmez.
- Her zaman `anthropic-version: 2023-06-01` gönderir. `content_block_delta`
  (`text_delta`, `thinking_delta`, uyumlu `reasoning_delta`, `input_json_delta`)
  akışını sağlar. SSE kod çözücü getirme parçaları boyunca olay durumunu korur
  ve sonunda yeni satır olmayan bir terminal `message_stop`'u kabul eder.
- İstemci araçlarına sahip yönlendirilmiş Anthropic Responses turları için
  sınırlı bir terminal koruyucusu, kullanıcının bir eylem talep ettiği ancak
  Claude'un bir yürütme iddiasıyla ve hiçbir araç çağrısı olmadan bittiği yüksek
  güvenilirlikli durumu algılar. En fazla bir dahili devam gerçekleştirir;
  normal yanıtlar, açıklama soruları, araç kullanan turlar ve aktarımı
  tamamlanmamış yanıtlar otomatik olarak yeniden denenmez.

## `google`

**Hedefler:** Google **Gemini**, **Vertex AI** ve Antigravity **Cloud Code
Assist**. AI Studio `/v1beta/models/{model}:streamGenerateContent` kullanır;
diğer modlar yerel Google uç noktalarını kullanır.
**Kimlik Doğrulama:** `googleMode` tarafından seçilen API anahtarı, Vertex ADC
veya Google Antigravity OAuth.

- Sistem istemi → `systemInstruction`; mesajlar → `contents[]` (asistan →
  `model`); araçlar → `functionDeclarations`. Veri-URL görselleri →
  `inline_data`.
- Gemini araç çağrısı kimliklerini atladığında bunlar sentezlenir. Vertex ve
  Antigravity, araç sonucu devamlarının Gemini akıl yürütme sürekliliğini
  koruması için donuk `thoughtSignature` değerlerini korur ve yeniden oynatır.
  İmza önbelleğinin anlık görüntüsü yapılandırma dizinine alınır, böylece
  devamlar proxy yeniden başlatmalarında da hayatta kalır.
- **Satır içi görsel çıktısı:** model açık görsel yetenekli sohbet
  kimliklerinden biri olduğunda (`gemini-3.1-flash-image`,
  `gemini-2.0-flash-preview-image-generation` veya
  `gemini-3-pro-image-preview`), adaptör `responseModalities: ["TEXT", "IMAGE"]`
  gönderir. `gemini-3-pro-image` gibi bağımsız medya oluşturma kimlikleri dahil
  edilmez. Döndürülen `inlineData` parçaları yapılandırılmış OpenCodex
  `artifacts/` dizini altında somutlaştırılır ve kimliği doğrulanmış donuk
  `/v1/opencodex/artifacts/<id>` rotasına markdown görsel bağlantıları olarak
  açığa çıkarılır (`file:` URI'leri veya ana bilgisayar dosya sistemi yolları
  değil). Her görsel 50 MB ve her yanıt 100 MB çözülmüş veri ile
  sınırlandırılmıştır; hatalı biçimlendirilmiş base64 yükleri reddedilir. Sayı
  200 dosyayı aştığında yapılar otomatik olarak budanır.

## `kiro`

**Hedefler:** Kiro tarafından kullanılan Amazon CodeWhisperer Streaming
`GenerateAssistantResponse` hizmeti (`https://runtime.{region}.kiro.dev/`).
**Kimlik Doğrulama:** Kiro kimlik bilgisinden bölge/profil meta verileriyle
birlikte Bearer olarak Kiro OAuth erişim belirteci.

`meteringEvent` kredileri `providerCredits` içinde ölçülür: bir fiziksel yanıttaki son değer tutulur, ayrı ücretlendirilen gönderimler ise isteğin toplam harcamasına eklenir. Tokenlardan kredi tahmini yapılmaz.

Bir istek hesaba kabul edildikten sonra proxy, hesabın model listesini bölgesel yönetim
hizmetinden arka planda okur. Gözlenen modeller yerleşik listeye eklenir; boş veya tanınmayan
yanıt son geçerli listeyi korur. Üyelik yalnızca uygun hesaplar arasında tercih sağlar; bilinmeyen
model kimlikleri de üst hizmete gönderilir. Bildirilen giriş sınırları bağlam penceresini
bilgilendirir ve kısmi kanıtta yerleşik sınır kullanılır. Henüz hizmet vermemiş hesaplarda
model listesi kanıtı bulunmayabilir.

- Kiro `conversationState` oluşturur, Codex araçlarını ve araç sonuçlarını eşler
  ve Kiro hattı tarafından desteklenen görsel bloklarını gönderir.
- `application/vnd.amazon.eventstream` kodunu çözer, metin/düşünme/araç
  olaylarını yeniden oluşturur, kesilmiş araç JSON'ını algılar ve yukarı akış
  belirteç sayılarını döndürmediği için kullanımı tahmin eder.
- İstek başına en fazla 48 istemci aracı ve 96 KB dönüştürülmüş araç JSON'ı gönderir, her araç
  açıklamasını 1.024 karaktere (`gpt-5.6-sol` için 9.216) kısaltır. Tool search ile yüklenen
  araçlar ve Codex code-mode yürütme aracı önce alınır, atlanan araçlar modele bildirilir. Proxy
  ortamında `OCX_KIRO_TOOL_BUDGET=off` tüm istemci kataloğunu, `OCX_KIRO_TOOL_DESCRIPTION_LIMIT=off`
  tam açıklamaları göndermenizi sağlar. İkisi de istek dönüştürülürken okunur, tüm Kiro modellerine
  uygulanır ve diğer sınırları değiştirmez. Bütçeyi kapatmak sınırın kendisini ortadan kaldırır:
  önceliklendirilecek ya da atlanacak bir şey kalmaz. Bildirilen tüm araçlar bildirim sırasıyla
  gönderilir, atlama bildirimi kaybolur ve Kiro'nun kabul ettiğinden fazlasını bildiren istemci
  kırpılmış katalog yerine yukarı akıştan `ValidationException` alır. İstek boyutu da istemci
  kataloğuyla birlikte büyür. Bu anahtarlar daha büyük isteği kabul ettiği ölçülmüş bir hesap için
  geri çekilme seçeneğidir; aşırı büyük bir kataloğu güvenli hale getirme yolu değildir.
- Kiro doğrulayıcısının reddettiği JSON Schema anahtar sözcüklerini (`pattern`, `minLength`,
  `maximum`, `additionalProperties` ve 25 diğeri) araç ve yapılandırılmış çıktı şemalarından
  çıkarır, ancak bir testin o modelde ölçtüğü anahtar sözcükleri bırakır. `claude-opus-4.5`
  hepsini korur. `claude-opus-5.5`, Claude Desktop ve Claude Code kataloglarının taşıdığı on iki anahtar sözcüğü korur (`$schema`, `additionalProperties`, `pattern`, `format`, `minLength`, `maxLength`, `minimum`, `maximum`, `exclusiveMinimum`, `minItems`, `maxItems`, `propertyNames`),
  bunlar üretim trafiğinde ölçüldü; `claude-sonnet-5.5` yalnızca `pattern` ve `maximum` anahtar sözcüklerini korur.
  Diğerleri çıkarılmış kalır, çünkü hiçbir istek bunları bu modellere göndermedi. Diğer Claude
  kimlikleri dahil öteki Kiro modelleri tam çıkarmayı korur. İstisna model ve anahtar sözcük
  bazındadır, çünkü bu hat akıl yürütme çabasında Claude modellerini zaten ayırıyor ve Kiro'nun
  reddettiği bir anahtar sözcük yalnızca bir ipucunu kaybettirmekle kalmayıp tüm isteği
  başarısız kılıyor.
- Özel olduğunda yapılandırılmış `baseUrl`'i birebir kullanır. Kurallı bir
  `runtime.{region}.kiro.dev` URL'si içe aktarılan kimlik bilgisinin API
  bölgesini takip eder; bir uç nokta, imza, DNS veya bağlantı hatasından ya da çıktı başlamadan alınan HTTP 502/503/504 yanıtından sonra
  `q.{region}.amazonaws.com`'a tek bir sınırlı geri dönüş için yalnızca bu
  kurallı şekil uygundur.
- Yeniden oynatma güvenli bağlantı sıfırlama kurtarmasına, bu tek uygun uç nokta
  geri dönüşüne, HTTP 401'den sonra bir OAuth yenileme/yeniden oynatmaya ve
  geçici Kiro 429'ları için sınırlı kurtarmaya sahiptir. Paylaşılan bir soğuma
  süresi ve soğuma sonrası tek bir araştırma, eşzamanlı isteklerin bağımsız
  yeniden deneme bütçelerini tüketmesini önler; kota tükenmesi aynı hesapta yeniden
  denenmez ve diğer hizmet hataları yeniden oynatılmaz. Tüm Kiro gönderimleri yapılandırılmış sağlayıcı çıkışını kullanır; fiziksel gönderim öncesinde başlık zaman aşımı HTTP 504 döndürür. POST gönderildikten sonra başlık zaman aşımı `upstream_reset_replay_refused` döndürür. Varsayılan yanıt HTTP 429 ve `x-should-retry: false` olur. `replayRefusalRetryable` etkinse ve açık bir yeniden deneme yasağı yoksa yanıt HTTP 502 ve `x-should-retry: true` olur. İstemci iptali isteği durdurur ve son HTTP 5xx gövdeleri sabit genel metin kullanır.
- İki hesap kayıtlıysa hız sınırı reddi ilgili hesabı kısa süreliğine bekletir. Doğrulanmış aylık kota reddi (HTTP 400 veya 429) hesabı gözlenen sıfırlamaya ya da kanıtın süresinin dolmasına kadar dışlar. Doğrulanmış askıya alma (HTTP 403) hesabı geçici olarak karantinaya alır; sıradan bir 403 hesap değişimine yol açmaz. Redden sonraki hesap değişimi proaktif tercih kapalıyken de çalışır. İlk gönderimden önce hesap değiştirmek proaktif tercih gerektirir ve sağlayıcı ayarı genel ayardan önceliklidir. Aynı hesapta tamamlanan tur eski tükenme kararını temizler.
- Akışsız ayrıştırıcısı web arama döngüsü için aynı olay akışını boşaltır.

### Tamamlama anlambilimi

Kiro asistan metni kendine ait güvenilir bir tur sonu aşaması taşımaz. Terminal
`metadataEvent` yerel bir `stopReason` taşıyabilir, ancak Kiro ilerleme
düzyazısını `END_TURN` olarak etiketleyebilir. Araç etkin turlarda `END_TURN` ve
`STOP_SEQUENCE` bu nedenle yalnızca çıkarımın durduğunu kanıtlar; sıradan metin
yorum olarak kalır ve tek sınırlı tamamlama doğrulamasına girer.

`END_TURN`, `STOP_SEQUENCE` veya eksik bir durma nedeni uyumluluk yolunu
kullanabilir. Diğer açık nedenler yukarı akışta çıkarımı zaten sonlandırmıştır,
bu nedenle adaptör başka bir model isteği harcamak yerine bunları bildirir: bir
çıktı belirteci sınırı istemcinin devam edebileceği tamamlanmamış çıktı olarak
görünürken, bağlam penceresi tükenmesi kesilmiş çıktı olarak değil, yeniden
denenemez bir bağlam uzunluğu hatası olarak görünür. Filtreleme ve korkuluk
durmaları filtrelenmiş tamamlanmamış çıktı olarak görünür ve gerçek bir araç
çağrısı olmadan gelen bir `TOOL_USE` durması ilerleme olarak değerlendirilmek
yerine bir çelişki olarak bildirilir.

Sıradan bir istemci aracı mevcut olduğunda opencodex yukarı akış isteğine özel
bir `codex_kiro_final_answer` aracı ekler; ilerleme metni yorum olarak akar ve
turu sonlandıramaz. Adaptör özel çağrıyı tüketir, yanıtını son metin olarak
yayar ve özel aracı asla Codex veya Claude Code'a açığa çıkarmaz. Durma nedeni
yalnızca akışın sonunda geldiğinden, araç etkin bir turdaki asistan metni ya
gerçek bir araç çağrısı başlayana ya da akış bitene kadar tutulur, ardından özel
araç nihai yanıtı sağlamadığı sürece onu yorum olarak serbest bırakır. Web arama
sidecar'ı etkinken serbest bırakılan yorum terminal olayından önce yine de akar;
yalnızca modelin sentetik bir arama talep edip etmediğine karar vermek için
gereken olaylar arabelleğe alınmış olarak kalır.

Yalnızca kullanıcının verebileceği bir karar, bilgi ya da açıklama olmadan devam
edilemiyorsa, sözleşme bu soruyu tamamlama aracıyla gönderip durmayı söyler. Böyle
bir tur da yorum ya da istemci araç çağrısı değil, turu bitiren `final_answer`
olarak ulaşır.

Kiro tamamlama aracını çağırmadan durursa adaptör bir devam işlemi yapar.
Yalnızca akıl yürütme yeniden denemeleri boş bir asistan mesajı üretmek yerine
orijinal geçerli kullanıcı/araç sonucu turunu korur; görünür ilerleme boş
olmayan adaptöre ait bir talimatla yeniden oynatılır. Aktarımdan önce
oluşturulan görüşme değişen roller, boş olmayan yapısal turlar ve eşleşen araç
kullanımı/sonuç kimlikleri açısından kontrol edilir. Boş araç çıktısı nötr, boş
olmayan bir yer tutucu alır. Yeniden deneme özyineleme yapamaz: boş veya
yalnızca akıl yürütmeli bir yeniden deneme yeniden denenebilir tamamlanmamış
olarak döndürülürken, gerçek bir istemci araç çağrısı turu açık tutar. Bir
tamamlama aracı yanıtı her zaman `final_answer` olarak yayınlanır, önceki yorumu
tam olarak tekrarlasa bile, çünkü aşama doğruluğu kozmetik tekilleştirmeden daha
önemlidir. Araçsız istekler normal metin tamamlama davranışını korur.

### Akıl yürütme çabası

GPT-5.6 ailesi ve GPT-6 modelleri (`gpt-6-sol`, `gpt-6-luna`, `gpt-6.1-sol`, `gpt-6.1-terra`)
`additionalModelRequestFields.reasoning.effort`, aşağıda listelenen Claude modelleri ise
`additionalModelRequestFields.output_config.effort` alanını kullanır.
`gpt-5.6-luna` ve `gpt-5.6-terra` için yalnızca doğrulanmış `low`, `medium`, `high` ve `max`
seviyeleri yerel alandan gönderilir. Bu iki modelin yerel `xhigh` seviyesi doğrulanmadığı için mevcut
sınırlı düşünme talimatlarıyla öykünme korunur. `gpt-5.6-sol` ve GPT-6 modelleri yerel `low`,
`medium`, `high`, `xhigh` ve `max` davranışını aynı `reasoning.effort` alanı üzerinden sürdürür.

Kiro `output_config.effort` alanını `claude-opus-5`, `claude-opus-5.5`, `claude-opus-4.8`,
`claude-opus-4.7`, `claude-opus-4.6`, `claude-sonnet-5.5`, `claude-sonnet-5`, `claude-sonnet-4.6`
ve `claude-haiku-5.5` için `low`, `medium`, `high`, `xhigh` ve `max` seviyelerinde kabul
eder. Tek istisna `claude-opus-4.6` ile `claude-sonnet-4.6` modellerinin yerel `xhigh` seviyesini
reddetmesidir; o seviye öykünülen düşünme bloğunu korur.

Kiro'da `minimal` seviyesi yoktur. Yukarıdaki dokuz modelden `claude-opus-5` ve `claude-opus-5.5`
dışındakiler, yerel çaba açılmadan önce çalışan bir isteği başarısız kılmamak için `minimal`
seviyesinde öykünülen bloğu korur. Bu iki Opus 5 modeli ve yerel çaba kullanan GPT modelleri
`minimal` seviyesini hiçbir şey gönderilmeden önce 400 `invalid_request_error` ile reddeder.

Yüzeyler bu reddi farklı bildirir. Responses isteği `error.message` alanına modeli ve reddedilen
seviyeyi belirten bir cümle koyar. Messages ve Chat Completions yolları aynı yere proxy'nin sabit
metnini, `The provider rejected the request.`, koyar; ikisi de adaptörün ayrıntısını olduğu gibi
aktarmak yerine kendi metniyle değiştirir. Modeli ve seviyeyi yalnızca Responses belirtir. Akışlı ve
akışsız istekler bütün yüzeylerde aynı okunur: ret, sağlayıcıya giden istek gövdesi kurulurken oluşur;
bu yüzden akış açılmaz ve sağlayıcıya çağrı yapılmaz.

Çağıranın `ultra` değeri ayrıştırma sırasında `max` olur. `pinnedReasoningEffort`,
`modelPinnedReasoningEfforts` ve `modelPinnedEfforts` pinleri daha sonra uygulanır. Yerel Kiro
çabası kullanan modellerde adaptör pinlenmiş `ultra` değerini de `max` yapar. Öykünme kullanan
modellerde pin düşürülür ve istek akıl yürütme sinyali olmadan gönderilir.

`claude-haiku-4.5`, `claude-opus-4.5`, `claude-sonnet-4.5` ve
yukarıda listelenmeyen Kiro modelleri her seviyede öykünme kullanır; çaba seçeneği yerel desteğin
kanıtı değildir.

## `cursor`

**Hedefler:** `api2.cursor.sh` adresinde HTTP/2 Connect akışı üzerinden
Cursor'ın `agent.v1.AgentService/Run` servisi.
**Kimlik Doğrulama:** `provider.apiKey`'den veya iletilen yetkilendirme
başlığından Cursor OAuth/erişim belirteci.

- Sıradan getirme/ayrıştırma yolu yerine `runTurn` kullanır. İstekler, sunucu
  olayları, araç argümanları, kullanım denetim noktaları ve istemci yanıtları
  `cursor/gen/agent_pb.ts` içindeki `@bufbuild/protobuf` şemalarıyla kodlanır ve
  Connect mesajları olarak çerçevelenir.
- Görüşme durumunu içerik adresli bloblar aracılığıyla yeniden oynatır, sunucu
  araç çağrılarını Codex'e geri eşler, protobuf `GetUsableModels` RPC'si
  aracılığıyla canlı Cursor modellerini keşfeder ve yalnızca bir çalıştırma
  isteği hatta işlenmeden önce yeniden dener.
- Cursor Router'ı `cursor/auto` artı açık `cursor/auto-cost`,
  `cursor/auto-balance` ve `cursor/auto-intelligence` girdileri olarak sunar.
  Açık seviyeler `requested_model.parameters` içinde kodlanırken eski
  `cursor/auto` girdisi hesap/takım varsayılanını korur.
- Normal `cursor/grok-4.5` katmanlarını Cursor'ın tam canlı keşif hat
  kimlikleriyle (`cursor-grok-4.5-low`, `-medium` veya `-high`) gönderir.
  Kurallı `grok-4.5` modelini ayrı `effort` ve `fast=true` parametreleriyle
  gönderirken `cursor/grok-4.5-fast`'ı seçilebilir tutar.
- Cursor yerel dosya sistemi/kabuk/ağ yürütmesi varsayılan olarak reddedilir.
  Açık `mcpServers` ve `desktopExecutor` entegrasyonlarının ayrı katılımları
  vardır; `nativeLocalExec: "on"` daha geniş yerleşik yürütücüyü etkinleştirir
  ve Codex onay/sanal alan anlambilimini atlar ve eski
  `unsafeAllowNativeLocalExec: true` yalnızca `nativeLocalExec` ayarlanmadığında
  eşdeğer kalır.

## `devin`

**Hedef:** Cognition'ın `exa.api_server_pb.ApiServerService/GetChatMessage` uç noktası; `server.codeium.com` üzerinde Connect akışı.
**Kimlik doğrulama:** `provider.apiKey` veya iletilen authorization başlığındaki Devin/Cognition API anahtarı. Giriş önce kurulu Devin CLI'nin zaten tuttuğu kimlik bilgisini içe aktarmayı dener: `devin auth login`, CLI'nin kendi PKCE oturumunu tamamlar ve `devin-session-token`'ı kendi `credentials.toml` dosyasına yazar; bu, `SeatManagementService.RegisterUser`'ın tarayıcı girişi için ürettiği kimlikle aynıdır. Kullanılabilir bir CLI kimliği yoksa giriş, tarayıcıda Auth0 oturumuna geri döner ve yapıştırılan belirteci `RegisterUser` ile uzun ömürlü bir anahtara dönüştürür. `devin-cli` yalnızca kullanımdan kaldırılmış bir takma ad olarak kalır: `ocx login devin-cli` hâlâ `devin`'e yönlendirilir ve eski id ile kaydedilmiş bir yapılandırma başlangıçta yeniden yazılır.

- Olağan fetch/parse yolu yerine `runTurn` kullanır. İstekler ve sunucu olayları `devin/cloud-direct/wire.ts` içindeki elle yazılmış protobuf çerçevelemesiyle işlenir.
- Modeller hesaba göre `GetCascadeModelConfigs` ile keşfedilir; pakette olmayanlar istek anında hata vermek yerine listeden düşer.
- Cognition araç açıklamaları için uzunluk sınırı ve birebir ifade engeli uygular. Bağdaştırıcı bilinen ifadeleri yeniden yazar, uzun açıklamaları kırpar.
- Anahtarlar yenilenmez. Süresi dolduğunda veya iptal edildiğinde `ocx login devin` komutunu yeniden çalıştırın.
- CLI içe aktarma yolu kullanıldığında yerel olan yalnızca kimlik bilgisidir; tur her iki yolda da Cognition'a gider. Önceki bir sürüm, `devin-cli` kimliği altında turu yerel bir `devin acp` alt sürecine karşı Agent Client Protocol oturumu olarak çalıştıran ikinci bir bağdaştırıcıyla geliyordu. Kaldırıldı: o bağdaştırıcıyı hâlâ adlandıran kayıtlı bir yapılandırma, `"devin-acp"` gibi özel adlı bir satır da dahil olmak üzere başlangıçta `devin`'e yeniden yazılır.

## `azure-openai` (takma ad: `azure`)

**Hedefler:** **Azure OpenAI**. `openai-responses`'ı sarar (bu nedenle
`passthrough: true`).
**Kimlik Doğrulama:** `api-key` başlığı aracılığıyla `key` (Bearer değil).

- İstek oluşturmayı Responses doğrudan geçişine devreder, `baseUrl`'in
  çözümlenmemiş şablon yer tutucusu içermediğini doğrular ve `Authorization`'ı
  `api-key` ile değiştirir. Yapılandırılan URL doğrudan Azure'un v1 Responses
  API'sini hedefler, bu nedenle adaptör `api-version` eklemez.
- Başka bir sağlayıcının ürettiği akıl yürütme durumu için Responses kurtarmasını paylaşır:
  `400 invalid_encrypted_content` aldığında isteği bu durum olmadan (şifreli içerik ve akıl
  yürütme öğesinin `rs_…` kimliği) yalnızca bir kez yeniden gönderir.

## Görsel yardımcıları (`image.ts`)

Vizyon duyarlı adaptörler tarafından kullanılan paylaşılan yardımcılar:

- `parseDataUrl(url)` — Anthropic/Google görsel blokları için bir
  `data:<tip>;base64,<veri>` URL'sini `{ mediaType, base64 }` olarak böler.
- `contentPartsToText(content)` — salt metin araç mesajları için içerik
  parçalarını metne düzleştirir (açıklanmayan bir görsel kısa bir `[image]`
  işaretçisi haline gelir, asla belirteç patlatan bir base64 bloğu olmaz).
