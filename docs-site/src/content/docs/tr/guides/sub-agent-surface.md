---
title: Alt Ajan Arayüzü (v1 / base / v2)
description: Codex'in tüm modeller genelinde alt ajanları nasıl oluşturup yöneteceğini kontrol edin.
---

## Alt ajanlar nedir?

Bir alt ajan, ana ajanın odaklanmış bir görev için oluşturabileceği ayrı bir
Codex çalışanıdır. Kendi bağlamına ve araçlarına sahiptir, bu sayede birkaç
bağımsız görev paralel olarak çalışabilir. opencodex bu çalışanları hangi Codex
işbirliği yüzeyinin açığa çıkaracağını, Codex'in onlar için hangi modelleri
sunacağını ve başarısız bir modelin nasıl geri dönebileceğini denetler. Ana
ajanınızın ne zaman devretmesi gerektiğine karar vermez.

## Modlar

**Yeni oturumlar** için modu seçin. Mevcut oturumlar başladıkları arayüzü korur.

| Mod | Codex ne alır? | Kim seçmelidir? |
| --- | --- | --- |
| **v1** (varsayılan) | Klasik ad alanlı `spawn_agent`, `send_input`, `resume_agent` ve `close_agent` araçları. Bir spawn doğrudan başka bir modeli seçebilir. | Farklı sağlayıcılar arasında, özellikle yerelden yönlendirilen çocuklara güvenilir delegasyona ihtiyaç duyan yeni başlayanlar. |
| **base** | Yukarı akış model sabitlemeleri: GPT-5.6 Sol/Terra v2 kullanır, Luna v1 kullanır ve sabitlenmemiş modeller Codex'in `multi_agent_v2` özellik bayrağını takip eder. | Çoğu kullanıcı. Küresel olarak birini zorlamadan her model için Codex'in hedeflenen arayüzünü takip eder. |
| **v2** | Eşzamanlı oturumlarla düz `spawn_agent`, `send_message`, `followup_task`, `interrupt_agent` ve ajan listesi araçları. | Daha yeni eşzamanlı iş akışını isteyen ve model kalıtımını ve aşağıdaki şifrelenmiş görev sınırlamasını anlayan kullanıcılar. |
| **v2-plaintext** | V2 | Yeni oturumlar için V2 seçer ve genel zorlamayı kapalı tutarak uygun görevleri düz metin iletir. Giriş için `--acknowledge-plaintext-agent-messages` gerekir. |

:::tip[Emin değil misiniz?]
**v1** varsayılanıyla başlayın. Sağlayıcılar arası yetkilendirmenin öngörülebilir şekilde
çalışması gerektiğinde **v1**'i seçin. Yalnızca her katalog girdisi genelinde
daha yeni oturum modelini özellikle istediğinizde **v2**'ye zorlayın.
:::

## Nasıl çalışır?

`multiAgentModeByModel` içinde ayrı ayarı olmayan modellerin `multi_agent_version` alanını seçilen mod belirler.

- **v1**, her modele `multi_agent_version = "v1"` damgalar.
- **base**, yukarı akış sabitlemelerini geri yükler. Sabitlenmemiş girdiler
  yerel `multi_agent_v2` özellik bayrağını takip eder.
- **v2**, her modele `multi_agent_version = "v2"` damgalar; ancak **ChatGPT'yi v1'de tut** etkinken bu kural dışıdır: ChatGPT yerel satırları `"v1"` kalır, yönlendirilen ve combo satırları `"v2"` kalır.

opencodex bunu hem canlı `/v1/models` kataloğuna hem de diske senkronize edilen
kataloğa son geçiş olarak uygular. Bir mod değişikliğinin yeni oluşturulan App,
CLI ve TUI oturumlarını tutarlı bir şekilde etkilemesinin nedeni budur.

Bir v2 üst ajanı, `multi_agent_version` değeri `"v1"` veya `null` olan ya da bu alanı içermeyen
bir modele görev verebilir. Bu modeller görevi tamamlayabilir. Yalnızca `"v2"` olan bir model
görevi başka bir ajana devredebilir. Codex v2'de `"disabled"` olanları atlar.

