---
title: Ajan Yapılandırması
description: Çoklu ajan yüzeyleri, yetkilendirme rehberliği, tercih edilen modeller, geri dönüş zincirleri, yerel varsayılan senkronizasyonu ve çaba sınırları.
---

Ajan ayarları hangi Codex işbirliği yüzeyinin tanıtılacağını ve opencodex'in
devredilen işleri nasıl yönlendireceğini, yönlendireceğini ve sınırlayacağını
kontrol eder.

## Ajan alanları

| Alan | Tip | Varsayılan | Anlamı |
| --- | --- | --- | --- |
| `multiAgentMode?` | `"v1" \| "default" \| "v2" \| "v2-plaintext"` | `"default"` | `v1` ve `v2`, `multiAgentModeByModel` içinde ayrı ayarı olmayan modeller için varsayılan modu belirler. `default` yukarı akış sabitlemelerini geri yükler (Sol/Terra v2, Luna v1) ve aksi takdirde yerel `multi_agent_v2` bayrağını takip eder. Katalog sabitlemeleri yeni oturumlara uygulanır. `v2-plaintext` genel zorlamayı kapalı tutarak V2 seçer ve uygun görevleri düz metin iletir; derleme mevcut V2 oturumlarının sonraki uygun isteklerini de etkiler. Giriş için `--acknowledge-plaintext-agent-messages` gerekir. |
| `multiAgentModeByModel?` | `Record<string, "v1" \| "v2" \| "v2-plaintext">` | `{}` | Katalog kimliğine göre seçilen mod, genel ve karma ayarlardan önce gelir. `ocx v2 model-mode` komutunu kullanın. `v1` için genel V2 zorlaması kapalı olmalıdır. `v2-plaintext` seçerken `--acknowledge-plaintext-agent-messages` gerekir. |
| `subagentModels?` | `string[]` | `gpt-6.3-astra`, `gpt-6.2-sol`, `gpt-6-luna` | Alt ajan seçicisinde öne çıkan en fazla 16 yalın yerel, hesap nitelikli `<selector>/<native-openai-model>` veya yönlendirilen `provider/model` kimliği. Kontrol paneli yeni seçimler için yalın yerel ve yönlendirilen kimlikleri sunar. Kaydederken, geçerli katalogda bulunmayanlar dahil, önceden yapılandırılmış tam hesap nitelikli kimlikleri korur. Yeni bir tam hesap nitelikli kimlik eklemek için `ocx agent subagents set` kullanın veya yapılandırmayı düzenleyin. [Tek seferlik Astra yükseltmesinden](/reference/configuration/agents/#astra-roster-upgrade) sonra açıkça boş bırakılan liste korunur. |
| `injectionModel?` | `string` | — | Proxy kaynaklı v2 yetkilendirme rehberliğinde kullanılan tercih edilen yerel veya yönlendirilen alt ajan modeli. |
| `injectionEffort?` | `string` | — | Yalnızca `injectionModel` ile anlamlı olan tercih edilen çaba (`low` ile `ultra` arası). |
| `injectionPrompt?` | `string` | — | Yerleşik v2 rehberlik gövdesinin yerini alır. `{{model}}`, `{{effort}}`, `{{roster}}` ve `{{fallback}}` destekler. Yapılandırılmış bir `injectionModel`, özel istemi oluşturmak için yeterlidir. |
| `multiAgentGuidanceEnabled?` | `boolean` | `true` | Yalnızca opencodex kaynaklı v1/v2 geliştirici rehberliğini denetler; yerel ajan varsayılanlarını, araçları, yönlendirmeyi, kadroları veya çaba sınırlarını değiştirmez. |
| `syncCodexSubagentDefaults?` | `boolean` | `false` | Senkronizasyon/yeniden başlatma sırasında `injectionModel` ve isteğe bağlı `injectionEffort`'ı Codex'in yerel varsayılanları olarak yazmayı etkinleştirin. `injectionModel` gerektirir. |
| `subagentModelFallback?` | `string[]` | `[]` | Oluşturulan çocuk turları için öncelik sıralı küresel geri dönüş modelleri. |
| `subagentModelFallbackByModel?` | `Record<string, string[]>` | `{}` | İstenen birincil model kimliğine göre anahtarlanan birincil model başına geri dönüş zincirleri. Bu, rol başına geri dönüş meta verileri için desteklenen yerdir; Codex ajan TOML içindeki `model_fallback`, Codex 0.146+'nın rolü atlamasına neden olur (#1190). |
| `subagentModelFallbackPollMs?` | `number` | `60000` | Kullanılabilirlik probu önbellek aralığı. 1000 ms'nin altındaki değerler varsayılana geri döner. |
| `effortCap?` | `string` | — | Uygun v2 ana turları ve işaretlenmiş çocuk turları için kesin tavan. `low` ile `ultra` arasını kabul eder. |
| `subagentEffortCap?` | `string` | — | Yalnızca oluşturulan çocuk turları için ek tavan. Her iki sınır da geçerli olduğunda daha düşük olan kazanır. |
| `plaintextV2AgentMessages?` | `boolean` | — (ayarlanmamış) | Deneysel tercih. Açık `true` veya `multiAgentMode: "v2-plaintext"`, uygun yerel ChatGPT v2 ebeveynlerinin `spawn_agent`, `send_message` ve `followup_task` mesaj argümanlarını düz metin üretmesini ister. Bkz. [Düz metin v2 ajan mesajları](#düz-metin-v2-ajan-mesajları). |
| `agentTaskRecovery?` | `object` | — | Yönlendirilen sağlayıcılara gönderilen arka uçta şifrelenmiş v2 görevleri için deneysel isteğe bağlı kurtarma. `enabled: true` olmadıkça devre dışıdır; bkz. [Şifrelenmiş v2 görev kurtarma](#şifrelenmiş-v2-görev-kurtarma). |

Arayüzü kontrol paneli veya `ocx v2 status|on|off|mode <v1|default|v2|v2-plaintext>|keep-native-v1 <on|off>|threads
<n>|mode-hint <text|--clear>` ile yönetin. Katalog sabitlemesi değişiklikleri yeni oturumlara uygulanır; düz metin derleyicisi mevcut ayarı, mevcut V2 oturumlarının sonraki uygun istekleri dahil uygun isteklerde izler. `maxConcurrentThreadsPerSession`, bir `config.json` anahtarı değil,
bir `PUT /api/v2` alanıdır; genel v2 etkinken `ocx v2 threads <n>`, Codex'in `$CODEX_HOME/config.toml` dosyasındaki `[features.multi_agent_v2]` altına `max_concurrent_threads_per_session` yazar; genel bayrak kapalıyken katalog sabitlemeleri V2 seçtiğinde (`v2-plaintext`, hibrit `v2` veya model bazlı V2 sabitlemeleri) API ve CLI alt ajan birimini (`N`) koruyarak `[agents]` altına `N` ve `[features.multi_agent_v2]` (`enabled = false`) altına `N + 1` yansıtır, V2 dışı yüzeye dönüldüğünde yansıtmayı temizler.

**Ultra modu** (Alt Ajanlar kontrol paneli anahtarı, `PUT /api/v2` alanı
`multiAgentModeHintText` ve `ocx v2 mode-hint`), Codex'in
`$CODEX_HOME/config.toml` dosyasında
`features.multi_agent_v2.multi_agent_mode_hint_text` yazar. CLI `ocx v2
mode-hint` komutu, `multi_agent_v2` devre dışı bırakıldığında bile bu anahtarı
kalıcı hale getirir; özelliği açıp kapatmaz. İpucu, codex-rs'in çabadan
türetilen çoklu ajan politikasını geçersiz kılar, böylece herhangi bir model ve
herhangi bir akıl yürütme çabası Proaktif yetkilendirme istemini alır; akıl
yürütme çabasını **değiştirmez**. Bir `null` değeri anahtarı kaldırır, böylece
çabadan türetilen politika (ultra = proaktif, aksi takdirde açık) devam eder;
boş veya yalnızca boşluk içeren değerler reddedilir çünkü mevcut bir boş
geçersiz kılma ultra kaynaklı Proaktif mesajı bile bastırır. Alt Ajanlar kontrol
panelinin Ultra modu **açık** anahtarı, yerel özellik etkinken açık v2
yüzeyini (`multiAgentMode: "v2"`, `ocx v2 mode v2` ile eşdeğer) veya genel
zorlamayı kapalı tutan `multiAgentMode: "v2-plaintext"` modunu gerektirir; tek
başına `ocx v2 on` bu kontrol paneli geçidini karşılamaz.

Yönetim API'si `GET`/`PUT /api/v2`, `/api/injection-model`, `/api/effort-caps`,
`/api/subagent-models` ve `/api/subagent-model-fallback` uç noktalarını sunar.
Enjeksiyon modeli güncellemeleri kısmidir; özel istem bu API'deki `prompt`
alanıdır.

Codex Auth sayfası ayrıca Codex'in kendi `default_mode_request_user_input`
özellik bayrağını açıp kapatabilir (`GET`/`PUT
/api/codex-auth/features/default-mode-request-user-input`). Bunu etkinleştirmek,
resmi `codex features enable|disable` CLI'sı aracılığıyla Codex'in
`$CODEX_HOME/config.toml` dosyasına `[features] default_mode_request_user_input
= true` ekler (formatı koruyan düzenleme, devre dışı bırakıldığında tekrar
kaldırılır), bu da Codex'in bir Varsayılan mod oturumunu duraklatmasına ve
`request_user_input` aracıyla size sorular sormasına olanak tanır. Bayrak yukarı
akışta geliştirilme aşamasındadır ve yalnızca yeni oturumlara uygulanır; yüklü
Codex derlemesi bayrağı henüz tanımadığında anahtar yüksek sesle başarısız olur.

Codex CLI güncellemesi kurulumu kullanırken özellik komutu çalıştırılmadan önce `codex_cli_selection_busy` ve `retryable: true` ile HTTP 503 döner. Güncelleme bitince yeniden deneyin; yapılandırma yazma hataları 502 döndürmeye devam eder.

## Kadro ve rehberlik

Etkin v2 kadrosu, `"disabled"` olanlar çıkarıldıktan sonra seçicide görünen ve öncelik sırasına göre
ilk 16'ya giren modellerden yapılandırdıklarınızı içerir. Yalnızca `"v2"` olan alt ajanlar görevi
başkasına devredebilir. `"v1"`, `null` veya eksik alan, alt ajanın görevi kendi başına yapmasına
izin verir. Dışarıda kalan girdiler yapılandırmada saklanır.

Arayüz algılama araç şeklini kullanır. `send_input`, `resume_agent` veya
`close_agent` içeren ad alanlı bir `spawn_agent` v1'dir. `send_message`,
`followup_task`, `interrupt_agent` veya `list_agents` içeren düz bir
`spawn_agent` v2'dir.

V1 rehberliği yalnızca `max` veya `ultra` çabada proaktif metindir. V2, yalnızca
tercih edilen bir model, uygun kadro veya geri dönüş zinciri mevcut olduğunda
proxy kaynaklı bir geliştirici mesajı alır. Yerleşik v2 rehberliğinin 700
karakterlik bir bütçesi vardır ve gerekirse önce kadroyu bırakır. Rehberlik
yeniden oynatma önekleri genelinde tekilleştirilir ve sondaki
`compaction_trigger`'dan önce eklenir.

`injectionModel` ve `injectionEffort`, yerel varsayılan senkronizasyonu
etkinleştirilmedikçe tavsiye niteliğindedir. Yerleşik v2 metni Codex'ten
`fork_turns: "none"` ile `spawn_agent`'a desteklenen model/çaba geçersiz
kılmalarını iletmesini ister. Özel bir `injectionPrompt`, eksik değerleri boş
bir dizeyle değiştirir.

## Yerel Codex varsayılan senkronizasyonu

Etkinleştirildiğinde `syncCodexSubagentDefaults`, işaretçi sahipliğindeki
`[agents] default_subagent_model` ve `default_subagent_reasoning_effort`
alanlarını yazar. Kullanıcıya ait işaretlenmemiş mevcut hedef alanları çakışma
olarak değerlendirilir ve yetkili kalır; kısmi veya belirsiz TOML yazımları
kapalı olarak başarısız olur. `injectionModel`'ı temizlemek katılımı da
temizler. Bu varsayılanlar yeni oluşturulan Codex görevlerini etkiler ve
kendileri yetkilendirmeye neden olmaz.

## Geri dönüş zinciri

Oluşturulan çocuk geri dönüş sırası şöyledir:

1. istenen birincil model;
2. `subagentModelFallbackByModel`'dan model başına zincirler (birincil modelle
   anahtarlanan); ardından
3. küresel `subagentModelFallback` girdileri.

Rol başına geri dönüş zincirleri opencodex yapılandırmasında yer almalıdır.
`$CODEX_HOME/agents/*.toml` içine `model_fallback` yazmak Codex 0.146+'nın tüm
rol dosyasını bilinmeyen bir alan olarak reddetmesine ve rolü atlamasına neden
olur (#1190). TOML'daki eski bir `model_fallback` satırı geriye dönük uyumluluk
için hala okunur, ancak `ocx doctor` bunu bayraklar.

opencodex devre dışı bırakılmış, yönlendirilemez, sağlıksız, soğumada olan veya
kota eşiği adaylarını atlar. Kullanılabilirlik anlık görüntüsü
`subagentModelFallbackPollMs` boyunca önbelleğe alınır. Şifrelenmiş çocuk
görevlerinde zincir, kurallı yerel ChatGPT hedefleriyle ve
`allowEncryptedV2AgentTasks: true` kullanılarak açıkça güvenilen doğrudan anahtar
kimlik doğrulamalı Responses rotalarıyla sınırlıdır. Hiçbiri şifrelenmiş yükü
işleyemezse istek, okunamayan şifreli metni başka bir yere yönlendirmek yerine
başarısız olur. Kombo önce kullanılabilir kurallı yerel hedefi dener; seçilebilir
yerel hedef kalmazsa ya da yerel denemeler tükenirse ve `agentTaskRecovery` etkinse,
şifrelenmiş `NEW_TASK` yönlendirilen
kombo gönderiminden önce bir kez kurtarılır. Kombo kurtarma yalnızca spawn edilen çocuk
turlarında çalışır; doğrudan yönlendirilen yol, konuşma ortasındaki bir model değişimini de
kurtarır.

```json
{
  "multiAgentMode": "v2",
  "subagentModels": ["gpt-6.1-sol", "anthropic/claude-sonnet-5"],
  "injectionModel": "gpt-6.1-sol",
  "injectionEffort": "high",
  "syncCodexSubagentDefaults": true,
  "subagentModelFallback": ["gpt-6-luna"],
  "subagentModelFallbackByModel": {
    "gpt-6.1-sol": ["gpt-6-luna"]
  },
  "subagentModelFallbackPollMs": 60000,
  "subagentEffortCap": "high"
}
```

## Düz metin v2 ajan mesajları

`plaintextV2AgentMessages` yeni yapılandırmada ayarlanmamıştır. Açık `true` veya
ayrı seçilen `multiAgentMode: "v2-plaintext"` bu deneysel yolu etkinleştirir. Mod,
genel zorlamayı kapatırken yeni oturumlar için V2 katalog sabitlemelerini ayarlar.
Kontrol panelindeki onayla veya `ocx v2 mode v2-plaintext --live --acknowledge-plaintext-agent-messages`
ile girin; `PUT /api/v2` üzerinden giriş için `plaintextAgentMessagesAcknowledged: true`
gerekir. Mod bağımsız boole değerini değiştirmez; moddan çıkınca önceki davranışı korunur.

Derleyici mevcut V2 oturumları dahil sonraki uygun isteklerde geçerli ayarı izler.
Çağıran Responses protokolünü kullanmalı ve son hedef kurallı ChatGPT Codex iletimi
olmalıdır: `adapter: "openai-responses"`, `authMode: "forward"` ve tam olarak
`https://chatgpt.com/backend-api/codex`. Varsayılan koşul budur. Resmî OpenAI API üzerinde
çalışan bir alt ajanın ürettiği **yeni** V2 mesajlarını denemek için proxy sürecinde
`OPENCODEX_EXPERIMENTAL_API_V2_PLAINTEXT=1` değerini de ayarlayın; mevcut düz metin ayarı da gönderen
model için etkin olmalıdır. Bu anahtar yalnızca `https://api.openai.com/v1/responses`
adresine gönderen, anahtarla kimlik doğrulayan bir `openai-responses` bağdaştırıcısı ekler.
Alt ajan yanıtları alıcı sağlayıcı tarafından okunabilir ve geçmişte tutulabilir. Özel ağ
geçitleri, diğer sağlayıcılara rotalar ve Responses dışı çağıranlar hariç kalır; iki ayar da
eski mesajları çözmez.
Mevcut şifreli metin çözülmez, kayıtlı geçmiş yeniden yazılmaz ve devre dışı bırakma
geçmişte, sağlayıcı isteklerinde veya yerel yanıt/hata ayıklama durumunda tutulmuş
kopyaları silmez. [Alt ajan yüzeyleri](/tr/guides/sub-agent-surface/) ve
[v1 varsayılanı](/tr/guides/subagent-v1-default/) kapsamı ve riskleri açıklar.

## Şifrelenmiş v2 görev kurtarma

`agentTaskRecovery`, yönlendirilen bir sağlayıcıya ulaşan arka uçta şifrelenmiş
v2 görevleri için deneysel bir uyumluluk yoludur. İki istek biçimi kapsanır:
yönlendirilen bir v2 çocuğu oluşturan yerel bir ChatGPT ebeveyni ve yerel bir
ChatGPT modelinden yönlendirilen bir modele geçirilen canlı bir konuşma —
geçmişi, sonraki her turda arka uçta üretilmiş şifreli bir ajan mesajını yeniden
oynatır ([#4089](https://github.com/lidge-jun/opencodex/issues/4089)).
Varsayılan olarak devre dışıdır.
Açıkça etkinleştirildiğinde ve nihai yönlendirilen görev aksi takdirde
okunamayan bir Fernet yükü içerdiğinde, opencodex iletme modu kimlik
doğrulamasıyla sabit `https://chatgpt.com/backend-api/codex/responses` uç
noktasına ham bir Responses doğrudan geçiş isteği kullanır. ChatGPT düz metin
görevini zorunlu bir fonksiyon çağrısı aracılığıyla döndürür; opencodex daha
sonra yönlendirilen sağlayıcı dağıtımından önce yalnızca bu görev öğesini
standart bir kullanıcı mesajına dönüştürür.

Bu yerel şifre çözme değildir ve Codex hat protokolünü düzeltmez. Belgelenmemiş
ChatGPT arka uç davranışına bağlıdır ve bir arka uç değişikliğinden sonra
çalışmayı durdurabilir. Kurtarılan görev model çıktısıdır, kriptografik olarak
doğrulanmış bir düz metin değildir, bu nedenle bayt bayt doğruluk garanti
edilmez. Kapsamlı bir önbellek ıskalaması kimliği doğrulanmış bir ChatGPT isteği
ekleyebilir, hesap kotasını tüketebilir ve yönlendirilen istekten önce gecikme
ekleyebilir. Aynı kapsamlı görev için eşzamanlı istekler bir kurtarma isteğini
paylaşır. Başlangıç, özellik her etkinleştirildiğinde bir uyarı yazdırır.

Kabul ve saklama kasıtlı olarak dardır:

- kurtarma yalnızca proxy geri döngüye bağlıyken kullanılabilir;
- yalnızca eşleşen bir ChatGPT taşıyıcı/hesap çiftine sahip yerel bir Codex
  arayanı uygundur. Bu, `authMode: "forward"` ile kurallı `openai` sağlayıcısı
  tarafından kullanılan kimlik bilgisi şeklidir; kurtarma yalnızca gelen
  istekteki çifti kullanır ve asla API anahtarı kimlik doğrulamasının, başka bir
  sağlayıcı kimlik bilgisinin veya başka bir Codex hesabının yerine geçmez;
- `x-opencodex-api-key`, `x-api-key`, genel API kimlik bilgileri veya bir proxy
  kabul sırrı kullanan arayanlar mevcut `unreadable_encrypted_agent_task`
  hatasını korur;
- ham ChatGPT kimlik bilgileri yalnızca sabit kodlanmış ChatGPT uç noktasına
  gönderilir ve istek gövdesine, günlüklere, önbellek anahtarlarına veya
  sağlayıcı isteğine asla yerleştirilmez; bellek içi önbellek kapsamı yalnızca
  arayan kimlik bilgisinin ve hesabının süreç açısından rastgele anahtarlanmış
  bir özetini kullanır;
- kurtarma isteği yalnızca `authorization`, eşleşen `chatgpt-account-id`,
  `originator` ve isteğe bağlı `openai-beta` ve `user-agent` meta verilerini
  iletir; opencodex `content-type` ve `accept`'i kendisi ayarlar ve başka hiçbir
  arayan başlığı bu sınırı geçmez;
- kurtarılan düz metin asla günlüğe kaydedilmez veya kalıcı hale getirilmez;
  süreç içi yerel önbellek kimlik bilgisi, üst iş parçacığı ve şifreli metin
  kapsamındadır, 15 dakika sonra sona erer ve hem yapılandırılmış girdi sayısı
  (varsayılan olarak 200, maksimum 512) hem de toplam 8 MiB ile
  sınırlandırılmıştır;
- hatalı biçimlendirilmiş herhangi bir zarf, başarısız kurtarma, zaman aşımı
  veya doğrulama hatası mevcut kapalı başarısız olma hatasını korur; istemci
  iptali 499 döndürür. Hiçbir yol şifreli metni yönlendirilen sağlayıcıya
  iletmez.

### Tehdit modeli

Bu yol, yerel yerel Codex arayanının zaten geçerli bir ChatGPT kimlik bilgisine
sahip olduğunu ve sabit ChatGPT uç noktasının kimliğini doğrulamak için
güvenildiğini varsayar. Özelliği düz metin kahini olarak kullanan genel
proxy/API anahtarı arayanlarına, kimlik bilgilerini başka bir hedefe yeniden
yönlendirmeye, hesaplar arası veya iş parçacıkları arası önbellek yeniden
kullanımına ve hassas veri günlüğüne kaydetme veya kalıcılığına karşı koruma
sağlar. Kabul, her önbellek aramasından önce belirteç yayıncısını, hedef
kitleyi, Codex istemcisini, geçerlilik/başlangıç sınırlarını ve tam hesap
eşleşmesini kontrol eder; uç nokta imza yetkilisi olarak kalır.

Aynı işletim sistemi kullanıcısı olarak çalışan başka bir sürece, güvenliği
ihlal edilmiş bir ChatGPT arka ucuna veya kurtarma modeline, şifrelenmiş görev
içindeki istem enjeksiyonuna, model transkripsiyon hatalarına veya çalışan
proxy'nin bellek incelemesine karşı koruma sağlamaz. Bu nedenle kurtarma çıktısı
kimliği doğrulanmış düz metin yerine güvenilmeyen model çıktısı olarak
değerlendirilmelidir.

```json
{
  "agentTaskRecovery": {
    "enabled": true,
    "model": "gpt-5.6-sol",
    "timeoutMs": 45000,
    "cacheEntries": 200
  }
}
```

Bunu yalnızca ek kimliği doğrulanmış istek, kota kullanımı, süreç içi düz metin
sınırı ve özel arka uç bağımlılığı kabul edilebilir olduğunda etkinleştirin.
Olmadıklarında yerel bir ChatGPT çocuğunu veya v1 heterojen yetkilendirmesini
tercih edin.

Bu kurtarma yolu doğrudan yönlendirilen çocuklara ve bir kombodaki şifrelenmiş
`NEW_TASK` oluşturma isteklerine uygulanır. Aynı anda en fazla 32 kurtarma isteği
etkin olabilir; ek ıskalamalar kapalı olarak başarısız olur. Kullanılabilir kanonik
yerel hedefi olan bir kombo şifreli metni yine doğrudan gönderir; kurtarma yalnızca
seçilebilir yerel hedef kalmadığında çalışır. Kurtarma hatası, tükenen hedefler veya
kullanılamayan hedefler, şifreli metin yönlendirilen sağlayıcıya gönderilmeden yine
kapalı biçimde başarısız olur.

## Çaba sınırları

Sınırlar yalnızca v2 işbirliği özelliğine uygulanır: bir ana tur araçları v2'yi
açığa çıkardığında uygundur, bir çocuk ise yaprak araçları artık işbirliğini
açığa çıkarmasa bile `x-codex-turn-metadata` içinde tam codex-rs
`x-openai-subagent: collab_spawn` veya `"subagent_kind": "thread_spawn"`
işaretçileri taşıdığında uygundur. V1 ana turları, `multiAgentMode: "v1"`,
sıkıştırma, inceleme ve bellek birleştirme turları sınırları atlar.

Sınırlar yalnızca çabayı düşürür. Sınırın üzerindeki veya altındaki bildirilen
en yüksek basamağa otururlar. Bir modelin çaba kontrolü yoksa veya desteklenen
hiçbir basamak uymuyorsa opencodex çabayı kaldırır ve sağlayıcı varsayılanının
uygulanmasına izin verir. `max` ve `ultra` kabul edilirken kontrol paneli `low`
ile `xhigh` arasını sunar.

Yapılandırılmış sınırlar, model effort sabitlemesi olmayan uygun yerel Chat Completions turlarına da uygulanır. Sağlayıcının iletim değerine eşleme yalnızca sabitleme uygulandığında veya sınır değeri değiştirdiğinde yapılır; aksi hâlde yerel çağıran değeri özgün yazımını korur.

v1, varsayılan ve v2 davranışının yeni başlayanlara yönelik açıklaması için [Alt
ajan yüzeyleri](/tr/guides/sub-agent-surface/) sayfasına bakın.

## V1 eşitlemesi sırasında CLI güncellemeleri

`multiAgentMode: "v1"` eşitlemesinin Codex'in genel v2 geçersiz kılmasını kapatması
gerekiyorsa, devam eden bir Codex CLI güncellemesi eşitlemeyi geçici olarak reddedebilir.
Güncelleme bittikten sonra yeniden deneyin. Zaten v1 kullanan bir Codex dizini, yerel
özellik komutu gerekmediği için güncelleme sırasında da eşitlenebilir.
