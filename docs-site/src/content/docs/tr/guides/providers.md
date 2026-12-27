---
title: Sağlayıcılar
description: opencodex'in bir LLM sağlayıcısıyla kimlik doğrulaması yapmasının ve konuşmasının her yolu — OAuth, API anahtarı, ChatGPT iletme ve yerel.
---

Bir **sağlayıcı**, bir yukarı akış LLM uç noktası artı ona nasıl ulaşılacağıdır:
bir adaptör, bir temel URL, bir kimlik doğrulama modu ve isteğe bağlı bir model
listesi. Sağlayıcılar `~/.opencodex/config.json` içinde `providers` altında
bulunur.

## OpenAI hesap modları

| Sağlayıcı kimliği | Kullanım | Kimlik bilgisi/hesap kuralı |
| --- | --- | --- |
| `openai` | Codex girişi | Pool (varsayılan) ana hesap artı eklenen hesapları seçer; Direct yalnızca geçerli arayan/ana girişi kullanır. |
| `openai-apikey` | OpenAI API | Yalnızca yapılandırılmış API anahtarı/anahtar havuzu; Codex hesaplarını asla okumaz. |

Sağlayıcılar sayfasındaki Pool/Direct seçeneğiyle yalın `gpt-5.6-sol` kullanın
veya API için `openai-apikey/gpt-5.6-sol` kullanın. Kimlik bilgisi rotaları asla
birbirine geri dönmez (fall through yapmaz). API rotası 922.000 bağlam /
922.000 maksimum girdi meta verisi yayınlar. `sol-pro`, `terra-pro` ve
`luna-pro` sanal kimlikleri, hat temel modeli artı `reasoning.mode: "pro"`
kullanırken seçilen genel kimliklerini korur.

Yerleşik `openai` sağlayıcısı eksikse veya devre dışıysa, kontrol paneli
Hesaplar seçicisi ve Codex Auth sayfası onu geri yükleyebilir: bulunmayan
satırlar kurallı önayardan oluşturulur, devre dışı bırakılmış kurallı satırlar
kayıtlı mod veya model ayarlarını değiştirmeden yeniden etkinleştirilir ve
kurallı olmayan `openai` satırlarına bu kurtarma yolu sunulmaz.

### Sağlayıcılar genel bakış havuz kapasitesi

Pool modundaki Codex girişi için Sağlayıcılar genel bakışı, sağlayıcı toplamı
olarak rastgele bir hesabı sunmak yerine havuzun kullanılan kapasitesinin
yapılandırılmış ağırlıklı bir tahminini gösterir. Aynı satır ayrıca geçerli
etkin hesabın ham kota yüzdesini de gösterir; böylece havuz tahminini yeni bir
isteğin kullanacağı hesaptan ayırt edebilirsiniz.

Sıfırlama bilgisi mevcut olduğunda genel bakış, bir sonraki sıfırlama zamanını
ve bu sıfırlamanın kurtarması beklenen kapasiteyi `+%N havuz kapasitesi` olarak
gösterir. **Eksik kapsam (Incomplete coverage)**, bir veya daha fazla havuz
hesabının örneğin planları veya kotaları bilinmediği, okumaları eski olduğu veya
hesap duraklatıldığı ya da yeniden kimlik doğrulama gerektirdiği için tahmine
güvenli bir şekilde katkıda bulunamadığı anlamına gelir.

**Kısmi pencere kapsamı (partial window coverage)** uyarısı, dahil edilen bazı
hesapların bir kota penceresini bildirdiği ancak diğerini bildirmediği anlamına
gelir. Genel bakış bu pencereleri ayrı tutar ve eksik okumayı o pencere için
kullanım olarak değerlendirmek yerine etkilenen her pencereyi eksik olarak
işaretler.