## `spawn_agent` hangi modelleri sunar?

Codex, `spawn_agent` araç açıklamasında en fazla 16 model (Codex 0.171 öncesinde beş) listeler ve bunları kendisi seçer: seçicide görünen katalog satırlarını `priority` değerine göre küçükten büyüğe sıralar ve ilk 16'sını alır. **Subagents** sayfasındaki kadro (`subagentModels`) bu listeyi yalnızca kendi modellerine kadro sırasıyla en düşük öncelikleri vererek etkiler (hesap seçicisi yoksa `0` ile `15` arası). Listeyi kadroyla sınırlamaz.

16'dan az model öne çıkarırsanız Codex kalan yuvaları önceliğe göre sonraki satırlarla doldurur. Bu satırları siz seçmediniz ve pano hangilerinin girdiğini göstermez. Hangi satırların gireceği kataloğa bağlıdır:

| Katalog | Kalan yuvaları dolduran satırlar |
| --- | --- |
| Codex hesap seçicisi yok | Diğer yönlendirilmiş `provider/model` satırları. Hepsi `5` önceliğini paylaştığı için sağlayıcı adına, ardından model kimliğine göre alfabetik sırayla gelir. Öne çıkarılmamış yerel GPT satırlarının önceliği en az `100` artı öne çıkarılan kimlik sayısıdır; bu yüzden daha sonra gelirler. |
| Codex hesap seçicisi var | Hesaba bağlı yerel satırlar (`<selector>/<native-model>`); öne çıkarılan satırların hemen ardından gelir. Öne çıkarılmamış yönlendirilmiş satırlar `1005` önceliğine taşınır ve onlardan sonra gelir. |

Örneğin hesap seçicisi yokken ve kadro şöyleyken:

```json
{ "subagentModels": ["xai/grok-4.5", "anthropic/claude-sonnet-5"] }
```

| Yuva | Model | Öncelik | Neden |
| ---: | --- | ---: | --- |
| 1 | `xai/grok-4.5` | `0` | Kadronun ilk girdisi |
| 2 | `anthropic/claude-sonnet-5` | `1` | Kadronun ikinci girdisi |
| 3 | `deepseek/deepseek-v4-flash` | `5` | Alfabetik olarak kalan ilk yönlendirilmiş satır |
| 4 | `google/gemini-3-pro` | `5` | Sonraki yönlendirilmiş satır |
| 5 | `moonshot/kimi-k3` | `5` | Sonraki yönlendirilmiş satır |
| 6–16 | `zai/glm-5.2`, ardından yerel GPT satırları | `5`, ardından `102 + sourcePriority` | Kalan satırlar, toplam 16'ya kadar |

Kadro boşsa opencodex hiçbir satırı sabitlemez ve 16 yuva kataloğun normal önceliklerine göre belirlenir.

Doldurulan yuvalar sıradan sunumlardır; ana ajan bu modellerden birini seçebilir. Liste bir izin listesi de değildir: ana ajan tam adını verirse Codex 16'nın dışındaki bir katalog modelini de kabul eder. Codex'in sunduğu listeyi denetlemek için:

- 16 model öne çıkarın. Kadro doluysa doldurulacak yuva kalmaz.
- Hiç sunulmasını istemediğiniz bir modeli devre dışı bırakın ya da sağlayıcısının `selectedModels` listesine eklemeyin. Devre dışı ya da seçilmemiş bir model seçiciden çıkar ve yuva dolduramaz.
- `modelPickerOrder`, Codex'in sıralamada kullandığı öncelikleri değiştirir. Yalnızca yönlendirilmiş satırlardan oluşan bir liste, listelenen öne çıkarılmamış satırları `1000` ve üzerine taşır; bu yüzden listelenmemiş yönlendirilmiş satırlar yuvaları önce doldurur. Yalın bir yerel kimlik içeren liste, öne çıkarılan satırlar dahil tüm seçiciyi sıralar: listelenen satırlar önce gelir ve listelenmemiş her satırdan önce sunulan yuvaları alır. Bkz. [Model ordering](/guides/model-ordering/).

v2'de Codex 16'sını almadan önce `"disabled"` olarak sabitlenmiş satırları atlar; geri kalanı aynı şekilde çalışır. opencodex v2 yönlendirmesindeki kadro (`{{roster}}`) yalnızca 16'nın içindeki yapılandırılmış kadro modellerini adlandırır; dolgu modelleri Codex'in araç açıklamasında görünür, opencodex yönlendirmesinde hiç görünmez. Codex kataloğu oturum başlarken okur; bu yüzden kadro değişikliği yeni oturumlarda geçerli olur.

## Yetkilendirme modeli ve çaba

Kontrol panelinin **Alt ajan yetkilendirmesi** üç ilgili ayarı denetler:

- `injectionModel`, opencodex rehberliğinde adı geçen tercih edilen çalışan
  modelidir.
- `injectionEffort`, bu model için talep edilecek isteğe bağlı
  `reasoning_effort` değeridir.
- `injectionPrompt`, yerleşik v2 rehberlik metninin yerini alır.

`multiAgentGuidanceEnabled` varsayılan olarak açıktır ve her iki yüzeyde de
opencodex tarafından yazılan rehberlik için ana anahtardır. Kapatılması hem v2
atama bloğunu hem de v1 proaktif metnini bastırır.

Dizi biçimli durum bilgisi olmayan Responses istekleri için opencodex,
oluşturulan rehberliği geliştirici `additional_tools` dahil olmak üzere öndeki
sistem ve geliştirici meta verilerinden sonra ve konuşma girdisinden önce
yerleştirir. Durum bilgili `previous_response_id` devamları, etiketli rehberliği
yalnızca güvenilen yeniden oynatma önekindeki en son etiketli öğeyle
eşleştiğinde yeniden kullanır. Diğer oluşturulan rehberlik, bu önekte tam olarak
oluşturulmuş bir geliştirici öğesi mevcut olduğunda yeniden kullanılır.
Rehberlik değiştiğinde öndeki araç protokolü ilk sırada kalır ve değişiklik
geçerli konuşma girdisinden önce eklenir.

Bunlar ana ajana verilen talimatlardır, proxy tarafında bir spawn yönlendiricisi
değildir. v2'de tam geçmişli bir çatal üst modeli devralır ve model veya çaba
geçersiz kılmalarını reddeder. Bu nedenle rehberlik, `model` veya
`reasoning_effort` iletirken Codex'e `fork_turns: "none"` (veya `"3"` gibi
pozitif bir kısmi tur sayısı) kullanmasını ve görev mesajını bağımsız hale
getirmesini söyler.

Özel `injectionPrompt` metni dört yer tutucunun tümünü kullanabilir:

| Yer tutucu | Şununla değiştirilir |
| --- | --- |
| `{{model}}` | Bu istek için geçerli tercih edilen model. Yalın bir yerel `injectionModel`, yalnızca isteğin kendisi açık bir hesap seçicisini hedeflediğinde hesap nitelikli olur. Çözümlenmemiş veya belirsiz bir yalın değer boş bir dize haline gelir; çözümlenmemiş açık bir hesap nitelikli veya yönlendirilmiş kimlik değişmeden kalır |
| `{{effort}}` | Yapılandırılmış `injectionEffort` veya boş bir dize |
| `{{roster}}` | Çözümlenen seçicide görünen, arayüzle uyumlu kadro |
| `{{fallback}}` | Yapılandırılmış genel geri dönüş rehberliği |

Yerleşik v2 rehberliğinin 700 karakterlik bir bütçesi vardır. Bütçeyi aşacaksa
opencodex temel spawn talimatlarını kesmek yerine önce kadroyu bırakır. Yerleşik
rehberlik yalnızca tercih edilen bir model, uygun kadro veya geri dönüş zinciri
çözümlendiğinde devreye girer. Yapılandırılmış bir `injectionModel` özel bir
istem oluşturmak için yeterlidir; yalın bir değer benzersiz şekilde
çözümlenemezse `{{model}}` boş bir dizeye genişler.