Bu tahmin yalnızca görüntüleme amaçlıdır. Hesap seçimini, oturum bağlılığını,
otomatik geçişi, soğuma sürelerini veya diğer herhangi bir yönlendirme kararını
değiştirmez. Bireysel hesap durumu ve yönlendirme kontrolleri için [Codex Auth
hesap havuzu](/tr/guides/web-dashboard/#codex-auth-ve-hesap-havuzları) bölümünü
kullanın.

Sevk edilen v1 yapılandırmaları otomatik olarak işaretçi 2'ye ve tek bir seçenek
duyarlı satıra geçer. Orijinal yapılandırma
`~/.opencodex/config.json.pre-openai-tiers-v2.bak` konumunda bir kez tutulur;
`cp ~/.opencodex/config.json.pre-openai-tiers-v2.bak ~/.opencodex/config.json`
ile geri yükleyin.

## Kimlik doğrulama modları

Sağlayıcı yapılandırmaları üç `authMode` değerini kabul eder (`key`
varsayılandır). Yerleşik kayıt defteri yerel önayarları da ayrı olarak
etiketler; bunlar normalde hem `authMode` hem de `apiKey`'i atlar.

| `authMode` | Nasıl kimlik doğrular | Tarafından kullanılır |
| --- | --- | --- |
| `key` | API anahtarınızı gönderir (`Authorization: Bearer …` veya adaptör başına `x-api-key` / `api-key`). Anahtar bir sabit değer veya bir `${ENV_VAR}` başvurusu olabilir. | Çoğu sağlayıcı. |
| `forward` | **Gelen Codex kimlik doğrulama başlıklarınızı** birebir sağlayıcıya iletir — hiçbir anahtar saklanmaz. Bu, ChatGPT girişi doğrudan geçişidir. | OpenAI (`openai-responses` adaptörü). |
| `oauth` | Saklanan bir OAuth erişim belirtecini çözer (süresi dolmadan önce otomatik olarak yenilenir) ve bunu taşıyıcı anahtar olarak kullanır. | xAI, Anthropic, Kimi, Kiro, Google Antigravity, Cursor, Command Code, GitHub Copilot, Nous Portal. |

[`retryOn429`](/tr/reference/configuration/) aynı anahtarla 429 yeniden oynatma
özelliği yalnızca API anahtarı sağlayıcıları için geçerlidir (`authMode:
"key"`). OAuth, iletme ve yerel önayarlar hariç tutulur — kimlik bilgileri asla
aynı belirteç üzerinde yeniden oynatılmamalıdır ve yerel çalışma zamanlarının
korunacak uzak bir anahtarı yoktur. Belgelenmiş hedefe özgü varsayılanlar dışında isteğe bağlıdır. Standart Mistral Chat, mevcut istek genelindeki gönderim hakkı içinde sabırlı bir yeniden deneme politikası (6 yeniden oynatma, 10 saniyelik yedek aralık) kullanır. `enabled: false` dahil açık `retryOn429` ayarları önceliklidir. Mistral önayarı, sağlanan istem önbelleği anahtarlarını da varsayılan olarak iletir; `promptCacheKey: false` iletmeyi kapatır. Önbellek yakınlığı yeniden kullanım olasılığını artırır, ancak önbellek isabetini garanti etmez ve belirteç verimi sınırlarını kaldırmaz.

Mistral, hem Studio hem Vibe anahtarları için tek bir API anahtarı sağlayıcısı kullanır. Anahtar türleri ve plan hakları [Mistral'ın API anahtarı belgelerinde](https://docs.mistral.ai/admin/identity-access/api-keys) açıklanır; proxy anahtardan abonelik katmanı çıkarmaz. Tüm modellerde, yukarı akışın açıkça bildirdiği `Retry-After` süreleri aynı kimlik bilgisi ve model üzerindeki çağrılar arasında paylaşılır. Yeniden deneme zamanı içermeyen bir 429, geçerli dakikalık sayaçlar kapasitenin tükendiğini gösterdiğinde veya reddedilen sorgunun ölçülen maliyeti kalan belirteçleri aşıp ilan edilen tam hakka sığdığında temkinli bir 60 saniyelik kurtarma beklemesi başlatabilir. Bu, sunucu sıfırlamasının kesin bir tahmini değil, yerel bir kurtarma politikasıdır. Sağlıklı trafik, bir sonraki sorgunun önbelleğini veya maliyetini asla tahmin etmez. Beklemeden sonra tek bir kurtarma yoklaması çalışır; başarılı olursa normal trafik geri gelir. Eksik, hatalı biçimli, sıfır haklı, aylık hakkı tükenmiş veya tam hakkın üzerindeki kanıtlar bir sıfırlama uydurmaz ve geçmişi sıkıştırmaz. `requestPacing: { "enabled": false }` veya `retryOn429: { "respectRetryAfter": false }` paylaşılan hız ayarlamasını kapatır. Aynı anahtarla yeniden oynatmada, Mistral'ın yeniden deneme süresi `retryOn429.maxIntervalMs` değerini aşarsa proxy erken yeniden oynatmak yerine 429'u ve yeniden deneme ipucunu döndürür. Döngüsel (round-robin) anahtar seçimi etkinse bekleyen istekler anahtar soğuma sürelerini yeniden denetler ve yedek anahtar için hız kapasitesi alır; çıktıdan önceki bir anahtar reddi, isteğin mevcut gönderim sınırı içinde sağlıklı bir anahtarla kurtarılabilir. Bağlam pencereleri ve model başına sıkıştırma tercihleri bağımsız kalır.

## 1. ChatGPT girişi (iletme / doğrudan geçiş)

`openai` sağlayıcısı **hiçbir API anahtarına** ihtiyaç duymaz. Direct, kimlik
bilgilerini mevcut `codex login`'inizden iletir; Pool, aynı arka ucu kullanmadan
önce bir ana veya eklenen Codex hesabını çözer:

```json
{
  "openai": {
    "adapter": "openai-responses",
    "baseUrl": "https://chatgpt.com/backend-api/codex",
    "authMode": "forward"
  }
}
```

Yalnızca özenle seçilmiş bir başlık kümesi iletilir (`FORWARD_HEADERS`:
yetkilendirme, ChatGPT hesap kimliği, OpenAI beta/originator/oturum — bkz.
[Adaptörler](/tr/reference/adapters/)). Bu yol aynı zamanda [web araması ve
vizyon sidecar'larını](/tr/guides/sidecars/) çalıştıran yoldur.

ChatGPT doğrudan geçiş kataloğu, bunları kullanabilen hesaplar için yalın
GPT-5.6 Sol/Terra/Luna slug'larını (`gpt-5.6-sol`, `gpt-5.6-terra`,
`gpt-5.6-luna`) da katmanlar.

## 2. Hesap girişi (OAuth)

Sağlayıcı önayarları hesap girişini kullanabilir — deneysel resmi olmayan bir cihaz
akışı köprüsü aracılığıyla GitHub Copilot da buna dahildir. opencodex bunların kimlik
bilgilerini `~/.opencodex/auth.json` içinde saklar ve otomatik olarak yeniler.
Oturum açma CLI'sı `ocx login codex` komutunu da kabul eder; bu yukarıdaki sağlayıcılardan biri
değildir: komut Codex hesap havuzu girişine yönlendirilir (`ocx account login codex` ile aynı akış).
Havuzun kendi hesap defteri vardır, bu nedenle bu yol çalışan bir proxy gerektirir. `chatgpt` ve
`openai` aynı yolun takma adlarıdır.

```bash
ocx login xai          # xAI Grok
ocx login anthropic    # Anthropic Claude (Pro/Max)
ocx login kimi         # Moonshot Kimi
ocx login nous         # Nous Portal (cihaz yetkisi; ücretsiz + ücretli modeller)
ocx login kiro         # kiro-cli kimlik bilgilerini içe aktarın (veya belirteç geri dönüşü)
ocx login google-antigravity
ocx login cursor       # bağımsız Cursor PKCE girişi
ocx login command-code # Command Code tarayıcı OAuth (veya ~/.commandcode/auth.json içe aktarma)
ocx login devin       # Cognition/Devin: önce Devin CLI kimliği içe aktarılır, yoksa Auth0 tarayıcı girişi
ocx login dsh-account # DeepSeek Harness Desktop (~/.dsh/.credentials.yaml yetkisi içe aktarılır)
ocx login github-copilot  # GitHub cihaz akışı → Copilot belirteci (Copilot Pro/Business)
ocx login codex        # Codex hesap havuzu (takma adlar: chatgpt, openai; çalışan bir proxy gerekir)
ocx logout <saglayici>
```

| Sağlayıcı | Adaptör | Temel URL | Notlar |
| --- | --- | --- | --- |
| `xai` | `openai-chat` | `https://cli-chat-proxy.grok.com/v1` | OAuth ayrı Grok CLI abonelik ağ geçidini kullanır. API anahtarı geçersiz kılması `https://api.x.ai/v1` kullanır ve Priority Processing ekleyebilir. Canlı öncelikli Grok kataloğu; `grok-4.5` geri dönüş varsayılanıdır. |
| `anthropic` | `anthropic` | `https://api.anthropic.com` | Claude modelleri; canlı model listesi `/v1/models` üzerinden getirilir. |
| `kimi` | `openai-chat` | `https://api.kimi.com/coding/v1` | Kimi Code modelleri. `kimi-for-coding` artık K2.8 Preview modelini gösterir; 1 milyon token bağlam, `low`/`high`/`max` akıl yürütme ve metin ile görsel girdisi sunar. `k3-256k` için bağlam sınırı sabit 256K'dır. |
| `kimi-responses` | `openai-responses` | `https://api.kimi.com/coding/v1` | `kimi` ile aynı OAuth oturumunu ve model listesini Responses üzerinden kullanır. Akıl yürütme içeriği sunucuda şifreli kalır; araç çağrıları ve sonuçları görünürdür. Panodaki **Add provider** seçicisinden (**Kimi (Responses)**) veya `ocx provider add kimi-responses --live` ile ekleyin. Kendi oturumu yoktur: Kimi'de oturum açıkken eklemek ikinci bir giriş istemez, seçicideki bu girişten oturum açmak da yalnızca bu satırı oluşturur ve `kimi` satırına dokunmaz. Hangi satırdan çıkış yapılırsa yapılsın (`ocx logout kimi` veya `ocx logout kimi-responses`, yerelde ya da `--live` ile, veya panodaki iki satırdan birinde **Logout**), iki satır için de etkin Kimi hesabı kaldırılır ve bu bildirilir; kayıtlı başka bir Kimi hesabı varsa iki satır için de o etkin olur; duraklatılmışken iki satır da onu kullanmaz, yeniden giriş gerektiriyorsa o hesapla yeniden giriş yapın. Bir satırı panelden (veya `--live` ile) silmek, diğer satır kullandığı sürece oturumu korur, sonuncuyu silmek oturumu da siler; yerel `ocx provider remove`, diğer sağlayıcılarda olduğu gibi kayıtlı oturumları yerinde bırakır. |
| `nous` | `openai-chat` | `https://inference-api.nousresearch.com/v1` | Nous Research abonelik ağ geçidi (Hermes Agent'ın kullandığı aynı arka uç). `portal.nousresearch.com`'a karşı cihaz yetkilendirmesi girişi; erişim belirteci istek başına çıkarım JWT'sidir. Oturum açmış hesaptan canlı olarak keşfedilen karışık ücretli + `:free` model kataloğu (`tencent/hy3:free`, `stepfun/step-3.7-flash:free`, ...). Yenileme belirteçleri tek kullanımlıktır ve her yenilemede döndürülür. |
| `kiro` | `kiro` | `https://runtime.us-east-1.kiro.dev` | İlk oturum açma, kurulu ve oturum açılmış `kiro-cli` oturumunu içe aktarır (Unix'te `curl -fsSL https://cli.kiro.dev/install` &#124; `bash` ile kurun; Windows PowerShell'de `irm 'https://cli.kiro.dev/install.ps1'` &#124; `iex` kullanın; ardından `kiro-cli login` çalıştırın). **Hesap ekle**, `kiro-cli` oturumunu kapatır, `kiro-cli` tarafından kullanılan hesabı değiştiren yeni bir tarayıcı girişi başlatır ve hesap kapsamlı profil meta verilerini saklar. Mevcut OpenCodex hesapları korunur ve iptal veya başarısızlık önceki `kiro-cli` oturumunu geri yükler. |
| `google-antigravity` | `google` | `https://daily-cloudcode-pa.googleapis.com` | Cloud Code Assist hattı üzerinden Google OAuth. Canlı keşif CCA'nın kimlik doğrulamalı `v1internal:fetchAvailableModels` uç noktasını kullanır ve oturum açmış hesap için kullanılabilir olan ajan modellerini yayınlar; sürdürülen katalog geri dönüş olarak kalır. |
| `cursor` | `cursor` | `https://api2.cursor.sh` | Deneysel PKCE girişi, canlı HTTP/2 aktarımı ve hesap filtreli model keşfi. |
| `devin` | `devin` | `https://server.codeium.com` | Deneysel, resmi olmayan Cognition/Devin köprüsü. Giriş önce kurulu Devin CLI'nin zaten tuttuğu kimlik bilgisini içe aktarır (`devin auth login`, `devin-session-token`'ı kendi `credentials.toml` dosyasına yazar); yoksa tarayıcıda Auth0 oturumunu açar ve yapıştırılan belirteci `RegisterUser` ile uzun ömürlü bir API anahtarına dönüştürür. `ocx login devin-cli` kullanımdan kaldırılmış bir takma ad olarak çalışmaya devam eder. Modeller hesaba göre `GetCascadeModelConfigs` ile keşfedilir; akış yalnızca Connect-RPC üzerindeki `runTurn` yolunu kullanır. Panel ön ayarında varsayılan olarak yer almaz. |
| `dsh-account` | `dsh-account` | `https://api.deepseek.com/anthropic` | Kurulu ve oturum açılmış DeepSeek Harness (DSH) Desktop hesabını yeniden kullanan deneysel, içe aktarma öncelikli hesap sağlayıcısı. Açık içe aktarma sırasında `~/.dsh/.credentials.yaml` dosyasından kesinlikle salt okunur kimlik bilgilerini okur. DeepSeek API anahtarı faturalandırmasından bağımsızdır. |
| `github-copilot` | `openai-chat` | `https://api.githubcopilot.com` | Deneysel. GitHub cihaz akışı + `copilot_internal` değişimi (VS Code OAuth istemcisi). Aktif bir Copilot aboneliği gerektirir; resmi bir üçüncü taraf API değildir. |


### Veri yerleşimi GitHub Enterprise Cloud üzerinde GitHub Copilot

Varsayılan `github.com` oturum açma akışı değişmez. `octocorp.ghe.com` gibi veri yerleşimli bir kiracı için oturum açmadan önce `github-copilot` sağlayıcısında şemasız ana makine adını ayarlayın:

```sh
ocx provider add github-copilot --github-copilot-host octocorp.ghe.com
ocx provider edit github-copilot --github-copilot-host octocorp.ghe.com
ocx login github-copilot
```

Kabul edilen değerler `github.com`, boş veya tek etiketli `<tenant>.ghe.com` biçimidir; GitHub Enterprise Server ve rastgele ana makineler reddedilir. Oturum açma ve belirteç yenileme `https://<tenant>.ghe.com`, hesap ve belirteç değişimi `https://api.<tenant>.ghe.com`, model keşfi ve çıkarım ise yalnızca kiracının `copilot-api.<tenant>.ghe.com` (veya `copilot-proxy.<tenant>.ghe.com`) adresini kullanır. Kiracı dışındaki uç nokta genel Copilot ana makinesine düşmek yerine reddedilir ve saklanan her kimlik bilgisi kendi ana makinesini korur. `--github-copilot-host -` ayarı temizler.

Google Antigravity hesap ve sağlayıcı kota sorguları, model listesine geri dönüş dahil sabit Google uç noktalarını kullanır. Bu hedefler için şeffaf Fake-IP DNS desteklenirken TLS doğrulaması, yönlendirme reddi ve özel adres kontrolleri korunur. Özel base URL yalnızca model isteklerini değiştirir; `NO_PROXY` doğrudan bağlantı politikasını korur.

### Google araç şeması kayıp tanılaması

Google araç bildirimleri seçilen uç nokta sınıfına göre derlenir. Sağlayıcı hata ayıklaması
`ocx debug provider on`, kontrol panelindeki Logs anahtarı veya `OCX_DEBUG=1` ile açıldığında,
politika yokken veya `compatible` iken uyumluluk dönüşümü sırasında oluşan şema kaybı bir
`[ocx:google:google-tool-schema-loss]` kaydı yayınlar
(`ocx debug provider logs -f` ile takip edin). Kayıt yalnızca rapor sürümünü, uç nokta sınıfını,
bir `lossy` göstergesini, sınırlı bir belirsiz karşılaştırma sayısını, sınırlı sayımlara sahip sabit kayıp kategorilerini ve kesilme işaretini
taşır. Araç ve özellik adları, yollar, değerler ve şema metni hiçbir zaman dahil edilmez. Politika
yoksa veya `compatible` ise dönüşüm reddedilmeden gözlemlenir. `reject-lossy` altında, ilk derleme
kayıplıysa veya sınırlı karşılaştırmanın sonucu belirsizse gönderimden önce reddedilir; reddedilen
istek için ayrı bir kayıp kaydı yayınlanmaz.
`reject-lossy` altında, kısıtları kaldıracak bir Vertex veya Cloud Code Assist onarımı
aynı şekilde içeriksiz bir `google-tool-schema-repair` kaydı üretir ve değiştirilmiş gönderim yapmadan
özgün 400 yanıtını döndürür; politika yoksa veya `compatible` ise onarılan istek daha önce olduğu gibi
yeniden gönderilir. Doğrudan AI Studio bu onarımı yapmaz. Yerel çıktı şemaları iki politika yolunun da
dışındadır. [Hata ayıklama komutu başvurusuna](/tr/reference/cli/agents/) bakın.


Uç bir Nous yenileme hatasından sonra yeniden kimlik doğrulamak için `ocx login
nous` çalıştırın.

Kurallı Kimi Coding Plan önayarları için (`kimi` hesap girişi ve `kimi-code` API
anahtarı), opencodex Chat Completions isteğine yalnızca arayan tarafından
sağlanan kararlı bir `prompt_cache_key` iletir; asla bir tane oluşturmaz. Kimi,
Code Plan önbellek isabet oranlarını artırmak için gerekli olarak kararlı bir
oturum/görev anahtarı belgelerken, anahtarsız istekler anahtarsız kalır. Dahil
edilmiş bir yukarı akış alanı reddederse opencodex bunu kaldırmaz ve yeniden
denemez veya kayıtlı yapılandırmayı değiştirmez. Diğer sağlayıcılar varsayılan
olarak reddedilir kalır.

`kimi`, `kimi-code` ve `kimi-responses` için `k3`, `k3[1m]` ve `k3-256k` maliyetleri,
varsayılan beş dakikalık önbellek yazma ücretini kullanan [API fiyatlarına](https://platform.kimi.ai/docs/pricing/chat)
dayalı tahminlerdir. Code Plan faturasını veya kotasını yansıtmazlar: K3'ün 1M sürümü,
`k3-256k` modelinin yaklaşık iki katı kota tüketir. `kimi-for-coding` artık K2.8 Preview'a
yönlendiği için eski K2.7 fiyatı kullanılmaz. Kullanıcı `modelCosts` tanımlamadıkça maliyet
bilinmez; bilinmeyen maliyetleri dışlayan yönlendirme kuralları bu takma adı eleyebilir.

OAuth'u [web kontrol panelinden](/tr/guides/web-dashboard/) de
başlatabilirsiniz.

### Birden fazla OAuth hesabı

Kimlik bilgileri kararlı bir hesap kimliği veya e-posta içeren OAuth
sağlayıcıları birden fazla oturum tutabilir. Sağlayıcılar sayfası bu hesapları
bir açılır menüde gösterir, başka bir tane eklemenize izin verir ve diğerlerinin
oturumunu kapatmadan etkin hesabı değiştirir. Normal oturum açmada kimliği olmayan
Kimi kimlik bilgileri etkin yuvanın yerini alır; açık **Hesap ekle** akışı mevcut
yuvayı korur ve ayrı yeni yuvayı etkinleştirir. Kiro hesapları, varsa oturum açan kullanıcının e-posta adresi ile profil ARN'si birlikte kullanılarak ayırt edilir; aynı kuruluş profilini paylaşan kullanıcılar ayrı kimlik bilgilerini koruyabilir. `chatgpt` her zaman tek yuvalıdır çünkü Codex havuz hesaplarının
ayrı bir defteri vardır. Belirteçler `~/.opencodex/auth.json` içinde kalır;
`/api/oauth/accounts` yalnızca maskelenmiş meta verileri döndürür.

### Cockpit Tools Antigravity içe aktarma

v1 için OpenCodex, yalnızca `google-antigravity` sağlayıcısı için bir **Cockpit
Tools Antigravity** JSON dışa aktarımını içe aktarır. Sağlayıcılar kontrol
panelinde, bu sağlayıcının Hesaplar sekmesinden yerel JSON dosyasını seçin.
Kontrol paneli dosya içeriğini veya kimlik bilgisi değerlerini göstermez;
yalnızca içe aktarılan, güncellenen, başarısız olan ve desteklenmeyen sayıları
bildirir. Diğer Cockpit sağlayıcıları v1'de reddedilir.

CLI, dışa aktarmayı yalnızca bir dosyadan veya standart girdiden kabul eder —
asla bir komut argümanına yapıştırmayın:

```bash
ocx account import google-antigravity --format cockpit-tools --file <yol> [--json]
cat accounts.json | ocx account import google-antigravity --format cockpit-tools --stdin [--json]
```

Satır içi JSON ve fazladan konumsal argümanlar reddedilir. Dışa aktarılan
dosyaları gizli tutun ve içe aktardıktan sonra silin veya güvenli bir şekilde
saklayın.

### OAuth güvenilirliği

opencodex, eşzamanlı isteklerin kimlik bilgisi deposuyla yarışmaması için
belirteç yenilemeyi ve Codex havuz yönlendirmesini koordine eder. Bu
güvenilirlik ve tanılama çalışmasıdır — sağlayıcı yaptırımlarından, hız
sınırlarından veya hesap işlemlerinden korumayı **garanti etmez**.

**Yenileme koordinasyonu.** Yönlendirilen bir aramadan önce süresi dolmuş bir
erişim belirteci `(sağlayıcı, hesap)` başına bir kez yenilenir:

1. Süreç içi tek uçuş — eşzamanlı arayanlar bir yenileme vaadini paylaşır.
2. Hesap başına dosya kilidi — süreçler arası yazıcılar aynı hesap üzerinde
   serileşir.
3. Nesil CAS — yalnızca saklanan kimlik bilgisi nesli hala eşleştiğinde kalıcı
   hale getirin; daha yeni bir yazıcı kazanır ve daha eski bir yenileme sonucu
   onun üzerine yazamaz.

Uç yenileme hataları sonsuza kadar yeniden denemek yerine hesabı yeniden kimlik
doğrulama gerektiriyor olarak işaretler.

**Soğuma süreleri (Codex havuzu).** Yukarı akış `429` / kota yanıtları
`Retry-After`'dan, kota `reset` başlıklarından (sınırlı) veya kısa bir
varsayılan geri çekilmeden sabit bir soğuma süresi ayarlar. Açık bir
`Retry-After` soğuma süresindeki hesaplar erken araştırılmaz; sıfırlamadan
türetilen soğuma süreleri, sağlayıcıyı boğmadan kurtarmanın algılanabilmesi için
tempolu bir araştırma kiralama süresi alabilir. Sıfırlamadan türetilen yerel
model soğuma süreleri, paylaşılan yerel kotayı (GPT-5.6 Terra/Luna dahil)
`gpt-reserve` kotasından ayrı tutar. Paylaşılan gruptaki modeller birbirini
korur; sıradan bir isteğin başarısı Reserve soğuma süresini kaldırmaz.
Açık `Retry-After` ve varsayılan soğuma süreleri her zaman hesap genelinde kalır.

**Oturum bağlılığı.** Codex iş parçacığı→hesap bağlılığı işleme özeldir
(yalnızca bellek içindedir; proxy yeniden başlatmalarında kalıcı değildir).
Kimlik bilgisi hatalarında (`401` / `403`) hesap yeniden kimlik doğrulama için
karantinaya alınır ve bu hesap için bağlılıklar temizlenir. `429`'da hesap
soğuma süresine girer, bağlılıklar temizlenir ve havuz seçimi dönebilir — iş
parçacıkları bir hız sınırı yanıtı boyunca sabitlenmez.

**Codex istemci meta verileri.** ChatGPT iletme yolu, özenle seçilmiş
`FORWARD_HEADERS` izin listesinden geçer (yetkilendirme, `chatgpt-account-id`,
originator, oturum/iş parçacığı kimlikleri ve ilgili Codex başlıkları — bkz.
[Adaptörler](/tr/reference/adapters/)). Havuz modu yalnızca seçilen kimlik
bilgisiyle eşleşecek şekilde yetkilendirmeyi ve `chatgpt-account-id`'yi yeniden
yazar. opencodex, arayan kişi bunları göndermediğinde resmi istemci kimliği
(örneğin `originator`, oturum veya iş parçacığı başlıkları) **uydurmaz**.

**Tanılama ve yeniden kimlik doğrulama.** İnsan tarafından okunabilir `ocx
status`, bir OAuth sağlık bloğu yazdırır (maskelenmiş hesap kimlikleri, belirteç
yok). `ocx doctor`, yazılabilir depo / tek uçuş denetimleri ve bir kurtarma
Eylemi içeren UYARI satırlarıyla bir OAuth güvenilirlik bölümü ekler. Bir OAuth
sağlayıcı hesabının yeniden kimlik doğrulaması gerektiğinde `ocx login
<saglayici>` çalıştırın (veya kontrol panelinde Yeniden Kimlik Doğrula'yı
kullanın). Codex havuz hesapları bir `ocx login` sağlayıcısı değildir — kontrol
paneli Codex hesap havuzu aracılığıyla yeniden kimlik doğrulaması yapın. CLI
referansında [`ocx status` / `ocx doctor`](/tr/reference/cli/) bölümüne bakın.

### Kiro kimlik bilgisi içe aktarma

Panelde **AWS IAM Identity Center** seçeneğini seçip kuruluşunuzun AWS erişim portalı URL’sini ve SSO bölgesini girin. Tarayıcıda cihaz kodunu onaylayın ve birden fazla Kiro profili varsa kaydedilecek profili seçin. CLI veya SSH gerekmez. Aşağıdaki CLI adımları **Kiro CLI** seçeneği içindir.

Kiro oturum açma Kiro CLI'yı bekler: Unix'te `curl -fsSL
https://cli.kiro.dev/install | bash` ile kurun; Windows PowerShell'de `irm
'https://cli.kiro.dev/install.ps1' | iex` kullanın; ardından `kiro-cli login`
ile oturum açın. Bir `kiro-cli` oturumu olmadan `ocx login kiro`, yapıştırılmış
bir erişim belirtecine veya `KIRO_ACCESS_TOKEN` ortam değişkenine geri döner.

`ocx login kiro` içe aktarma yolu platform Kiro CLI depolarını arar ve SQLite
veritabanlarını salt okunur olarak açar. İki ortam değişkeni kaynak ve belirteç
satırı seçimini açık hale getirir:

- `KIROCLI_DB_PATH` standart olmayan bir Kiro CLI SQLite veritabanını seçer. Yol
  zaten mevcut olmalıdır; bu içe aktarma yolu sırasında opencodex veritabanı,
  WAL veya SHM dosyalarını oluşturmaz veya değiştirmez.
- `KIROCLI_TOKEN_KEY`, bir veritabanı birden fazla belirsiz belirteç satırı
  içerdiğinde tam `auth_kv` belirteç anahtarını seçer. Eksik bir seçim tahmin
  etmek yerine girişi başarısız kılar.

Windows'ta içe aktarma `%LOCALAPPDATA%\Kiro-Cli\data.sqlite3` dosyasını arar.
Zorunlu/hesap ekleme girişi yerel CLI ikili dosyasına da ihtiyaç duyar:
opencodex önce `PATH`'i kullanır, ardından
`%LOCALAPPDATA%\Kiro-Cli\kiro-cli.exe` ve `C:\Program
Files\Kiro-Cli\kiro-cli.exe`'ye geri döner.
Bu klasörlerin hiçbirinde `kiro-cli.exe` yoksa, aynı iki `Kiro-Cli` klasöründeki `kiro.exe`
kullanılır. opencodex, `PATH` üzerinde veya paylaşılan macOS/Linux bin dizinlerinde bulunan kısa
`kiro` ya da `kiro.exe` dosyasını asla çalıştırmaz; CLI'yi orada `kiro-cli` adıyla kurun veya bağlayın.

Başarılı bir içe aktarmadan sonra opencodex içe aktarılan kimlik bilgisini
`~/.opencodex/auth.json` dosyasına kalıcı hale getirir. Bu değişkenleri ve
seçilen veritabanını gizli tutun. Hata raporlarına veritabanı dosyalarını veya
ham oturum açma tanılamalarını eklemeyin.

**Hesap ekle** ayrı bir yazma iş akışıdır: geçerli oturumun anlık görüntüsünü
alır, `kiro-cli` oturumunu kapatır ve yeni tarayıcı girişini içe aktarır. Oturum
açma iptal edilirse veya başarısız olursa (OpenCodex kimlik bilgisini kalıcı
hale getirirken dahil), geri alma işlemi önceki oturum anlık görüntüsünü
yayınlamadan önce Kiro CLI veritabanını değiştirir ve geçerli WAL, SHM ve günlük
sidecar'larını kaldırır.

Bu geri alma yalnızca bir anlık görüntüden mümkün olduğundan, bir oturum deposu
mevcut olduğunda ancak yakalanamadığında (okunamayan dosya, uyumsuz şema veya
belirsiz bir belirteç seçimi), `KIROCLI_DB_PATH` / `KIRO_CLI_DB_FILE` içe
aktarma okumalarını canlı CLI deposundan uzaklaştırdığında veya mevcut bir
birincil CLI veritabanında tanınan bir belirteç satırı olmadığında **Hesap
ekle** `kiro-cli` oturumunu kapatmayı reddeder. Normal `kiro-cli` veri yolu
altındaki okunamayan veritabanını onarın veya kaldırın, bu içe aktarma
seçicilerini kaldırın ve ardından yeniden deneyin. Mevcut bir `kiro-cli` oturumu
olmayan bir makineden oturum açmak bundan etkilenmez.

### DeepSeek Account (DSH)

`dsh-account`, kurulu bir DeepSeek Harness (DSH) Desktop uygulamasının kimliği doğrulanmış hesap bilgilerini yeniden kullanmak üzere tasarlanmış deneysel, içe aktarma öncelikli bir hesap sağlayıcısıdır.

- **DeepSeek API Anahtarından Bağımsız:** `dsh-account`, kullanıcının kimliği doğrulanmış DeepSeek oturum kotasını (normal/bonus cüzdan bakiyeleri ve toplam harcama) kullanırken, `deepseek` sağlayıcısı platform API anahtarı bakiyesinden ücretlendirilir. Bu iki kimlik bilgisi alanı ve yönlendirmesi kesinlikle ayrıdır ve birbirine asla geri dönüş yapmaz.
- **Yalnızca Açık İçe Aktarma:** OpenCodeX, DeepSeek Harness'in kurulu ve oturum açılmış olup olmadığını (`~/.dsh/.credentials.yaml`) algılar, ancak kullanıcının açık bir komutu (`ocx login dsh-account` veya Web Panelinde İçe Aktar'a tıklama) olmadan belirteci asla otomatik olarak kopyalamaz, içe aktarmaz veya kullanmaz.
- **Salt Okunur DSH Kimlik Deposu:** OpenCodeX, `~/.dsh/.credentials.yaml` dosyasına kesinlikle salt okunur olarak yaklaşır. OpenCodeX, DeepSeek Harness'e ait hiçbir dosyayı asla yazmaz, değiştirmez, silmez veya dosya izinlerini değiştirmez.
- **Yalıtılmış Kimlik Bilgisi Kopyası ve Oturumu Kapatma:** İçe aktarma sırasında OpenCodeX, belirteci DeepSeek'in yetkili kimlik uç noktasında (`/auth-api/v0/users/current`) doğrular ve kendi kopyasını OpenCodeX kimlik deposuna kaydeder. OpenCodeX'te oturumu kapatmak veya hesabı kaldırmak yalnızca OpenCodeX'in yerel kopyasını siler; yukarı akış uzak oturum kapatmayı asla tetiklemez ve DeepSeek Harness Desktop oturumunuzu kapatmaz.
- **Arka Planda Belirteç Döndürme Yok ve 401 Durumunda Yeniden İçe Aktarma:** DSH oturum yetkileri otomatik bir arka plan yenileme uç noktasına sahip değildir. Yukarı akış HTTP 401 (`ACCOUNT_TOKEN_INVALID`) döndürürse OpenCodeX hesabı `needsReauth` olarak işaretler ve yönlendirmeyi durdurur. Erişimi geri yüklemek için kullanıcı `ocx login dsh-account` ile açıkça yeniden içe aktarmalıdır.
- **Üçüncü Taraf Sorumluluk Reddi:** OpenCodeX, oturum yetkilerini yeniden kullanan üçüncü taraf istemciler için DeepSeek tarafından herhangi bir resmi onay veya yetkilendirme iddiasında bulunmaz.

## 3. API anahtarı kataloğu

opencodex 129 yerleşik önayar ile birlikte gelir: 105 anahtar tabanlı, 18
OAuth, beş yerel ve bir varsayılan ChatGPT iletme önayarı. Kontrol panelinin
**Sağlayıcı ekle** seçicisi bir anahtar sağlayıcısının kontrol panelini açar,
anahtarı doğrular ve saklar; doğrulama sağlayıcıya özgüdür. Dikkate değer
girdiler:

[**Antigravity CLI (ACP, yerel)**](/guides/api-key-catalog/#antigravity-cli-acp-local) resmi Antigravity CLI'nin
proxy sunucusundaki oturumunu kullanır. Katalogda kurulum adımları ve yerel, etkileşimli kullanım sınırları açıklanır.

**ClinePass**, [Cline'ın şartları](https://cline.bot/tos) altında Cline Bot Inc.
tarafından işletilen [resmi abonelik
kataloğu](https://docs.cline.bot/getting-started/clinepass) ve [Chat Completions
uç noktası](https://docs.cline.bot/api/chat-completions) ile bir Cline API
anahtarı kullanır. `cline-pass/cline-pass/kimi-k3` gibi yönlendirilen bir kimlik
kasıtlıdır: ilk segment opencodex sağlayıcısını seçerken, `cline-pass/kimi-k3`
yukarı akışa gönderilen tam model slug'ıdır. ClinePass kotası, dönen 5 saatlik,
haftalık ve aylık limitler genelinde hesap tarafından paylaşılır. 2026-08-13
tarihli canlı bir araştırma, her statik ClinePass modelinin ağ geçidi girdi
sınırında `low`, `medium`, `high`, `xhigh` ve `max` değerlerini kabul ettiğini
doğrulamıştır. opencodex bu talep edilen katmanları korur; arka uca özgü
normalleştirme ClinePass'ın sorumluluğunda kalır.

**Cline**, 100'den fazla modelde (OpenRouter tarzı `anthropic/claude-sonnet-4-6`
gibi kimlikler) kullandıkça öde faturalandırmasında aynı API anahtarı ve uç
noktasıdır. Cline'ın promosyonel ücretsiz modelleri API üzerinden değil,
yalnızca Cline IDE/CLI içinde mevcuttur; `minimax/minimax-m2.5` belgelenmiş API
ücretsiz deneme modelidir.

| Sağlayıcı | Temel URL |
| --- | --- |
| **OpenAI (API anahtarı)** | `https://api.openai.com/v1` |
| **Anthropic (API anahtarı)** | `https://api.anthropic.com` |
| **OpenRouter** | `https://openrouter.ai/api/v1` |
| **Cline** | `https://api.cline.bot/api/v1` |
| **ClinePass** | `https://api.cline.bot/api/v1` |
| **Ollama Cloud** | `https://ollama.com/v1` |
| Google Gemini · Google Vertex AI | `https://generativelanguage.googleapis.com` · `https://aiplatform.googleapis.com` |
| Azure OpenAI | `https://{resource}.openai.azure.com/openai` |
| Umans AI · Neuralwatt | `https://api.code.umans.ai` · `https://api.neuralwatt.com/v1` |
| Mistral | `https://api.mistral.ai/v1` |
| MiniMax · MiniMax (CN) | `https://api.minimax.io/v1` · `https://api.minimaxi.com/v1` |
| DeepSeek | `https://api.deepseek.com` |
| Cerebras | `https://api.cerebras.ai/v1` |
| Chutes | `https://llm.chutes.ai/v1` |
| DeepInfra | `https://api.deepinfra.com/v1/openai` |
| Hyperbolic | `https://api.hyperbolic.xyz/v1` |
| Nscale Serverless Inference | `https://inference.api.nscale.com/v1` |
| Vultr Serverless Inference | `https://api.vultrinference.com/v1` |
| Baseten Model APIs | `https://inference.baseten.co/v1` |
| Command Code | `https://api.commandcode.ai/provider/v1` |
| SambaNova Cloud | `https://api.sambanova.ai/v1` |
| Nebius Token Factory | `https://api.tokenfactory.nebius.com/v1` |
| Crusoe | `https://api.inference.crusoecloud.com/v1` |
| DigitalOcean Serverless Inference | `https://inference.do-ai.run/v1` |
| Scaleway Generative APIs | `https://api.scaleway.ai/v1` |
| Featherless AI | `https://api.featherless.ai/v1` |
| Novita AI | `https://api.novita.ai/openai/v1` |
| Together | `https://api.together.xyz/v1` |
| Fireworks | `https://api.fireworks.ai/inference/v1` |
| Moonshot (Kimi API) · Kimi (kodlama) | `https://api.moonshot.ai/v1` · `https://api.kimi.com/coding/v1`. `moonshot` API varsayılanı `kimi-k3.1-pro` modelidir; resmî API adresleri için kaydedilmiş `kimi-k2.5` seçimleri bu modele taşınır. |
| Hugging Face | `https://router.huggingface.co/v1` |
| NVIDIA NIM | `https://integrate.api.nvidia.com/v1` |
| Z.AI (GLM Kodlama) | `https://api.z.ai/api/coding/paas/v4` |
| Zhipu AI (BigModel) | `https://open.bigmodel.cn/api/paas/v4` |
| [BigModel Coding Plan — Responses (statik model listesi)](/guides/api-key-catalog/#bigmodel-coding-plan-over-responses) | `https://open.bigmodel.cn/api/v1` |
| Qwen Cloud | Token planı (varsayılan): `https://token-plan.maas.qwencloudapi.com/compatible-mode/v1` · Kullandıkça öde: `https://dashscope.aliyuncs.com/compatible-mode/v1` · veya Özel |
| Tencent Cloud Coding Plan | `https://api.lkeap.cloud.tencent.com/coding/v3` |
| SiliconFlow | `https://api.siliconflow.cn/v1` |
| Volcengine Ark · Coding Plan · Agent Plan | `https://ark.cn-beijing.volces.com/api/v3` · `https://ark.cn-beijing.volces.com/api/coding/v3` · `https://ark.cn-beijing.volces.com/api/plan/v3` |
| Xiaomi MiMo | `https://api.xiaomimimo.com/anthropic` |
| Xiaomi MiMo (OpenAI Chat) | `https://api.xiaomimimo.com/v1` |
| Kilo | `https://api.kilo.ai/api/gateway` |
| OpenGateway | `https://apis.opengateway.ai/v1` |
| GitLab Duo | `https://cloud.gitlab.com/ai/v1/proxy/openai/v1` |
| Cloudflare AI Gateway | `https://gateway.ai.cloudflare.com/v1/{account-id}/{gateway}/anthropic` |
| …ve daha fazlası | opencode zen, Vercel AI Gateway, Venice, NanoGPT, Synthetic, Qianfan, Alibaba, Parallel, ZenMux, LiteLLM |

**OpenGateway**, Sionic AI tarafından işletilen OpenAI uyumlu bir ağ geçididir:
`https://apis.opengateway.ai/v1`. Genel katalogda yaklaşık 80 etkin model bulunur
(2026-10-02 tarihinde doğrulandı). Önayar, genel `GET /v1/models` üzerinden listeyi otomatik
yeniler ve etkin Chat Completions modellerini (ve yalnızca Responses ile sunulup Responses'a yönlendirilen `openai/o3-pro` modelini) tutar. Sionic tarafından sunulan
`deepseek/deepseek-v4.1-flash-ultrafast` ve `z-ai/glm-5.3-flash-ultrafast` ilk sırada listelenir.
[OpenGateway panelinde](https://opengateway.ai/api-keys) bir anahtar oluşturun, ardından
`ocx provider add opengateway` çalıştırın veya panelde **OpenGateway** seçin. Chat istekleri
yapılandırılmış Bearer anahtarını kullanır; genel model listesi anahtarı doğrulamaz.
Responses protokolünde OpenGateway, yeniden oynatılan yerel özel araç çağrılarını reddeder; bu nedenle ön ayar, kod modundaki `exec` gibi Codex özel araçlarını göndermeden önce işlev araçlarına dönüştürür.
Araç sonucu içerik dizileri metin olarak gönderilir; görseller eşleşen araç sonucu grubundan sonra korunur. Ret yanıtları ve opak içerik dahil desteklenmeyen sonuç parçaları, gönderimden önce açık bir istemci girdi hatasıyla reddedilir.
`original` görsel ayrıntısı, ağ geçidinin kabul ettiği `high` değerine eşlenir; görsel baytları değişmez.
Yerel Responses yolu, yalnızca metin içeren boş tamamlamaları başarı olarak sunmadan önce de denetler.
Tükenen çıktı bütçeleri `max_output_tokens` ile `incomplete` üretir; proxy istenen bütçeyi artırmaz. Bütçesi kalan ve güvenle yeniden oynatılabilen boş bir tamamlama, mevcut gönderim sınırı içinde bir kez yeniden denenebilir. Açık `emptyCompletionRetry: false` veya `OCX_EMPTY_COMPLETION_RETRY=0` bu yeniden denemeyi kapatır. Metin, ret yanıtları, araç etkinliği ve bilinmeyen akış olayları yeniden oynatmayı engeller ve özgün akışı korur. Bu koruma diğer sağlayıcıları ve onların yeniden deneme varsayılanlarını değiştirmez.
Yeniden oynatma açık `store: false`, eksiksiz girdi ve yalnızca istemcide çalışan araçlar gerektirir; `web_search` gibi barındırılan bir araç, hiçbir araç olayı gözlenmemiş olsa bile otomatik yeniden oynatmayı engeller.

**OpenCode Zen** (`opencode-zen`), [opencode.ai/auth](https://opencode.ai/auth) üzerinden alınan API anahtarıyla `https://opencode.ai/zen/v1` kullanır. Ücretsiz modeller yaklaşık 15–20 istek/dakika kısa pencere sınırına takılabilir (topluluk ölçümü; OpenCode RPM yayımlamaz). Hız sınırı 429 yanıtında `Retry-After` yoksa opencodex açıklama ve sentetik `Retry-After` ekler; geçerli üst kaynak başlıkları önceliklidir. Aynı anahtarla yeniden deneme [`retryOn429`](/tr/reference/configuration/) ile isteğe bağlıdır.

Standart `opencode-zen` sağlayıcısının API anahtarıyla kimlik doğrulanan resmi `https://opencode.ai/zen/v1` ve `https://opencode.ai/inference/v1` yollarında Gemini, varsayılan `googleMode: ai-studio` modunda Google'ın yerel API'sini otomatik kullanır. Zen model kimlikleri, `-tiered` eki olmayan Flash kimlikleri dahil korunur. Claude, `googleMode` değerinden bağımsız olarak Anthropic Messages kullanır. Kaydedilmiş yapılandırmalar yüklenirken yalnızca bu yerel modellerin uygun eski Chat/Responses geçersiz kılmaları ve uygun, yalnızca Responses'a özgü `image_generation` barındırılan araç tercihleri yok sayılır. Özel sağlayıcılar, anahtar kimlik doğrulaması kullanmayan yollar ve diğer tercihler değişmez.

**`opencode-free` desteği kaldırıldı**: OpenCode’un üst kaynak ücretsiz katman kapısı nedeniyle tüm modeller artık `403 permission_denied` döndürüyor ([#7255](https://github.com/lidge-jun/opencodex/issues/7255)). Mevcut yapılandırma yüklenirken ilgili kayıtlar ve bağımlı model referansları bellekte devre dışı bırakılır, işlem başına bir kez uyarılır ve yükleme sırasında dosya değiştirilmez. Bir sonraki yapılandırma kaydı bu girdileri ve referansları config.json dosyasından kaldırır. Kayıttan önce özgün dosya aynı dizinde `config.json.pre-opencode-free-removal.bak` adıyla otomatik olarak korunur; bu ad kullanılıyorsa benzersiz bir kardeş dosya adı kullanılır. Baytları aynı olan bağımsız bir kopya, yalnızca erişimin sahibine özel olduğu doğrulanabiliyorsa yeniden kullanılır; aksi halde yanına yeni ve korumalı bir kopya yazılır. Mevcut dosyaların üzerine yazılmaz. İlk yüklemeler çakışırsa birden fazla aynı ve korumalı kopya kalabilir ve uyarıda kurtarma kopyasının yolu gösterilir. Geri yüklemek için, örneğin eski sürüme döndükten sonra, bu kopyayı config.json dosyasının üzerine kopyalayın. Kopyalama başarısız olursa uyarı config.json dosyasını hemen kopyalamanızı ister. Varsayılan sağlayıcı buysa standart OpenAI OAuth yolu varsayılan olur. `opencode-go`, anahtarlı `opencode-zen` veya başka bir sağlayıcı kullanın. [OpenCode Zen koşulları](https://opencode.ai/docs/zen/). Pasif okumalar yalnızca bellekte devre dışı bırakır; kopya oluşturmaz veya uyarı vermez.

Geçerli Claude Desktop atamaları ve varsayılanları korunur. Kaynak model izin listesi boşalan kurallar devre dışı bırakılır; enjeksiyon modeli kaldırılırsa yerel alt ajan eşitlemesi de kapatılır. Sonraki yapılandırma kayıtları budanan referansları geri getirmez ve geçerli eşzamanlı düzenlemeleri korur.

Çoğu, taşıyıcı anahtarla `openai-chat` adaptörünü kullanır; **Xiaomi MiMo** (`xiaomi`)
gibi Anthropic uyumlu önayarlar `anthropic` adaptörünü (`x-api-key`) kullanır.
Xiaomi'nin ayrıca bir OpenAI Chat önayarı (`xiaomi-mimo`) ve bir token planı önayarı
(`mimo`) vardır. Üçü de varsayılan olarak MiMo V2.6 kullanır (`mimo-v2.6-pro`;
`xiaomi-mimo` için `mimo-v2.6-flash`). Xiaomi, `mimo-v2.5` ve `mimo-v2.5-pro`
modellerini 2026-10-21 tarihinde yönlendirme olmadan kullanımdan kaldıracak;
bu tarihten önce kaydedilmiş bir V2.5 varsayılanını değiştirin. opencodex bunu
sizin yerinize yeniden yazmaz. Volcengine Agent Plan,
`openai-responses` aracılığıyla yerel Responses uç noktasını kullanır. Yerleşik
DeepSeek önayarı da `deepseek-v4-flash`'ı yerel Responses uç noktası üzerinden
yönlendirir ve yukarı akış SSE akışını etkin tutar. Bu model tüm çıktı öğelerini
bitirir ancak son Responses olayını atlarsa opencodex beş saniyelik model
kapsamlı bir yetkisiz kullanım onarımı uygular; hatalı biçimlendirilmiş veya
kısmi akışlar başarılı olarak bildirilmek yerine tamamlanmamış olarak kapanır.
Birinci taraf `deepseek-flash` modeli yerel olarak `text` ve `image` girdilerini bildirir; bu nedenle
görüntü içeren istekler varsayılan olarak vision sidecar üzerinden geçmeden doğrudan DeepSeek'e gönderilir.
Açık `noVisionModels` veya yalnızca metin bildirimleri önceliğini korur. Birinci taraf `deepseek-chat`,
`deepseek-reasoner` ve `deepseek-v4-flash` varsayılan olarak sidecar üzerinden çalışmaya devam eder; Zen
rotaları değişmedi ve bu güncellemede yoklanmadı.

> **Üç Volcengine faturalandırma rotası:** `volcengine` kullandıkça öde Ark API'sidir, `volcengine-coding-plan` Coding Plan kotasını tüketir ve `volcengine-agent-plan` Agent Plan kotasını tüketir. Aynı ürün için verilen anahtarı ve uç noktayı kullanın; sıradan `/api/v3` uç noktası bir Plan aboneliği mevcut olduğunda bile kullandıkça öde ücretlerine neden olabilir. Önayarlar özenle seçilmiş statik model katalogları kullanır çünkü Ark'ın `/models` yanıtı yerleştirme, görsel, video ve 3D kaynaklarını da içerir, Coding ağ geçidi aynı geniş kataloğu döndürür ve Agent Plan ağ geçidinin `/models` kaynağı yoktur. Kullandıkça öde varsayılan olarak `doubao-seed-2-1-pro-260628`'dir; seçilmiş kataloğu güncel DeepSeek ve GLM metin modellerini de içerir. Coding Plan varsayılan olarak `ark-code-latest`, Agent Plan ise varsayılan olarak `deepseek-v4-flash`'dur.

> **Volcengine Plan kullanım kısıtlaması:** Volcengine, Coding Plan ve Agent Plan kotasını yalnızca desteklenen yapay zeka kodlama araçları içinde geçerli olarak belgeler ve genel API çağrıları için bir plan anahtarı kullanmanın aboneliği askıya alabileceği veya hesabı yasaklayabileceği konusunda uyarır. Codex veya Claude Code'u opencodex üzerinden yönlendirmek belgelenmiş kullanımdır; diğer otomasyonları bir plan anahtarına yönlendirmek değildir. Kullandıkça öde `volcengine` rotası böyle bir kısıtlama taşımaz.

**Chutes keşfi.** `chutes` önayarı Chutes'un sabit paylaşılan OpenAI uyumlu LLM
ağ geçidini kullanır. Genel `/v1/models` kataloğunu okur, yalnızca
`supported_features` alanı `tools` bildiren satırları tutar, eğik çizgi içeren
model kimliklerini ve güvenli canlı meta verileri korur ve keşfi 256 KiB ve 128
ham satırla sınırlar. Bu katalog genel olduğundan sağlanan bir anahtarın geçerli
olduğunu kanıtlayamaz; sohbet istekleri yine de yapılandırılmış Bearer
anahtarını kullanır. Kullanıcı tarafından dağıtılan özel Chute ana
bilgisayarları ve Chutes'un LLM dışı API'leri özel sağlayıcı alanı olarak kalır.
[Chutes kontrol panelinden](https://chutes.ai/auth/start) bir anahtar oluşturun.

**DeepInfra keşfi.** Anahtar tabanlı `deepinfra` OpenAI Chat Completions
sağlayıcısı, bir Bearer API anahtarıyla `openai-chat` adaptörünü kullanır. Kayıt
defterine ait model listesi URL'si yalnızca `chat` olarak etiketlenen satırları
tutar, eğik çizgi içeren yerel model kimliklerini korur ve canlı keşfi 512 KiB
ve 512 ham satırla sınırlar. [DeepInfra kontrol
panelinde](https://deepinfra.com/dash/api_keys) anahtarlar oluşturun.

**Hyperbolic keşfi.** Önayar `/v1/models`'ı yapılandırılmış taşıyıcı anahtarla
okur, eğik çizgi içeren yerel model kimliklerini korur ve canlı keşfi 256 KiB ve
256 ham satırla sınırlar. Yalnızca sunucusuz metin ve vizyon-dil sohbetini
kapsar; Hyperbolic'in ayrı görsel, ses ve GPU uç noktaları kapsam dışıdır.
[Hyperbolic](https://app.hyperbolic.ai) üzerinden anahtarlar oluşturun.

**Nscale ve Vultr keşfi.** Her iki önayar da sağlayıcının kimlik doğrulamalı
`/v1/models` kataloğundan okur, yerel kimlikleri korur ve keşfi 256 KiB ve 256
ham satırla sınırlar. Nscale'in kataloğu sohbet, görsel ve yerleştirme
modellerini bir modalite alanı olmadan karıştırır, bu nedenle önayar yalnızca
Nscale'in resmi araç çağırma API örneği tarafından kullanılan model olan
`meta-llama/Llama-3.1-8B-Instruct` modelini kabul eder. Vultr şu anda araç
çağırmayı yalnızca `kimi-k2-instruct` için belgeler, bu nedenle önayarı yalnızca
bu modeli sunar. Diğer satırlar sağlayıcı eşdeğer ajan-araç kanıtı yayınlayana
kadar gizli kalır. [Nscale Console](https://console.nscale.com) içinde bir
Nscale servis belirteci oluşturun; [Vultr Console](https://my.vultr.com)
içindeki abonelik genel bakışından Vultr'un çıkarım anahtarını kopyalayın.

**Command Code keşfi.** Önayar, sabit Provider API sunucusundan Command Code'un
`/provider/v1/models` listesini okur, sağlayıcının özgün model kimliklerini korur
ve keşfi 256 KiB ile 256 ham satırla sınırlar. `ocx login command-code`, tarayıcıda
oturum açarak OAuth kullanımını destekler; mevcut Command Code CLI kullanıcıları
isterse yerel kimlik bilgilerini `~/.commandcode/auth.json` dosyasından içe aktarabilir.
Model kataloğu hesaba özeldir ve oturum açıldıktan sonra kimlik doğrulamalı keşif
uç noktasından alınır. Provider API önayarı (`commandcode`) etkin yapılandırılmış
anahtarı gönderir: çoğu model kimliği Bearer başlığıyla Chat Completions kullanırken
`claude-*` kimlikleri `x-api-key` ile Anthropic Messages kullanır; çünkü Command Code
bu modelleri yalnızca `/provider/v1/messages` üzerinden sunar. `commandcode` adını
başka bir uç nokta için yeniden kullanan sağlayıcı kendi iletişim biçimini korur.
OAuth önayarı (`command-code`), kimlik doğrulamalı keşif için kayıtlı hesap Bearer
belirtecini kullanır ve `/v1/generate` üzerinden NDJSON biçiminde akışlı çıktı
üretir. Ağ geçidinin metin olarak yinelediği MiMo araç çağrısı işaretlemesi, gerçek
bir çağrıyı yineliyorsa kaldırılır. MiMo modellerinde, yerel bir karşılığı olmayan
tamamlanmış bir bildirilmiş araç çağrısı yalnızca akış sorunsuz bittiğinde geri yüklenir;
kesintiye uğrayan veya filtrelenen turlarda işaretleme metin olarak kalır.
Provider API anahtarlarını [Command Code Studio](https://commandcode.ai/studio/)
üzerinden oluşturun.

**Command Code kotası.** Pano ve `ocx account refresh`, kanonik `https://api.commandcode.ai` ana bilgisayarında `/v1/billing/credits` pencerelerini (5 saat ve haftalık) sorgular. OAuth önayarı (`command-code`) kayıtlı hesap bearer'ını kullanır; Provider-API anahtar önayarı (`commandcode`) etkin yapılandırılmış anahtarı kullanır. Kullanıcının değiştirdiği benzer bir temel URL asla sorgulanmaz. Command Code dönem harcamasını da bildirirse kalan monthly / purchased / free credits USD penceresi olarak gösterilir.

OrcaRouter tarayıcı oturum açma akışında (`ocx login orcarouter-oauth`), anahtar değişimi isteğinin
başarılı yanıt gövdesi en fazla 64 KiB boyutunda geçerli UTF-8 JSON olmalıdır. Bu isteğin mevcut
30 saniyelik süresi, yanıt başlıkları ile gövdenin tamamının alınmasını kapsar; sınırı aşan veya bozuk
gövdeler anahtar kaydedilmeden önce reddedilir. Bu sınırlar yalnızca oturum açma sırasındaki anahtar
değişimine uygulanır, çıkarım isteği yüklerine uygulanmaz. `scope` doğrulaması değişmez: alanın
bulunmamasına izin verilir, açıkça geçersiz bir değer ise reddedilir.

**SambaNova Cloud keşfi.** Önayar, sabit API ana bilgisayarından SambaNova
Cloud'un genel `/v1/models` listesini okur, sağlayıcı yerel kimliklerini korur
ve keşfi 128 KiB ve 128 ham satırla sınırlar. Katalog kimlik doğrulamasız
olduğundan, CLI giriş akışı genel yanıtı kanıt olarak kabul etmek yerine
anahtarı doğrulanamaz olarak bildirir. Sohbet istekleri yine de yapılandırılmış
Bearer anahtarını kullanır ve SambaNova'nın henüz desteklemediği paralel
fonksiyon çağrılarını devre dışı bırakır. Özel SambaStudio dağıtım uç noktaları
kapsam dışıdır. [SambaNova Cloud](https://cloud.sambanova.ai/apis) içinde
anahtarlar oluşturun.

**Nebius Token Factory keşfi.** Önayar, kimlik doğrulamalı ayrıntılı model
kataloğunu ister ve yerleştirme ile görsel oluşturma modellerini hariç tutarak
yalnızca mimarisi metin üreten satırları tutar. Eğik çizgi içeren yerel
kimlikleri artı bildirilen bağlam ve girdi modalitesi meta verilerini korur ve
keşfi 512 KiB ve 512 ham satırla sınırlar. Özel dağıtım ana bilgisayarları
kapsam dışıdır. [Nebius Token Factory](https://tokenfactory.nebius.com) içinde
anahtarlar oluşturun.

**Crusoe keşfi.** Anahtar tabanlı önayar `openai-chat` adaptörünü kullanır ve Bearer anahtarını
yalnızca Crusoe'nun sabit Serverless Inference ana bilgisayarına gönderir. `/v1/models` kimliği
doğrulanmamış istekleri 401 ile reddeder, bu nedenle başarılı bir liste yanıtı anahtar doğrulaması
sayılır. Keşif, `zai-org/GLM-5.3` ve `moonshotai/Kimi-K2.6` gibi eğik çizgili yerel kimlikleri Crusoe'nun
döndürdüğü gibi korur ve 256 KiB ile 256 ham satırla sınırlandırılır. Yalnızca `is_public: true` ve text veya multimodal bir `architecture.modality` bildiren satırlar tutulur; hesaba özel dağıtımlar ile embedding veya medya satırları dışlanır. Akıl yürütme modelleri
düşüncelerini Chat Completions `reasoning` alanında döndürür ve adaptör bu alanı okur.
`reasoning_effort` kademelerini (`low`, `medium`, `high`) yalnızca `openai/gpt-oss-120b` kabul eder;
diğer akıl yürütme modelleri bu alanı açma/kapama anahtarı olarak ele alır, bu yüzden önayar sağlayıcı
genelinde effort kademesi veya paralel araç çağrısı tanıtmaz. Hız sınırları proje ve model başına
uygulanır (aşımda 429, paylaşılan dağıtım ölçeklenirken 503) ve yeni hesaplar 5 $ ücretsiz kredi ile
başlar. [Crusoe Cloud konsolunda](https://console.crusoecloud.com) Intelligence Foundry > Inference
altında bir anahtar oluşturun.

**DigitalOcean keşfi.** Önayar, sabit paylaşılan Sunucusuz Çıkarım ana
bilgisayarına karşı bir model erişim anahtarı kullanır ve kimlik doğrulamalı
`/v1/models` yanıtını DigitalOcean'ın belgelere dayalı Chat Completions izin
listesiyle kesiştirir. Bilinmeyen, yalnızca Responses olan, yerleştirme ve medya
oluşturma kimlikleri kapalı olarak başarısız olur. Keşif 256 KiB ve 256 ham
satırla sınırlandırılmıştır; ajana özgü ve özel ana bilgisayarlar kapsam
dışıdır. [DigitalOcean Kontrol
Paneli](https://cloud.digitalocean.com/model-studio/manage-keys) içinde bir
anahtar oluşturun.

**Scaleway keşfi.** Önayar, kimlik doğrulamalı model listesini Scaleway'in
belgelenmiş Sunucusuz Chat Completions izin listesiyle kesiştirir. Bilinmeyen,
yalnızca Responses olan, yerleştirme, transkripsiyon ve diğer medya modeli
kimlikleri kapalı olarak başarısız olur; keşif 128 KiB ve 128 ham satırla
sınırlandırılmıştır. Varsayılan Projenin paylaşılan uç noktasını kullanır; proje
nitelikli URL'ler ve özel dağıtımlar özel bir sağlayıcı gerektirir. [Scaleway
konsolunda](https://console.scaleway.com/generative-api) bir API anahtarı
oluşturun.

**Featherless keşfi.** Önayar, sabit OpenAI uyumlu ana bilgisayara karşı kimlik
doğrulaması yapar ve yalnızca yukarı akışta sohbete ve geçerli plana göre
filtrelenen ilk 100 popüler modeli ister. Kayıt defteri kuralları daha sonra her
satır bağımsız olarak plan kullanılabilirliği, Hugging Face kapısı olmadığını ve
`features.tool_use: true` olduğunu bildirmedikçe kapalı olarak başarısız olur.
Keşif 128 KiB ve 100 ham satırla sınırlandırılmıştır, bu nedenle hizmetin on
binlerce modelli kataloğu hiçbir zaman tam olarak indirilmez veya önbelleğe
alınmaz. `/v1/models` kimlik doğrulamalı veya kimlik doğrulamasız çağrılabilir
olarak belgelendiğinden, sağlanan bir anahtarın geçerli olduğunu kanıtlayamaz;
sohbet istekleri yine de yapılandırılmış Bearer anahtarını kullanır. Featherless
şartları bireysel planları etkileşimli/prototip kullanımı için ayırır; rastgele
uygulamalar bir Scale planı gerektirir. [Featherless kontrol
panelinde](https://featherless.ai/account/api-keys) bir anahtar oluşturun.

**Novita keşfi.** Anahtar tabanlı önayar `openai-chat` adaptörünü kullanır ve
Bearer anahtarını yalnızca Novita'nın sabit OpenAI uyumlu ana bilgisayarına
gönderir. Genel model listesi, hem `model_type: chat` hem de `chat/completions`
uç noktasını bildiren satırlara filtrelenir ve keşif 512 KiB ve 256 ham satırla
sınırlandırılır. Model kimlikleri, eğik çizgiyle ayrılmış kimlikler de dahil
olmak üzere tam olarak Novita'nın döndürdüğü gibi korunmalı ve yönlendirmeden
önce normalleştirilmemeli veya yeniden yazılmamalıdır. Katalog genel olduğundan,
oturum açma başarılı bir liste yanıtını kanıt olarak kabul etmek yerine anahtarı
doğrulanamaz olarak bildirir. Model yetenekleri farklılık gösterir, bu nedenle
önayar sağlayıcı genelinde paralel araç çağrılarını veya OpenAI
`reasoning_effort`'ı tanıtmaz. [Novita'nın anahtar
yöneticisinde](https://novita.ai/settings/key-management) bir anahtar oluşturun.

> **Baseten kapsamı:** Önayar yalnızca Baseten'in paylaşılan [Model API'lerini](https://docs.baseten.co/inference/model-apis/overview) kapsar. Yerel kullanım için kişisel bir [API anahtarı](https://docs.baseten.co/organization/api-keys) veya paylaşılan/üretim kullanımı için **Call Model APIs** erişimine sahip bir takım anahtarı kullanın. Özel Truss `predict` uç noktaları farklı ana bilgisayarlar ve şemalar kullanır ve bu önayar tarafından yönlendirilmez. Bu önayar için canlı keşif 1 MiB yanıt ve 256 ham model satırıyla sınırlandırılmıştır.

### A6API kredi kotası

`authMode: "key"` ve kurallı `https://api.a6api.com` veya
`https://api.a6api.com/v1` temel URL'sini kullanan özel bir `openai-chat`
sağlayıcısı, kontrol panelinde ve `ocx account refresh <saglayici>` komutundan
bir A6API kredi sayacı alır. Sağlayıcı adı rastgeledir; algılama kurallı HTTPS
uç noktasını kullanır. Sayaç, hesabın kesin kredi sınırını kullanarak A6API
belirteç birimlerini USD'ye dönüştürür ve tüketilen yüzdeyi artı kalan krediyi
görüntüler. Belirteç sona ermesi bir kota sıfırlaması olarak gösterilmez çünkü
sona erme kredinin yenilendiği anlamına gelmez.

```json
{
  "providers": {
    "my-a6": {
      "adapter": "openai-chat",
      "authMode": "key",
      "baseUrl": "https://api.a6api.com/v1",
      "apiKey": "${A6API_API_KEY}"
    }
  }
}
```

Kota probları kurallı A6API ana bilgisayarına yalnızca etkin anahtarı gönderir
ve yönlendirmeleri reddeder. Hatalı biçimlendirilmiş, negatif veya dahili olarak
tutarsız faturalandırma toplamları yanıltıcı bir çubuk yerine hiçbir rapor
üretmez.

> **Tencent Cloud Coding Plan kullanım kısıtlaması:** Tencent bu aboneliği yalnızca etkileşimli kodlama araçları için belgeler. Genel API otomasyonu, özel uygulama arka uçları ve etkileşimsiz toplu kullanım yasaktır ve plan anahtarının askıya alınmasına neden olabilir.

> **GLM faturalandırma rotaları:** `zai`, Z.AI uluslararası kodlama planı aboneliğidir; `zhipu-bigmodel`, Zhipu'nun yerel BigModel kullandıkça öde uç noktasıdır. Farklı ana bilgisayarlar, farklı anahtarlar, farklı faturalandırma — biri için verilen bir anahtar diğerine karşı kimlik doğrulaması yapmaz.

### Birden fazla API anahtarı

Anahtar tabanlı sağlayıcılar birden fazla anahtar da tutabilir. Sağlayıcılar
sayfası aracılığıyla bir anahtar eklemek onu `provider.apiKeyPool` altında
saklar, aktif hale getirir ve `provider.apiKey`'e yansıtır; böylece yönlendirme
ve adaptörler daha önceki gibi aynı alanı okumaya devam eder. Aynı açılır menü
anahtarları değiştirebilir veya kaldırabilir; yönetim API'si
`/api/providers/keys`'dir ve yalnızca maskelenmiş anahtarları döndürür.

### Terminalden hesap değiştirme

Kontrol panelini açmadan aynı Codex, OAuth ve API anahtarı havuzlarını incelemek
veya değiştirmek için `ocx account list`, `ocx account current` ve `ocx account
use` komutlarını kullanın. Komutlar, JSON çıktısı ve yeni oturum davranışı için
[CLI referansına](/tr/reference/cli/providers-accounts/#ocx-account-alt-komut) bakın.

### GPT-5.6 önizleme yolları

GPT-5.6 Sol/Terra/Luna, canlı kataloglar geride kalsa bile `ocx sync`'in
modelleri görünür tutabilmesi için sağlayıcı geri dönüş listelerine
tohumlanmıştır:

| Codex rotası | Tohumlanan model kimlikleri | Codex tarafından görülebilen bağlam |
| --- | --- | --- |
| Codex girişi (Pool veya Direct) | `gpt-5.6-*` | 272.000 / 872.000 |
| OpenAI (API anahtarı) | `openai-apikey/gpt-5.6-*` artı `*-pro` | 922.000 (922.000 maksimum girdi) |
| OpenRouter | `openrouter/openai/gpt-5.6-sol`, `openrouter/openai/gpt-5.6-terra`, `openrouter/openai/gpt-5.6-luna` | 922.000 |
| Codex | `gpt-6.1-terra` | 500,000 / 872,000 |
| OpenAI API | `openai-apikey/gpt-6.1-terra` | 1,050,000 (128,000 max output) |
| OpenRouter | `openrouter/openai/gpt-6.1-terra` | 1,050,000 |
| Cursor | `cursor/gpt-5.6-sol`, `cursor/gpt-5.6-terra`, `cursor/gpt-5.6-luna` | 1.000.000 |

Yerel GPT-5.6 girdileri sabitlenmiş yukarı akış akıl yürütme merdivenlerini
korur (örneğin Luna `max`'a sahiptir ancak `ultra`'ya sahip değildir).
Yönlendirilen girdiler sağlayıcı meta verilerini ve akıl yürütme eşlemelerini
kullanır. Dört yolun tümü yukarı akış geçişli kalır; Cursor'ın canlı keşfi
ayrıca statik tohumunu oturum açmış hesabın kullanabileceği modellere göre
filtreler.

:::note[Ağ geçitleri ve abonelik proxy'leri]
Bir sağlayıcı, bir "ajan" ürünü olup olmadığına göre **değil**, opencodex'in
eşleşen bir hat adaptörüne sahip olmasına göre dahil edilir. Geçerli adaptör
kimlikleri `openai-chat`, `openai-responses`, `anthropic`, `google` (AI Studio,
Vertex ve Antigravity/Cloud Code Assist modları), `azure` / `azure-openai`,
`kiro` ve `cursor`'dır. Yerel Amazon Bedrock gibi bu uygulamalardan birine sahip
olmayan tescilli bir API doğrudan desteklenmez. **GitHub Copilot**,
yapıştırılmış bir API anahtarı değil, bir GitHub cihaz akışı girişini kısa
ömürlü bir Copilot API belirteci ile değiştiren bir OAuth sağlayıcısıdır (`ocx
login github-copilot`). **GitLab Duo**, OpenAI uyumlu uç noktasında bir
anahtar/abonelik belirteci ağ geçidi olarak kalır. **Cloudflare AI Gateway**,
URL'ye doldurulan hesap + ağ geçidi kimliklerinize ihtiyaç duyar.

Copilot karma hatlı bir katalog sunar: modeller (`gpt-5.3-codex`, `gpt-5.4`,
`gpt-5.4-mini`, `gpt-5.5`, `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `grok-4.5`, `grok-4.6`, `mai-code-1.1-flash`, `mai-code-1-flash-picker`) ajan
trafiği için `/chat/completions`'ı reddeder, bu nedenle opencodex yerleşik
varsayılan olarak bu modelleri Responses API üzerinden yönlendirirken diğer tüm
Copilot modelleri sohbet tamamlamalarında kalır. `gpt-6-sol`, `gpt-6-luna`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.3-astra` da önleyici yerleşik varsayılan olarak Responses kullanır; bunlar için ret gözlemlenmedi ve GPT-6.2/6.3 modellerinin Copilot'ta listelenmesi doğrulanmadı. Öncelik sırası: sabit hat
sabitlemesi → açık [`modelAdapters`](/tr/reference/configuration/providers/)
girdiniz → kayıt defteri varsayılanı → sağlayıcı genelinde adaptör. Yerleşik
varsayılanı olmayan bir modeli (örneğin `gpt-5.4-nano`) Responses'a dahil etmek
için `"modelAdapters": { "gpt-5.4-nano": "openai-responses" }` ayarlayın.

Cursor deneysel bir adaptör olarak ayrı izlenir. `adapter: "cursor"`, `ocx
init`'te ve kontrol paneli Sağlayıcı Ekle seçicisinde Cursor'ın statik geri
dönüş model kataloğu meta verileriyle deneysel bir yerel yapılandırma girdisi
olarak görünür. Bir Cursor erişim belirteci yapılandırıldığında opencodex
Cursor'ın canlı HTTP/2 aktarımını kullanır. Paketlenmiş geri dönüş tohumu
`gpt-5.6-sol` / `terra` / `luna` (1M bağlam), Grok 4.5, 4.6 ve 4.7 için normal/Fast satırları
(500K) ve `kimi-k3` (262K) içerir; canlı keşif hesap için hangilerinin görünür
kalacağına karar verir. Grok 4.6 ve 4.7, normal ve Fast biçimlerinde `low` /
`medium` / `high` / `xhigh` sunarken 4.5 `high` ile sınırlıdır. Grok 4.5 ve 4.6'nın Fast istekleri,
eşleşen temel modeli ayrı `effort` ve `fast=true` `requested_model` parametreleriyle gönderir; bunların
düzleştirilmiş `cursor-grok-{version}-{effort}-fast` kimlikleri yalnızca keşif ve model seçimi içindir.
Grok 4.7, `cursor-` öneki olmadan listelenir ve `grok-4.7-{effort}-fast` kimliğini doğrudan gönderir.
Cursor, Kimi K3'ü yalnızca çaba sonekli hat kimlikleri
olarak sunar, bu nedenle `cursor/kimi-k3` bir `low` / `high` / `max` merdiveni
gösterir ve modelin belgelenmiş API varsayılanıyla eşleşecek şekilde varsayılan
olarak `max` olur. Cursor sunucu güdümlü yerel
okuma/yazma/silme/ls/grep/shell/fetch yürütmesi varsayılan olarak devre dışıdır
çünkü Codex'in onay ve sanal alan yolunu atlar; yalnızca güvenilen yerel
denemeler için (veya kontrol panelinde **Sağlayıcılar → Cursor → JSON Düzenle**
aracılığıyla) `~/.opencodex/config.json` içindeki `providers.cursor` nesnesinde
`unsafeAllowNativeLocalExec: true` ayarlayın. Tam bir örnek için [Yapılandırma
referansı](/tr/reference/configuration/providers/#cursor-sağlayıcısı-adapter-cursor)
bölümüne bakın. MCP, ekran kaydı ve bilgisayar kullanımı yürütücü kancaları
olarak mevcuttur; yapılandırılmış bir yerel yürütücü olmadan opencodex isteği
politika engellemek yerine tipli yürütücü yok sonuçları döndürür. Cursor OAuth
ve canlı model keşfi bu deneysel adaptör için etkinleştirilmiştir; Cursor
anahtar girişi listelerinde hala gösterilmez.
:::

### Ollama Cloud

Ollama Cloud, [ollama.com/settings/keys](https://ollama.com/settings/keys)
adresinden alınan bir anahtarla `https://ollama.com/v1` adresinde yapılandırılan,
barındırılan (yerel olmayan) bir Ollama'dır. opencodex ona OpenAI uyumlu yüzey
yerine Ollama'nın kendi REST API'si (`POST /api/chat`) üzerinden erişir ve model
listesini sağlayıcıdan keşfeder; böylece yeni Ollama Cloud modelleri yapılandırma
değişikliği olmadan görünür. opencodex, bulut serisini vizyon
yeteneğine göre sınıflandırır, böylece [vizyon sidecar'ı](/tr/guides/sidecars/)
yalnızca salt metin modeller için devreye girer. Salt metin modeller (örneğin
`glm-5.2`, `deepseek-v4-flash`, `gpt-oss`, `qwen3-coder`, `minimax-m2.x`,
`nemotron-3-*`) `noVisionModels` içinde listelenir; vizyon yerel modeller
(örneğin `kimi-k2.6`, `minimax-m3`, `gemma4`, `qwen3.5`,
`gemini-3-flash-preview`) listelenmez. Eşleştirme Ollama'nın `:size`
etiketlerine toleranslıdır, bu nedenle `gpt-oss`, `gpt-oss:120b` ve
`gpt-oss:20b`'yi kapsar.

Ollama şu anda yapılandırılmış çıktıyı Ollama Cloud'da desteklemediğini belgeliyor. Kanonik
`ollama-cloud` için opencodex, yapılandırılmış çıktı isteklerini (`text.format`) serbest metni
sessizce döndürmek yerine net bir hatayla reddeder; yerel ve özel `ollama-native` uç noktaları
Ollama'nın yerel `format` davranışını korur.

## 4. Yerel sağlayıcılar

opencodex'i yerel bir OpenAI uyumlu sunucuya yönlendirin — genellikle boş bir
anahtarla:

| Sağlayıcı | Temel URL |
| --- | --- |
| Ollama (yerel) | `http://localhost:11434/v1` |
| vLLM | `http://localhost:8000/v1` |
| LM Studio | `http://localhost:1234/v1` |
| oMLX | `http://localhost:8000/v1` (Responses API, önayar mesaj fazı çıkarımını açar) |
| Rapid-MLX | `http://localhost:8000/v1` |

Yerleşik `vllm` sağlayıcısı, `adapter: "openai-responses"` kaydedilse bile varsayılan olarak Chat Completions kullanır.
Pano bu birleşimi kaydetmeden önce onay ister ve sağlayıcı ayarlarında nedenini açıklar.
Tek model için `providers.vllm` alanına `"modelAdapters": { "org/model": "openai-responses" }` ekleyin.
`org/model` yerine üst sunucunun model listesindeki (genellikle `/v1/models`) kimliği aynen yazın.
Responses’ı varsayılan yapmak için `vllm-res` gibi farklı bir kimlikle özel sağlayıcı oluşturup `openai-responses` seçin.
Özel kimlik, yerel sağlayıcının ağ izinlerini devralmaz. Bu sağlayıcıda `"allowPrivateNetwork": true` ayarını
yalnızca güvendiğiniz yerel veya özel ağdaki bir sunucuya bağlanıyorsanız kullanın.

## Herhangi bir OpenAI uyumlu uç nokta

Bir sağlayıcı Chat Completions konuşuyorsa `openai-chat` adaptörü bunu işler —
kontrol panelinde **Özel (Custom)**'ı veya `ocx init`'te `custom`'ı seçin ve
temel URL'yi girin. Her sağlayıcı alanı için (`headers`, `noReasoningModels`,
`noVisionModels`, `models`, …) [Yapılandırma
referansı](/tr/reference/configuration/) bölümüne bakın.

## Sağlayıcılar genel bakışında hız sınırları

Sağlayıcılar genel bakışının **Hız sınırları (Rate limits)** bölümü, mevcut
olduğunda her sağlayıcının kendi kullanım/faturalandırma uç noktasından
yenilenen canlı kullanım çubuklarını gösterir. Çubuklar bir pencerenin (5
saatlik, haftalık, aylık veya sağlayıcıya özgü) ne kadarının tüketildiğini
gösterir.

Canlı araştırmaya sahip sağlayıcılar: OpenAI/Codex, Anthropic, xAI, Cursor,
Kimi, Google Antigravity, OpenRouter, DeepSeek, ClinePass, Z.AI, MiniMax,
Moonshot, Venice, Synthetic, DeepInfra, Neuralwatt ve a6api ya da Abliteration
destekli herhangi bir özel sağlayıcı.