v1'de opencodex, yalnızca `max` veya `ultra` çaba düzeylerinde v2'nin önerilen ön ayarıyla aynı proaktif görev devri metnini enjekte eder.
Yalnızca tetikleme koşulu değişir: ayrıca görev devri talep edilmesi gerekmez; kullanıcı talimatları, yetkiler, görev kapsamı ve iş birliği araçlarının kuralları geçerliliğini korur.
v1'de tercih edilen bir model, kadro,
geri dönüş listesi veya özel istem eklemez.

Varsayılan olarak kapalı olan `syncCodexSubagentDefaults` seçeneği rehberlikten
ayrıdır. opencodex aktif Codex yönlendirmesine sahip olduğunda senkronizasyon
veya yeniden başlatma, seçilen değerleri Codex TOML'a işaretçi sahipliğindeki
`[agents] default_subagent_model` ve `default_subagent_reasoning_effort`
girdileri olarak yazabilir. opencodex yalnızca kendi işaretçilerini taşıyan
alanları günceller veya kaldırır. Hedef alanlardan biri kullanıcıya aitse çift
kısmen yazılmak yerine değiştirilmeden bırakılır; belirsiz TOML yazılmadan
reddedilir. Harici sağlayıcı yöneticileri ve kullanıcıya ait kök yönlendirmesi
de yetkili kalır.

## Geri dönüş zincirleri (Fallback chains)

Oluşturulan bir çalışan için opencodex şu öncelik sırasını oluşturur:

1. İstenen birincil model.
2. opencodex yapılandırmasındaki `subagentModelFallbackByModel`'dan, istenen
   birincil modelle anahtarlanan model başına bir zincir.
3. opencodex yapılandırmasındaki genel `subagentModelFallback` listesi.

Rol başına geri dönüş zincirleri `$CODEX_HOME/agents/*.toml` içinde değil,
opencodex yapılandırmasında yer alır. Codex 0.146+ ajan rol dosyalarını katı bir
şekilde serileştirir ve `model_fallback`'i bilinmeyen bir alan olarak reddeder,
bu da tüm rol tanımını atlar (#1190). opencodex geriye dönük uyumluluk için
TOML'dan eski bir `model_fallback` satırını yine de okuyabilir, ancak `ocx
doctor` bu konuda uyarır ve Codex'in kendisi etkilenen rolü yok sayar.

İlk oluşum korunurken yinelenen model kimlikleri kaldırılır. Seçim sırasında
opencodex devre dışı bırakılmış, yönlendirilemez, devre dışı bırakılmış bir
sağlayıcı tarafından desteklenen, sağlıksız olarak işaretlenmiş, bir soğuma
süresi içinde olan, kullanılabilir bir havuzlanmış Codex hesabı eksik olan veya
yapılandırılmış kota eşiğinin ötesinde olan adayları atlar. Kullanılabilirlik
probları `subagentModelFallbackPollMs` (varsayılan olarak 60 saniye) boyunca
önbelleğe alınır.

Geri dönüş, uyumsuz şifrelenmiş görevleri okunabilir kılmaz. Çocuk görevi
ChatGPT için şifrelendiğinde, zincirde daha önce başka bir harici model görünse
bile seçim kurallı yerel ChatGPT hedefleriyle ve
`allowEncryptedV2AgentTasks: true` kullanılarak açıkça güvenilen doğrudan anahtar kimlik doğrulamalı Responses
rotalarıyla sınırlıdır. Kombolar yalnızca kurallı yerel hedefleri kullanmaya devam eder.

## Şifrelenmiş v2 görev teslimi

Codex, bir v2 yerelden yönlendirilen çocuk görevini yalnızca arka uçta
şifrelenmiş `encrypted_content` olarak gönderebilir. Bu yük yerel ChatGPT arka
ucu tarafından okunabilir, ancak harici bir sağlayıcı tarafından okunamaz. Bu,
bilinen [#92 sınırlamasıdır](https://github.com/lidge-jun/opencodex/issues/92).

opencodex boş veya okunamayan bir görevi iletmek yerine güvenli bir şekilde
başarısız olur:

- Uygun olmayan doğrudan yerel olmayan bir rota `error.code =
  "unreadable_encrypted_agent_task"` ile HTTP 400 döndürür ve şifreli metni yankılamaz.
  `allowEncryptedV2AgentTasks: true` ile açıkça etkinleştirilen uygun bir doğrudan anahtar
  kimlik doğrulamalı Responses sağlayıcısı bunun yerine opak şifreli metni alır ve bu hatayı atlar.
- Bir kombo, yeniden denemeler de dahil olmak üzere bu görev için yalnızca
  kurallı yerel ChatGPT hedeflerini değerlendirir. Hiçbiri yoksa aynı 400
  hatasını döndürür.
- Okunabilir bir düz metin görevi normal rota ve geri dönüş davranışını korur.

Kurtarma seçenekleri, yerel bir ChatGPT çocuğu seçmek, opak yükü tüketebilen doğrudan anahtar
kimlik doğrulamalı bir Responses geçidine açıkça güvenmek, komboya yerel bir ChatGPT hedefi
eklemek, heterojen sağlayıcı yetkilendirmesi için v1 kullanmak veya arayanı denetlediğinizde
görevi düz metin v2 `agent_message` içeriği olarak yeniden göndermektir.

Deneysel, varsayılan olarak devre dışı bırakılmış bir `agentTaskRecovery`
seçeneği, `authMode: "forward"` ile kurallı `openai` sağlayıcısı tarafından
kullanılan gelen kimlik bilgisi şeklini kullanarak sabit ChatGPT `/responses` uç
noktasına ham Responses doğrudan geçişi aracılığıyla bu belirli yerelden
yönlendirilen şekli kurtarabilir. Kurtarma yalnızca proxy geri döngüye bağlıyken
kullanılabilir. Asla API anahtarı kimlik doğrulamasının, başka bir sağlayıcı
kimlik bilgisinin veya başka bir Codex hesabının yerine geçmez. Yalnızca
`authorization`, eşleşen `chatgpt-account-id`, `originator` ve isteğe bağlı
`openai-beta`/`user-agent` meta verileri iletilir; `content-type` ve `accept`
yerel olarak oluşturulur ve başka hiçbir arayan başlığı sınırı geçmez. Kotayı
tüketir, gecikme ekler, kurtarılan düz metni sınırlı bir bellek içi önbellekte
kısa süre tutar ve belgelenmemiş ChatGPT arka uç davranışına bağlıdır. Bir model
kurtarılan metni döndürdüğü için bayt bayt doğruluk garanti edilmez. Genel/API
anahtarlı proxy arayanlarını reddeder ve herhangi bir arızada
`unreadable_encrypted_agent_task`'i korur. Tam güven sınırı ve yapılandırma için
[Ajan yapılandırması: Şifrelenmiş v2 görev
kurtarma](/tr/reference/configuration/agents/#şifrelenmiş-v2-görev-kurtarma)
bölümüne bakın. Kombo yönlendirmesi değişmeden kalır ve şifrelenmiş görevler
için yalnızca kurallı yerel ChatGPT hedeflerini değerlendirmeye devam eder.

## Modu değiştirme

### GUI

- **Kontrol Paneli** üzerinden **v1**, **base** veya **v2** seçin. **v2-plaintext** seçeneği sunuluyorsa etkinleştirmek için onay gerekir.
- **Modeller** → üst satır bölümlenmiş kontrol: aynı küresel modu seçin.
- **Kontrol Paneli** → **Alt ajan yetkilendirmesi**: rehberlik modelini/çabasını
  ve yerel varsayılan katılımını ayarlayın.
- **Alt Ajanlar**: kadroyu seçip sıralayın ve küresel geri dönüş zincirini
  yapılandırın.

### CLI

İşbirliği arayüzü ve yerel özellik ayarları için `ocx v2` kullanın:

```bash
ocx v2 status
ocx v2 mode v1
ocx v2 mode default
ocx v2 mode v2
ocx v2 threads 8
```

Yetkilendirme, kadro ve geri dönüş ayarları için `ocx agent` kullanın. Çaba sınırlarını `ocx effort` ile ayarlayın.

```bash
ocx agent status
ocx agent injection set --model anthropic/claude-sonnet-5 --effort xhigh
ocx agent subagents set gpt-5.6-sol,anthropic/claude-sonnet-5
ocx agent fallback set gpt-5.6-luna,xai/grok-4.5 --poll-ms 60000
ocx effort set --subagent max
```

Boş bırakılabilir bir `ocx agent injection` değerini temizlemek için `-` iletin
veya bir kadro veya geri dönüş listesi için ilgili `clear` eylemini kullanın.
Tüm komut aileleri için [CLI referansına](/tr/reference/cli/) bakın.

### API

Yönetim API'si eşleşen `GET` ve `PUT` uç noktalarını sunar:

| Uç nokta | Yönettiği |
| --- | --- |
| `/api/v2` | Arayüz modu, yerel özellik bayrağı ve iş parçacığı ayarları |
| `/api/injection-model` | Tercih edilen model, çaba, özel istem, rehberlik ve yerel varsayılan senkronizasyonu |
| `/api/effort-caps` | Ana ajan ve alt ajan çaba tavanları |
| `/api/subagent-models` | En fazla 16 modelden oluşan sıralı kadro |
| `/api/subagent-model-fallback` | Küresel geri dönüş sırası ve yoklama aralığı |

Örneğin:

```bash
curl -X PUT http://localhost:10100/api/v2 \
  -H 'Content-Type: application/json' \
  -d '{"multiAgentMode":"v2"}'

curl -X PUT http://localhost:10100/api/injection-model \
  -H 'Content-Type: application/json' \
  -d '{"model":"anthropic/claude-sonnet-5","effort":"xhigh"}'
```

## SSS

### Bir delegasyon modeli seçmek Codex'i onu spawn etmeye zorlar mı?

Hayır. Rehberlik bir model önerebilir ve yerel varsayılan senkronizasyonu bir
Codex varsayılanı sağlayabilir, ancak ana ajan yine de yetkilendirip
yetkilendirmeyeceğine kendisi karar verir.

### v2 çocuğum neden üst modeli kullandı?

Tam geçmişli bir v2 çatalı üst modeli devralır. Bir model veya çaba geçersiz
kılmasını iletmeden önce `fork_turns` değerini `"none"` veya pozitif bir kısmi
sayıya ayarlayan bir spawn kullanın.

### Yapılandırılmış bir model neden v2 kadrosunda eksik?

Modelin katalogda yer aldığını, seçicide göründüğünü ve öncelik sırasına göre ilk 16 uygun model
arasında olduğunu doğrulayın. v2'de `"disabled"` modeli dışarıda bırakır. `"v1"` olan bir model
görevi başkasına devretmeden çalışabilir.

### `spawn_agent` neden öne çıkarmadığım modelleri listeliyor?

Codex sunduğu en fazla 16 yuvayı katalogdan önceliğe göre doldurur. 16'dan az model öne çıkardığınızda kalan yuvaları sonraki satırlar alır; yukarıdaki "`spawn_agent` hangi modelleri sunar?" bölümüne bakın.

### Mod değişiklikleri çalışan oturumları etkiler mi?

Katalog seçimi yeni oturumlara uygulanır; çalışan bir oturum başladığı arayüzü korur. Düz metin
derleyicisi farklıdır: mevcut V2 oturumlarındakiler dahil sonraki uygun isteklerde geçerli ayarı
izler. Katalog modunu değiştirdikten sonra yeni bir Codex oturumu başlatın. Uzun süredir
çalışan bir App ana bilgisayarı hala eski katalog durumunu gösteriyorsa `ocx
sync` çalıştırın ve bu Codex arayüzünü yeniden başlatın.

### opencodex kataloğa güvenemediğinde ne olur?

opencodex, diskteki model kataloğunu geçerli kullanıcıya ait her Codex
app-server'ının başlangıç zamanıyla karşılaştırarak dört durumdan birini üretir:

| Durum | Anlamı | v2 rehberliği |
|---|---|---|
| `fresh` | Her app-server katalog yazıldıktan sonra başladı | Tam rehberlik: tercih edilen model, kadro, geri dönüşler |
| `not_running` | Hiçbir app-server algılanmadı | Tam rehberlik |
| `stale` | En az bir app-server katalogdan önceye dayanıyor | **opencodex kaynaklı model rehberliği yok** |
| `unknown` | Karşılaştırma yapılamadı | **opencodex kaynaklı model rehberliği yok** |

`stale` ve `unknown` için opencodex diskten türetilen kendi iddialarını — tercih
edilen model, kadro, geri dönüş ve özel rehberlik — alıkoyar çünkü çalışan Codex
disk kataloğunun tanıttığı şeyi spawn edemeyebilir.

Modele `model` veya `reasoning_effort` ayarlamayı durdurmasını **söylemez**. Bu
gözlem kullanıcı için her app-server genelinde küreseldir, oysa gelen bir istek
hiçbir gönderen kimliği taşımaz; bu nedenle eski bir süreç önümüzdeki isteğe
atfedilemez. Bu temelde geçersiz kılmaları yasaklamak, gayet taze olabilecek bir
oturum için aktif `spawn_agent` aracının meşru olarak tanıttığı seçenekleri
engeller. Aktif araç şeması yetkili kalır.

`unknown`, `stale` ile eşanlamlı değildir. Karşılaştırmanın kendisinin başarısız
olduğu anlamına gelir — okunamayan bir katalog zaman damgası, okunamayan bir
süreç başlangıç zamanı veya başarısız bir süreç numaralandırması — ve `ocx
doctor` tarafından ayrı olarak bildirilir. `stale`, yalnızca algılanan her Codex
app-server'ı son katalog yazımından sonra başladığında temizlenir; `unknown`'u
mutlaka temizlemez.

Yalnızca gerçek bir değişiklik sayılır. Sonucu diskte zaten bulunan katalogla
bayt bayt aynı olan bir senkronizasyon dosyaya dokunulmadan bırakır, bu nedenle
proxy'yi yeniden başlatmak veya değişmemiş bir model kümesini yeniden senkronize
etmek çalışan bir Codex'in eski görünmesine neden olmaz.

### Akıl yürütme çabası

`injectionEffort` yalnızca yetkilendirilmiş çalışan rehberliğini ve açıkça
etkinleştirildiğinde yerel Codex alt ajan varsayılanlarını etkiler. Üst oturumun
çabasını değiştirmez. `ultra`, Codex'in `max`'a dönüştürdüğü istemciye yönelik
bir üst katmandır; opencodex daha sonra seçilen sağlayıcı için değeri eşler veya
sabitler.

### Bağlam sınırı

Model bağlam sınırı alt ajan modundan bağımsızdır. Modeller sayfasında
yapılandırın; yerel OpenAI modelleri gerçek bağlam pencerelerini korur.

Deneysel `plaintextV2AgentMessages` yeni yapılandırmada ayarlanmamıştır. Açık `true`
veya ayrı seçilen `v2-plaintext` modu derleyiciyi etkinleştirir. Mod genel zorlamayı
kapatırken yeni sohbetler için V2 seçer; moddan çıkmak bağımsız alanı değiştirmez.
Derleme mevcut V2 oturumlarının sonraki uygun istekleri dahil geçerli ayarı izler.
Mevcut şifreli metin çözülmez, saklanan geçmiş yeniden yazılmaz ve devre dışı bırakma
saklanan kopyaları silmez. Çağıran Responses protokolünü kullanmalı ve son hedef
`adapter: "openai-responses"`, `authMode: "forward"` ve tam
`https://chatgpt.com/backend-api/codex` adresine sahip kurallı ChatGPT rotası olmalıdır;
API anahtarlı OpenAI sağlayıcıları, özel ağ geçitleri, diğer sağlayıcılar ve Responses
dışı çağıranlar varsayılan olarak hariçtir. Deneysel `OPENCODEX_EXPERIMENTAL_API_V2_PLAINTEXT=1` süreç bayrağı yalnızca
`https://api.openai.com/v1/responses` adresine gönderen, anahtarla kimlik doğrulayan bir `openai-responses`
sağlayıcısı ekler. Görev metni Codex geçmişinde, sağlayıcı isteklerinde ve
yerel yanıt/hata ayıklama durumunda kalabilir; HTTPS şifrelemesi korunur.
Ayrıntılar için [ajan yapılandırmasına](/tr/reference/configuration/agents/#düz-metin-v2-ajan-mesajları) bakın.
