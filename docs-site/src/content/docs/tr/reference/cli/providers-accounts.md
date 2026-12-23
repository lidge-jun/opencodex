---
title: CLI Sağlayıcılar, Hesaplar ve Modeller
description: Sağlayıcı yapılandırması, kimlik bilgileri, kota ve model kataloğu komutları.
---

Bu komutlar yukarı akış sağlayıcılarını yapılandırır, hesapların kimliğini
doğrular, kimlik bilgisi havuzlarını yönetir ve Codex'e sunulan model kataloğunu
kontrol eder.

## Sağlayıcılar

### `ocx provider <alt-komut>`

Etkileşimsiz sağlayıcı yönetimi. Kayıt defteri girdileri ada göre beslenir; özel
bir ad hem `--adapter` hem de `--base-url` gerektirir.

| Alt komut | Desteklenen bayraklar | Eylem |
| --- | --- | --- |
| `list` | `--json`, `--jsonl` | Yapılandırılmış sağlayıcıları ve kalan kayıt defteri girdilerini listeleyin. `--jsonl`, yapılandırılmış her sağlayıcı için satır başına bir JSON nesnesi üretir. |
| `add <ad>` | `--adapter <adapter>`, `--base-url <url>`, `--api-key <key>`, `--default-model <model>`, `--set-default`, `--force`, `--json`, `--sync` | Yerel olarak kaydeder. `--force` üzerine yazmaya izin verir; `--sync` hem JSON hem metin çıktısında eşitlemeyi dener. |
| `edit <ad>` | sağlayıcı alan bayrakları, `--headers <json>`, `--json` | Anahtar havuzlarını değiştirmeden doğrulanmış canlı sağlayıcı alanlarını düzenleyin. `--headers` özel istek başlıklarını birleştirir; temizlemek için `{}` veya `-` iletin. |
| `test <ad>` | `--json` | Gerçek yukarı akış model uç noktasını araştırın. |
| `show <ad>` | `--json` | Maskelenmiş API anahtarlarıyla yapılandırmayı gösterin. |
| `remove <ad>` | `--json` | Varsayılan olmayan bir sağlayıcıyı kaldırın; son sağlayıcı kaldırılamaz. |
| `set-default <ad>` | `--json` | Mevcut bir sağlayıcıyı varsayılan olarak seçin. |
| `selected <ad>` | `--set <ids>`, `--clear`, `--json` | Sağlayıcı model izin listesini okuyun veya güncelleyin. |
| `quota` | `--refresh`, `--json` | Sağlayıcı kota raporlarını okuyun. |
| `presets` | `--json` | Kontrol paneli sağlayıcı önayarlarını listeleyin. |
| `account-mode` | `pool`, `direct`, `--json` | Havuzlanmış veya doğrudan Codex hesap yönlendirmesini seçin. |
| `import-cc-switch` | `--source <FILE>`, `--provider <id>`, `--apply`, `--restore`, `--allow-private-network`, `--json` | CC-Switch SQLite (`cc-switch.db`) veya JSON dosyasından anahtarsız sağlayıcı girdilerini önizleyin, seçerek uygulayın veya geri yükleyin. |

Varsayılan `add`, `remove` ve `set-default` yerel yapılandırmayı değiştirir. Çalışan proxy için `--live`, canlı silme için ayrıca `--yes` kullanın. `--sync --json` da kayıttan sonra eşitlemeyi dener; başarısızlıkta kayıt korunur, sıfır olmayan çıkış kodu ve `needsSync: true` döner. `--live` ile `--sync` birlikte kullanılamaz. Pacing ve snapshot/apply için [İngilizce kılavuza](/reference/cli/providers-accounts/#snapshot-edit-and-apply-with-a-baseline) bakın.

```bash
ocx provider list --json
ocx provider list --jsonl
ocx provider test ark
ocx provider add anthropic --api-key sk-ant-... --set-default --sync
ocx provider add local-dev --adapter openai-chat --base-url http://localhost:11434/v1
ocx provider show anthropic --json
ocx models --provider anthropic --json
ocx models live --provider ark --json
```

`--jsonl` yalnızca yapılandırılmış sağlayıcıları, her satırda bir JSON nesnesi olacak şekilde yazar. Her nesne, `--json` çıktısındaki `configured` dizisinin bir öğesiyle aynı alanları içerir; `registryCount` özeti eklenmez. Betikler nesneleri satır satır işleyebilir. `--json` ve `--jsonl` birlikte kullanılamaz.

:::caution[Özel başlıklar bir kimlik bilgisi kanalı değildir]
`--headers`, gizli olmayan istek meta verileri içindir — yönlendirme ipuçları,
kiracı veya proje seçicileri, izleme kimlikleri. Kimlik doğrulama materyali
koyacak bir yer **değildir** ve doğrulayıcı standart kimlik bilgisi başlık
adlarını (`Authorization`, `X-Api-Key`, `Cookie` ve geri kalanı) `apiKey` /
`authMode` işaretçisi ile reddeder.

Doğrulayıcı `X-My-Token` gibi rastgele bir adı tanıyamaz, bu nedenle sınır sizin
saygı duymanız gereken bir sınırdır. Önemli olmasının iki nedeni:

- JSON bir komut satırı argümanıdır, bu nedenle içindeki bir sır kabuk geçmişine
  ve makinedeki diğer herhangi bir sürecin CLI herhangi bir şeyi maskelemeden
  önce okuyabileceği süreç listesine düşer.
- Başlık değerleri, kendi depolama ve maskeleme yoluna sahip olan API
  anahtarlarının aksine `config.json` dosyasında açık metin olarak kalıcı hale
  getirilir.

Gizli olan her şey için `--api-key` veya bir OAuth girişi kullanın.
:::

### Anahtarsız CC-Switch sağlayıcı içe aktarma

```bash
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db
ocx stop
ocx provider import-cc-switch --source ~/.cc-switch/cc-switch.db --provider my-provider --apply
# Proxy'yi başka bir terminalde başlatın (veya ocx ensure çalıştırın), ardından anahtar ekleyin:
ocx start
printf '%s\n' "$API_KEY" | ocx account add-key my-provider

# Ayrı geri alma yolu (önce proxy'yi durdurun; yalnızca düzenlenmemiş anahtarsız girdileri kaldırır):
ocx stop
ocx provider import-cc-switch --restore
```

`ocx provider import-cc-switch`, düz bir CC-Switch SQLite veritabanından veya eski JSON dosyasından **yalnızca** açıkça izin verilen gizli olmayan meta veri alanlarındaki değerleri (sağlayıcı kimlikleri, uygulama türleri, temel URL'ler, bağdaştırıcılar ve varsayılan modeller) yansıtır. Girdiyi taramak için kaynak ve gömülü yapılandırma baytları geçici olarak okunur; gizli alanlar, serbest metin görünen adları ve TOML yorumları bayt düzeyinde atlanır, hiçbir zaman dizelere çözülmez, yazılmaz veyagünlüklenmez ve geçici bayt arabellekleri `finally` içinde sıfırlanır. Dar temel URL yolu kuralları (boş yola veya `/v1`, `/api/v1`, `/compatible-mode/v1` gibi 1–4 küçük harfli `[a-z0-9._-]` API yolu segmentine sahip `http(s)://host[:port]`) ve tanımlayıcı/model sözdizimi denetimleri derinlemesine savunma sağlar ve uygun olmayan değerleri yansıtmadan reddeder. Kaynak dosyalar `O_NOFOLLOW | O_NONBLOCK` tanımlayıcı doğrulamasıyla bir kez açılır ve SQLite için geçici dosya olmadan bellekte salt okunur olarak açılır; birden fazla sabit bağlantıya (`nlink > 1`) sahip SQLite dosyaları yan dosya denetimlerinin takma ad yoluyla aşılmasını önlemek için reddedilir ve kardeş `-wal` veya `-journal` dosyası boş değilse içe aktarma reddedilerek CC-Switch'i kapatıp (veya veritabanını checkpoint edip) yeniden denemenizi ister. Yalnızca güvendiğiniz yerel bir CC-Switch kaynağından içe aktarın ve kimlik bilgisi eklemeden önce yazdırılan her kimliği, modeli ve `baseUrl` değerini doğrulayın:

- **Önizleme (varsayılan):** `--source <FILE>` gerektirir, hiçbir şey yazmaz ve bulunan, uygun, çakışan ve geçersiz girdileri raporlar.
- **Uygulama (`--apply`):** `--source <FILE>` ve durdurulmuş bir proxy (`ocx stop`) gerektirir; Remote Link Child üzerinde reddedilir. Yalnızca seçili girdileri aktarmak için `--provider <id>` bayrağını tekrarlayın veya geri döngü/özel ağ temel URL'lerine izin vermek için `--allow-private-network` geçirin. Önceden önizleme yapılmasa bile `--apply`, anahtarsız sağlayıcı girdilerini ve `$OPENCODEX_HOME/cc-switch-provider-import-journal.json` geri alma günlüğünü yazmadan önce içe aktarılan her sağlayıcı kimliğini, varsayılan modeli ve hedef URL'yi yazdırır (metin modunda `stdout`, `--json` modunda `stderr`); etkin bir günlük varken ikinci bir `--apply` reddedilir. Yazdırılan girdileri doğrulayın, proxy'yi başlatın (başka bir terminalde `ocx start` veya `ocx ensure`) ve `printf '%s\n' "$API_KEY" | ocx account add-key <provider>` (standart girdi borusu) ya da `ocx login <provider>` ile kimlik bilgilerini ekleyin.
- **Geri yükleme (`--restore`):** kimlik bilgisi eklemenin devamı olmayan ayrı bir geri alma yoludur; durdurulmuş bir proxy (`ocx stop`) gerektirir, Remote Link Child üzerinde reddedilir ve `--source`, `--provider` veya `--allow-private-network` almaz. `auth.json` dosyasını bayt düzeyinde salt okunur denetler (okunamaz veya bozuksa güvenli biçimde korur) ve etkin günlükten yalnızca içe aktarılan anahtarsız durumuyla hâlâ eşleşen, `defaultProvider` olarak seçilmemiş ve yönlendirme, kombolar (combos), yedekleme politikası (fallback policy), OAuth hesapları veya API anahtarları tarafından başvurulmayan sağlayıcıları kaldırır.

## Kimlik Doğrulama

### `ocx login <saglayici>`

Sağlayıcının kayıtlı giriş akışını başlatın. OAuth sağlayıcıları bir tarayıcı
açar ve otomatik olarak yenilenen kimlik bilgilerini `~/.opencodex/` altında
saklar; API anahtarı girişi sağlayıcıları anahtar kontrol panellerini açar,
anahtarı sorar, mümkün olduğunda doğrular ve ortaya çıkan sağlayıcı
yapılandırmasını kaydeder. Komut ad eksik veya bilinmediğinde geçerli olarak
kabul edilen OAuth ve API anahtarı sağlayıcı kimliklerini yazdırır.

`ocx status` / `ocx doctor` yeniden kimlik doğrulama gerektiğini veya bir
terminal yenileme hatasını bildirdikten sonra **yeniden kimlik doğrulaması
yapmak** için aynı komutu kullanın (veya kontrol panelinde Yeniden Kimlik
Doğrula'yı kullanın). Codex havuz hesapları yukarıdaki OAuth veya API anahtarı
sağlayıcılarından biri değildir, ancak `ocx login codex` onlara ulaşır: komut
hesap havuzu girişine yönlendirilir, bu yüzden `ocx login codex --reauth` ile
`ocx account reauth codex` aynı şeydir. Kontrol panelindeki Codex hesap havuzu
(Yeniden Kimlik Doğrula) da aynısını yapar. Bu yol proxy içinde çalışır, bu
nedenle çalışan bir proxy gerektirir.

```bash
ocx login xai
ocx login anthropic
```

Zaten çalışan bir proxy yeni kimlik bilgisini yeniden başlatmadan alır: CLI
diskten o tek sağlayıcıyı yeniden yüklemesini ister ve istek kendi kimlik
bilgisini taşımaz. Çalışan proxy bu isteği kabul edemezse — çoğunlukla
onaylanmış yeniden yüklemeden önceki bir derlemeden başladığı için — giriş yine
de başarılı olur ve kimlik bilgisi yine de diske yazılır, ancak canlı süreç
önceki kimlik bilgisini sunmaya devam eder. CLI bunu belirtir ve yeniden
başlatmanızı ister:

```
⚠️  A proxy is running but could not reload this provider (unattested-target).
   The credential is saved to disk; the running proxy keeps using the previous one.
   Restart it to pick this up: ocx restart
```

### `ocx logout <saglayici>`

Bir sağlayıcı için saklanan OAuth kimlik bilgisini kaldırın.

## Hesaplar ve anahtar havuzları

### `ocx account <alt-komut>`

Çalışan proxy aracılığıyla sağlayıcı hesaplarını ve API anahtarı havuzlarını
listeleyin ve değiştirin. Sağlanan yardım arayüzü şöyledir:

```text
Usage: ocx account <list|history|current|use|clear|refresh|auto-switch|alias|priority|pause|resume|reset-affinity|pause-exhausted|strategy|sticky|remove|clear-cooldown|add-key|import|import-orca|login|reauth|code|cancel|reset-credits|grok-reset-coupons|main> ...

list [provider]     Codex account pool, OAuth accounts and API keys (identifiers shown masked as the API returns them).
history openai <pool-account-id> [--limit <1-200>]  Recent routing decisions for one Codex pool account.
current <provider>  Show the active account or key.
use <provider> <id|alias|main|auto> Switch the active credential; 'main' selects the Codex App login, 'auto' clears the selection unless an account carries that id.
clear <provider>  Clear the manual Codex account selection unconditionally.
refresh <provider>  Force-refresh Codex or provider quota reports.
auto-switch <provider> <on|off|status|threshold N>  Control the pool auto-switch threshold.
alias <provider> <id|alias> <display-name|->  Set or clear an account's display name; '-' clears it.
pause <provider> <id|alias|main>  Hold an account out of automatic selection.
resume <provider> <id|alias|main>  Return a paused account to automatic selection.
pause-exhausted <provider>  Pause every account whose quota is spent.
clear-cooldown <openai|anthropic> <id|alias|main>  Drop a cooldown the proxy set after an upstream failure.
reset-affinity <anthropic|anthropic2> [--json]  Confirm all session bindings are cleared, even with no accounts; selection and pause state stay unchanged. Run on the Home; a Remote Link Child names the Home and sends no request.
strategy <provider> [<quota|round-robin|fill-first|least-loaded|reset-first|preserve-long-quota>]  Havuz stratejisi; least-loaded yalnızca Kiro, preserve-long-quota yalnızca Codex içindir.
sticky <provider> [<1-100>]  Requests a bound thread keeps on one account; omit the value to read it.
priority <provider> <id|alias|main> [first|earlier|normal|later|last|-100..100|reset]  Selection order; omit the value to read it.
remove <provider> <id|alias|main> --yes  Remove a stored account or key after an existence check.
add-key <provider> [--label <label>]  Add a key read only from piped stdin.
login/reauth/code/cancel  Run browser or manual-code auth from a headless shell.
reset-credits <id|main> [--confirm-account] [--json]  Codex sıfırlama kredilerini inceleyin.
grok-reset-coupons [<id>] [--json]  Grok sıfırlama kuponlarını inceleyin.
import <provider> --format <format> (--file <path>|--stdin)  Import credentials from a named external format.
import-orca --source <dir> --registry <file> [--apply]  Preview or apply imports from Orca-managed Codex homes.
main <doctor|list|register|add|reauth|switch|recover>  Manage the Codex App login the pool calls 'main'.
Switching the active account takes effect immediately; running threads move on their next request, and in-flight requests keep the account they captured.
A selection-order change applies from the next unbound request and never moves a bound thread.
```

`import-orca` dışındaki alt komutlar proxy'nin çalışmasını gerektirir ve kaydedilen çalışma zamanı portunu otomatik çözer; `import-orca` önizlemesi tamamen yereldir ve `import-orca --apply` proxy'nin durdurulmuş olmasını gerektirir. Başarılı işlemler 0 ile çıkar. Geçersiz kullanım,
bilinmeyen bir sağlayıcı veya hesap/anahtar kimliği, erişilemeyen bir proxy veya
bir API hatası normalde 1 ile çıkar. `reset-affinity` için HTTP 404 çıkış kodu 4, HTTP 409 çıkış kodu 5 döndürür; diğer API hataları ve doğrulanmamış sonuçlar 1 döndürür. Kimlik bilgisi alanları tam olarak yönetim API'sinin
döndürdüğü gibi (maskelemesi dahil) görüntülenir; ham API anahtarları ve OAuth
belirteçleri asla döndürülmez. Görüntüleme kolaylıkları kontrol paneli gibi
istemci tarafında sentezlenir: `main`, `openai` hesap havuzundaki Codex App
girişi için CLI takma adıdır, e-postası olmayan OAuth hesapları `Account N`
olarak görünür ve plan/etiket sütunu plan, maskelenmiş e-posta, etiket ve
maskelenmiş anahtar arasında geri döner.

`--json` hesap satırları bu ortak şekli kullanır (isteğe bağlı alanlar
kullanılamadığında atlanır):

```json
{
  "provider": "openai",
  "type": "codex | oauth | api-key",
  "id": "__main__",
  "label": "plus",
  "email": "m***@example.com",
  "plan": "plus",
  "masked": "sk-ab****wxyz",
  "priority": 0,
  "active": true,
  "needsReauth": false,
  "quota": null
}
```

### `ocx account list [provider] [--json] [--all]`

Kayıtlı ChatGPT havuz hesapları, yerel Codex ana dizini olmayan makinelerde de listelenebilir;
buna pano ve hesap yenileme işlemleri dahildir. Listeleme, Codex ana dizini oluşturmaz ve yerel ana
hesabın oturumunu kapatmaz. Codex istemci entegrasyonunu devre dışı bırakmak, mevcut bir yerel oturumun
kota gözlemini devre dışı bırakmaz. Açıkça belirtilmiş geçersiz `CODEX_HOME` yolları yine yapılandırma
hatası döndürür. Güvenli olmayan `OPENCODEX_HOME` depolaması, yerel Codex ana dizini eksik olsa bile
hata döndürür. Varsayılan Codex ana dizini yolu çözümlenirken dosyalar, hedefi bulunmayan sembolik
bağlantılar ve geçiş yapılamayan üst dizinler de hataya neden olur.

Bir sağlayıcı olmadan Codex havuzunu, OAuth hesaplarını ve yapılandırılmış API
anahtarı havuzlarını listeler. `--all` bulunmadıkça boş sağlayıcılar atlanır.
Bir sağlayıcı ile yalnızca bu kimlik bilgisi ailesini listeler. İnsan çıktısı
`PROVIDER TYPE ID PLAN/LABEL PRIORITY STATUS` kullanır; manuel olarak seçilen
bir Codex satırı `selected` olarak işaretlenir. `PRIORITY`, imzalı Codex seçim
sırasıdır (ayarlanmadığında `0`) ve OAuth hesapları ve API anahtarları gibi
sıralamanın geçerli olmadığı satırlar için `-` gösterir. İki veya daha fazla kayıtlı Kiro hesabı
saklandığında, varsayılan olarak 429 yanıtı otomatik olarak başka bir hesaba geçer ve bilinen kalan
kotası en yüksek hesabı tercih eder; rotasyon hesapların varlığıyla etkinleşir ve kapatılamaz — `oauthAccountFailover.enabled: false` gönderim öncesi hesap tercihini reddeder, 429 kurtarmasını değil; `ocx account login kiro` hesapları havuza teker teker ekler. Boş bir sonuç yine de başarıdır.

Kiro için hız sınırı, doğrulanmış aylık kota ve doğrulanmış askıya alma retleri çıktıdan önce uygun başka bir hesaba geçebilir. Aylık kota yalnızca o hesabı sıfırlamaya veya kanıtın süresinin dolmasına kadar dışlar; aynı hesaptaki tamamlanmış yanıt eski kararı temizler. Proaktif tercih için sağlayıcı ayarı genel ayardan önceliklidir; reaktif hesap değişimi açık kalır.
Kiro, `pool.kernel` ve proaktif tercih açıkken `least-loaded` stratejisini seçebilir. `maxConcurrentPerAccount` (1–100), süreç başına hesap kuyruğu sınırıdır: seçili hesap doluysa en çok 250 ms bekler, ardından `Retry-After: 1` ile 503 `account_capacity` döner. Sınır, isteği başka bir hesaba taşımaz.

`ocx account list kiro`, otomatik seçimden dışlanan hesaplar için `not-auto-selected(<neden>)` gösterir. JSON, `autoSelectable` ve false olduğunda kapalı kümeden bir `skipReason` (`paused`, `needs_reauth`, `suspended`, `cooldown` veya `quota_exhausted`) içerir. Tek etkin hesap yine istek gönderebilir. `providerCredits`, `meteringEvent` ile ölçülür: fiziksel yanıttaki son değer tutulur, ayrı ücretlendirilen gönderimler toplanır; tokenlardan kredi tahmini yapılmaz.

`--json` şunu döndürür:

```text
{ accounts: AccountRow[], notes: string[] }
```

### `ocx account current <provider> [--json]`

Aktif hesabı veya anahtarı gösterir. Manuel sabitleme içermeyen bir Codex havuzu
öncelik duyarlı otomatik seçimi bildirir: en yüksek öncelikli uygun katman
seçilir ve kota yönlendirmesi altında bu katmandaki en düşük kullanımlı hesap
seçilir; etkin bir kimlik bilgisi olmayan başka bir aile bu durumu bildirir ve
yine de 0 ile çıkar. `--json` şunu döndürür:

```text
{ provider, type, activeId: string | null, autoSwitchThreshold?: number, account: AccountRow | null }
```

### `ocx account use <provider> <account-or-key-id|alias|main|auto> [--json]`

`auto` elle yapılan seçimi temizler; havuz işi yeniden kendi stratejisiyle yerleştirir — ancak id'si `auto` olan bir Codex hesabı varsa tam id eşleşmesi kazanır ve `ocx account clear <provider>` her zaman otomatik seçimi geri yükler. Bir Codex hesabı, id yerine `ocx account alias` ile verilen takma adla da belirtilebilir; bu `priority`, `pause`, `resume`, `clear-cooldown`, `remove` ve `alias` için de geçerlidir. Codex hesaplarında `auto`, `main` ve `__main__` büyük/küçük harf fark etmeksizin ayrılmış sözcüklerdir ve takma ad olarak atanamaz. OAuth hesaplarının ve API anahtarlarının görünen adları için mevcut kurallar geçerlidir.

Mevcut bir Codex hesabını, OAuth hesabını veya API anahtarını seçer. `openai`
için `main` Codex App girişini seçer. Bir Codex Havuzu seçimi bağlılığı temizler ve mevcut görünür bir görevden gelen istekler de dahil olmak
üzere bir sonraki isteğe uygulanır. Oturum kimliği taşıyan isteklerin (normal Codex CLI ve App turları ile alt ajanlar dahil) veya doğrudan üst öğesine bağlanan oturumsuz isteklerin bağları, kapatma sırasında son bağlılık kaydı başarılı olursa proxy düzgün yeniden başlatıldığında 24 saate kadar boşta kalma süresiyle korunabilir. Daha derin oturumsuz zincirler ve Codex App ana girişine ait bağlar yalnızca bellekte kalır ve yeniden başlatmadan sonra yeniden atanır; çıkarma, hesap silme, yeniden giriş, çökme veya bağlılık sıfırlaması bir görevi bağımsız bırakabilirken devam eden istekler
yakaladıkları hesabı tutar. Bu yalnızca Havuz yönlendirmesini denetler; Direct
modu arayana ait/yerel ana kimlik bilgisini kullanmaya devam eder. Kullanıma
dayalı proaktif geçiş, 401/403 yeniden kimlik doğrulaması, 429/retry-after
soğuma süreleri, hariç tutma ve çıktı öncesi 429/402 arıza kurtarma daha sonra
başka bir uygun Havuz hesabını seçebilir. Bu kurtarma yolları kullanıma dayalı
geçiş kapalı olduğunda da aktif kalır. OpenCodex bir hesap değişikliğinden sonra
görüşmeyi yeniden oynatır, ancak sağlayıcı tarafındaki istem önbelleği soğuk
olabilir. Bilinmeyen sağlayıcılar veya kimlikler 1 ile çıkar.
Bir **401/403** durumunda, App girişi o hesabın süreç içi yerel bağlılığını
temizler ve yeniden kimlik doğrulama gerektirir.
Bir **429** durumunda, opencodex `Retry-After`'a uyar, hesap soğuma süresini
başlatır, bağlılığı temizler ve isteği başka bir uygun Havuz hesabına
döndürebilir. Bu arıza geçişleri `autoSwitchThreshold: 0` ile aktif kalır; bu
ayar yalnızca kullanıma dayalı proaktif geçişi devre dışı bırakır.
`--json` şunu döndürür:

```text
{ ok: true, provider, type, activeId }
```

### `ocx account pause|resume anthropic <id|alias> [--json]`

CLI komutu Anthropic OAuth hesabını id veya benzersiz takma ad ile duraklatır ya da sürdürür. Önce tam eşleşme, ardından büyük/küçük harf duyarsız eşleşme aranır. CLI ve kontrol paneli aynı `PUT /api/oauth/accounts/pause` uç noktasına `{ provider: "anthropic", accountId, paused }` gönderir. `paused` hesapta saklanır ve `GET /api/oauth/accounts` yanıtında gösterilir. Proaktif havuz kapalı olsa bile duraklatılan hesap seçimden, oturum bağlarından ve 429 sonrası adaylardan çıkarılır. Tüm hesaplar duraklatılmışsa biri sürdürülene kadar istekler 403 döndürür. Önceden gönderilmiş istekler devam eder; kimlik bilgileri ve sağlık durumu korunur. Duraklatma yeniden başlatma ve yeniden girişten sonra da sürer, hesap silinince kaldırılır. Hesaba özel eşikler bu işleme dahil değildir.

### `ocx account clear <provider> [--json]`

Bir hesap id'si çözümlemeden Codex hesabının elle seçimini temizler; `auto` adında bir hesap olsa bile çalışır. Yalnızca Codex havuzları içindir; diğer sağlayıcı türlerinde geri yüklenecek otomatik seçim yoktur.

### `ocx account clear-cooldown <openai|anthropic> <id|alias|main> [--json]`

Kaydedilmiş kimlik bilgilerini değiştirmeden süreç içi hata cooldown durumunu kaldırır. Codex havuzu
hesabı için `openai`, Anthropic OAuth hesabı için `anthropic` kullanın; diğer sağlayıcılar reddedilir.
Her iki biçim de hesap id'sini veya benzersiz takma adı kabul eder, `main` ise yalnızca Codex havuzuna
özgüdür.

```bash
ocx account clear-cooldown anthropic <id-or-alias>
```

Etkin cooldown olmasa da komut başarılı olur ve JSON'da `cleared: false` döner. Anthropic cooldown
temizliği hesap generation değerini de ilerletir; böylece eski bir quota probe temizlenen durumu geri
getiremez veya eski quota uygunluğunu yayımlayamaz.

### `ocx account refresh <provider> [--json]`

Codex havuzu için `ocx account refresh openai [--json]` kullanın. Hesap
kotalarını yenilemeye zorlar ve kullanılabilir haftalık/aylık yüzdeleri ve
sıfırlama sürelerini yazdırır; eksik kota verileri %0 olarak değil, bilinmeyen
olarak bildirilir. JSON zarfı her Codex satırında `quota` ile birlikte `{
accounts: AccountRow[] }` şeklindedir.

OAuth ve API anahtarı sağlayıcıları için bu, sağlayıcı kota raporu uç noktasını
yenilemeye zorlar; bir belirteç yeniden girişi veya düz bir hesap listesi
yeniden okuması değildir. `--json`, `{ provider, report: ProviderQuotaReport |
null }` döndürür. Desteklenen bir kota raporu olmayan bir sağlayıcı `<provider>
için kota raporu yok` yazdırır ve 0 ile çıkar. Bilinmeyen sağlayıcılar ve
yönetim API'si arızaları 1 ile çıkar; başarısız olan veya zaman aşımına uğrayan
bir yukarı akış kota probu bunun yerine kontrol panelinin kota çubuklarıyla
eşleşen null veya eski bir rapora düşer (çıkış 0).

### `ocx account auto-switch <provider> <on|off|status|threshold <0-100>> [--json]`

`openai` Codex havuzunun eşiğini yönetir veya genel OAuth havuzunun eşiğini kaydeder. `on` %80, `off` %0 kaydeder; `threshold <n>` 0–100 kabul eder. Genel havuza kaydedilen eşik, `pool.kernel` veya `oauthAccountFailover.enabled` gerektirmeden `quota`, `round-robin`, `reset-first` ve `fill-first` seçimini yönlendirir; sağlayıcının açık `enabled: false` ayarı proaktif tercihi yine reddeder. Sağlayıcının etkinlik ayarını değiştirmez ve 429 hatasından sonraki otomatik hesap değişimini kapatmaz. Genel havuz çıktısı sunucunun doğruladığı değerleri kullanır. `poolEnabled`, kaydedilmiş sağlayıcı ayarıdır (`null` belirtilmemiş demektir), devralınmış etkin durumu göstermez. CLI'daki `inert`, sunucunun `autoSwitchThresholdInert` alanını (eski sunucularda `inert`) yansıtır: `inert: true` eşiğin kaydedildiğini ama uygulanmadığını, `inert: false` uygulandığını gösterir; yoksa yetenek bilinmiyordur ve `enabled: true` bildirilmez. API anahtarlı sağlayıcılar ve geçersiz değerler reddedilir.


### `ocx account auto-switch anthropic … --account <id>`

Anthropic OAuth veya herhangi bir genel OAuth sağlayıcısı için `ocx account auto-switch <provider> threshold 90 --account <id>` (0–100 tam sayı), `off --account <id>` (0), `on --account <id>` (80), `inherit --account <id>` (devralmaya dön) veya `status --account <id>` (salt okunur) kullanın; yapılandırılmış çıktı için `--json` ekleyin. Eksik/null, sağlayıcı varsayılanını devralır: Anthropic örnekleri için `anthropicAccountPool.autoSwitchThreshold` (varsayılan 80) veya genel OAuth havuzları için `providers.<name>.oauthAccountFailover.autoSwitchThreshold` (varsayılan 80). `0` yalnızca bu hesabın kullanıma dayalı geçişini kapatır; duraklatma ve 429 kurtarmasını kapatmaz. Geçersiz kılmalar yeniden başlatma ve girişte korunur, hesapla birlikte kaldırılır. Anthropic'te hesap kartı aynı ayarı sunar ve havuz açıkken quota ile fill-first her kaynak/adayı seçilen pencerede kendi eşiğiyle karşılaştırır. Genel OAuth havuzlarında açık sağlayıcı eşiği veya hesap geçersiz kılması kernel ya da strateji olmadan üst sınırı etkinleştirir; Google Antigravity istenen modelin Gem/Cla aile penceresini değerlendirir. Model rota izin listeleri her adayı yine sınırlar.


```text
openai: { provider, autoSwitchThreshold: number, enabled: boolean }
generic OAuth: { provider, autoSwitchThreshold: number | null, enabled: boolean, poolEnabled: boolean | null, inert: boolean | null }
```

### `ocx account priority <provider> <account-id|alias|main> [<-100..100|first|earlier|normal|later|last|reset>] [--json]`

Bir Codex havuz hesabının seçim sırasını okur veya ayarlar: **daha yüksek olan
daha önce kullanılır**, varsayılan `0`'dır ve aralık `-100` ile `100`
arasındadır. Yalnızca `openai` Codex havuzu sıralanır, bu nedenle diğer
sağlayıcılar 1 ile çıkar. `main`, diğer herhangi bir havuz hesabı gibi sıralanan
Codex Desktop girişini hedefler — `ocx account priority openai main last`, onu
yedek olarak tutma şeklinizdir.

Önayar kelimeleri küçük tamsayıların yerine geçer: `first` `+2`, `earlier` `+1`,
`normal` `0`, `later` `-1` ve `last` `-2`'dir. `reset`, hesabı varsayılana
döndürür ve saklanan girdisini bırakır. **Değeri atlamak**, bir tane yazmak
yerine geçerli sırayı **okur**.

Sıralama hangi hesapların kullanılabilir olduğunu değil, hangi hesapların önce
değerlendirileceğini seçer: seçim hala uygun hesaplar arasında çalışır, hala
kota payına sahip en yüksek sıra katmanını alır ve `accountPoolStrategy`'nin
içinde seçim yapmasına izin verir. Duraklatma, soğuma süresi ve yeniden kimlik
doğrulama etkilenmez. Değişiklikler yalnızca yeni başlatılan oturumlardan değil,
**bir sonraki bağımsız istekten** itibaren geçerlidir: önceliklendirme daha
yüksek bir sıra pay kazandığı anda bağımsız bir isteği yukarı taşır. Bir hesaba
zaten bağlı olan iş parçacıkları normalde o hesap boşalana kadar onu tutar; bir
yeniden kimlik doğrulama hatası veya bir kota soğuma süresi bağlamayı hâlâ
bundan önce serbest bırakır. Geçici arıza serisi (5xx ve diğer kota dışı arızaların
`upstreamFailoverThreshold`'a, varsayılan 3, ulaşması) canlı bağlamayı silmez:
istek başka bir hesapta sunulur ve görev, kendi hesabı yeniden hizmet verince
oraya döner; hesap 10 dakika sonra hâlâ arızalıysa bağlama normal şekilde serbest kalır. Kabul edilen herhangi bir yazma,
hangi hesap tutarsa tutsun manuel bir "bu hesabı şimdi kullan" sabitlemesini de
serbest bırakır, bir hesabın zaten sahip olduğu sırayı saklayan bir yazma dahil
— bu, geçerli olarak seçilen hesabı tutarken bir sabitlemeyi temizlemenin tek
yoludur. (Aktif hesabı yönetim API'si aracılığıyla temizlemek de bir sabitlemeyi
serbest bırakır, ancak bu seçimi de onunla birlikte bırakır.) Erişilemeyen bir
proxy, bilinmeyen bir hesap kimliği veya kabul edilen kümenin dışındaki bir
değer 1 ile çıkar. `--json` şunu döndürür:

```text
{ ok: true, provider, id, priority: number, preset: string | null }
```

### `ocx account login|reauth|code|cancel ...`

Grafik arayüzü olmayan bir kabuktan tarayıcı veya elle girilen kod ile hesap doğrulaması yapar. Sağlayıcıya özgü sözdizimi için `ocx account --help` kullanın. Codex girişi kaydedilmiş olsa bile doğrulama ya da model kataloğu yenilemesi bekliyorsa hem metin modu hem de `--json` çıkış kodu 1 döndürür. Kaydedilen giriş korunur; yalnızca bekleyen işlem nedeniyle kimlik doğrulamayı yeniden başlatmayın. Katalog yenilemesi beklerken metin modu stderr üzerinde `ocx sync` yönlendirmesi gösterir. `--json`, metin uyarısı eklemeden durumu ve bekleme işaretlerini ayrıştırılabilir stdout çıktısında tutar.

### `ocx account remove <provider> <id|alias|main> --yes [--json]`

Bu korumalı, etkileşimsiz silme işlemi `--yes` gerektirir. Silmeden önce
kimliğin var olduğunu doğrular; eksik bir kimlik DELETE göndermeden 1 ile çıkar.
Ana Codex App girişi kaldırılamaz, bu nedenle `remove openai main --yes`
reddedilir. Silme işleminden sonra aile tekrar okunur: sabitlenmiş Codex
hesabını kaldırmak sabitlemeyi temizler ve otomatik seçime döner; OAuth kalan
ilk hesabı yükseltir veya hiçbirini bildirmez; API anahtarı havuzları kalan ilk
anahtarı yükseltir veya hiçbirini bildirmez. `--json` başarı ve başarısızlık
şekilleri şunlardır:

```text
{ ok: true, provider, id, removedActive: boolean, promotedActiveId: string | null, catalogRefreshPending?: boolean }
{ error: string } // stderr, cikis 1
```

`catalogRefreshPending` yalnızca Codex kaldırmalarında bulunur. `true` olduğunda
hesap silme işlemi zaten kaydedilmiştir; insan çıktısı stderr'e genel `ocx sync`
kurtarma rehberliği yazdırır ve yine de 0 ile çıkar. OAuth hesabı ve API
anahtarı kaldırma zarfları bu alanı kazanmaz.

### `ocx account add-key <provider> [--label <label>] [--json]`

Bir API anahtarı sağlayıcısı için bir anahtar ekler ve etkinleştirir. Anahtar
yalnızca TTY olmayan yönlendirilmiş/borulanmış stdin'den okunur; etkileşimli TTY
girişi, boş girdi, OAuth/Codex sağlayıcıları ve API arızaları 1 ile çıkar.
Anahtar, bir etiketin içinde göründüğü durumlar da dahil olmak üzere asla
yankılanmaz. Bir gizli dizi yöneticisini veya bir here-string'i tercih edin:

```bash
ocx account add-key openrouter --label personal <<< "$OPENROUTER_API_KEY"
security find-generic-password -w openrouter | ocx account add-key openrouter --json
```

`--json`, `{ ok: true, id: string | null, label?: string }` döndürür ve asla
anahtarı içermez.

### `ocx account reset-credits <id|main> [--confirm-account] [--json]`

Codex sıfırlama kredilerini inceleyin. Yönetici belirteciyle envanteri sorgulayabilirsiniz. Uyumluluk için korunan `--consume --yes` seçenekleri kullanım yetkisi vermez.

```bash
ocx account reset-credits main --confirm-account --json
```

Kredi kullanmak için OCX panosunda ilgili hesabın **Reset Credits** iletişim kutusunu açın.

### `ocx account grok-reset-coupons [<account-id>] [--json]`

Grok sıfırlama kuponlarını inceleyin. Yönetici belirteciyle envanteri sorgulayabilirsiniz. Uyumluluk için korunan `--consume --yes` seçenekleri kullanım yetkisi vermez.

```bash
ocx account grok-reset-coupons
ocx account grok-reset-coupons acc_xai_01 --json
```

Kupon kullanmak için OCX panosunda **Providers > xAI Grok > Accounts** bölümünü açıp hesabın bilet simgesini seçin.

### `ocx account main <alt-komut>`

OpenCodex hesap havuzu yönlendirmesini değiştirmeden adlandırılmış yerel Codex
ana giriş profillerini yönetin:

```text
ocx account main doctor [--json]
ocx account main list [--json]
ocx account main register <etiket> [--json]
ocx account main add <etiket>
ocx account main reauth --device [--no-wait] [--json]
ocx account main reauth status --flow <id> [--json]
ocx account main reauth cancel --flow <id> [--json]
ocx account main switch <profil-id-veya-etiket> --yes [--json]
ocx account main recover [--rollback --yes] [--json]
```

`ocx account main reauth --device --no-wait --json` başarılı olduğunda stdout'a tek bir JSON nesnesi yazar; insan tarafından okunabilir `follow up:` satırını yazmaz. İlerlemeyi kontrol etmek için döndürülen `flowId` değerini `ocx account main reauth status --flow <id> --json` komutuna iletin.

Değiştiren her komut çalışan proxy tarafından döndürülen kurallı etkin
`CODEX_HOME`'u bildirir. Bu yol arayanın `CODEX_HOME`'undan farklı olabilir;
JSON'ı destekleyen komutlar aynı değeri `effectiveCodexHome` olarak açığa
çıkarır.

Sürüm 1 dosya tabanlı Codex kimlik doğrulamasını destekler, saklanan profilleri
AES-256-GCM ile şifreler ve şifreleme anahtarını işletim sistemi kimlik bilgisi
deposunda tutar. `add`, ortaya çıkan kimlik bilgisini içe aktarmadan önce resmi
Codex giriş akışını hazırlar. Profilleri değiştirmeden önce Codex'i kapatın;
başarılı bir geçiş yerel görevleri ve geçmişi korur, ardından Codex'in yeniden
başlatılmasını gerektirir. Profil durumunu incelemek için `doctor` ve kesintiye
uğrayan bir geçişi tamamlamak veya geri almak için `recover` kullanın. `switch`,
profil kimliğini veya etiketini kabul eder.

v1 kurtarma matrisi, bir işlem dosyası yeniden adlandırma yoluyla yayınlandıktan
sonra çıkan bir OpenCodex sürecini kapsar. Bir işletim sistemi veya çekirdek
çökmesi ya da ani güç kaybı genelinde dayanıklılık iddia etmez:
`atomicWriteFileAsync()`, dosyayı veya üst dizinini `fsync` yapmaz.

Şifrelenmiş kasa, geçiş günlüğü, kurtarma işaretçisi ve günlük karantinası
kurallı `<gercek CODEX_HOME>/.opencodex-native-main-profiles` dizininde bulunur,
böylece bu Codex ana dizinini paylaşan her OpenCodex örneği tek bir sahip ve tek
bir kurtarma durumu gözlemler. Düz metin giriş hazırlığı her
`<OPENCODEX_HOME>/native-main-profile-staging` dizini altında yalıtılmış olarak
kalır.

Yerel ana trafiğe veya günlük kurtarmaya izin verilmeden önce yaşam boyu sahibi
özel kimlik bilgisi talebini alır ve yalnızca tam
`auth.json.ocx.<pid>.<sequence>.tmp` çökme kalıntılarını kaldırır. Her aday
değişmeyen kurallı `CODEX_HOME` altında tek bağlantılı normal bir dosya olarak
kalmalıdır; kesilir, temizlenir ve ardından bağlantısı kesilir. Bağlantı/yeniden
ayrıştırma ikameleri, kimlik değişiklikleri ve diğer belirsizlikler yerel ana
trafiği kapalı tutarken yakın eşleşen adlar asla otomatik olarak kaldırılmaz.
Bu, aynı işletim sistemi kullanıcısı olarak çalışan kötü niyetli bir sürece
karşı değil, işbirlikçi OpenCodex çökmelerine karşı koruma sağlar. Bu kullanıcı
ve `CODEX_HOME`'u içeren dosya sistemi güvenilir kalır ve kesme işlemi yazma
üzerine kopyalama depolamasından, anlık görüntülerden veya SSD kalıntısından
fiziksel silme vaat etmez.

Önizleme derlemeleri `<OPENCODEX_HOME>/native-main-profiles` kullanmıştır. Bu
düzen asla sessizce içe aktarılmaz. `doctor` eski profil durumunu bildirirse
aynı `CODEX_HOME`'u paylaşan her OpenCodex proxy'sini durdurun. Ardından eşleşen
`*.vault.json`, `*.journal.json`, kurtarma işaretçisini ve başvurulan herhangi
bir günlük karantinası dosyasını yalnızca sahip izinlerini koruyarak birlikte
kurallı dizine yedekleyip taşıyın ya da eski önizleme kümesini kaldırıp `ocx
account main register`'ı tekrar çalıştırın. Birden fazla eski kök arasında seçim
yapmayın veya paylaşım yapan herhangi bir proxy etkinken her iki düzeni de
çalıştırmayın.
Windows'ta önceki büyük/küçük harf katlanmış ana kimlik ile anahtarlanan
önizleme durumu taşınmak yerine sıfırlanmalıdır çünkü şifrelenmiş AAD'si ve
işletim sistemi anahtarlık kimliği kasıtlı olarak yeniden kullanılmaz.

## Modeller

### `ocx models [alt-komut]` · `ocx model <alt-komut>`

`ocx model`, `ocx models`'ın bir takma adıdır. Alt komut olmadan yapılandırılmış
sağlayıcılarda statik olarak beslenen modelleri listeler. `--provider`
yapılandırılmış bir sağlayıcıyı filtreler ve `--json` model meta verilerini
döndürür. `live` çalışan kataloğu okur; `add`, `edit`, `remove` ve `list-custom`
manuel katalog girdilerini yönetir; `enable`, `disable` ve `provider`
görünürlüğü kontrol eder; `selected` bir sağlayıcı izin listesini kontrol eder;
`context` sağlayıcı bağlam sınırlarını kontrol eder; ve `shadow` arka plan gölge
çağrı müdahalesini yönetir.

`add` ve `remove` varsayılan olarak yerel kaydeder; `--live` çalışan proxy’yi değiştirir. Proxy yoksa yerel `--json` kaydı `sync.status: "not-attempted"`, `needsSync: true` ve çıkış kodu 0 döndürür. Denenen eşitleme başarısız olduğunda kayıt korunur ve çıkış kodu sıfırdan farklıdır. `list-custom` yerel listedir. `display-name` ham upstream ID, `order` ise picker’ın public ID değerlerini kullanır. Tam permütasyon, featured öneki ve native sıra sıfırlama kısıtları için [İngilizce adımlara](/reference/cli/providers-accounts/#display-names-and-picker-identities) bakın.

| Alt komut | Desteklenen bayraklar | Eylem |
| --- | --- | --- |
| `list` (varsayılan) | `--provider <ad>`, `--json` | Yapılandırılmış sağlayıcılarda beslenen modelleri listeleyin. |
| `live` | `--provider <ad>`, `--json` | Çalışma zamanında keşfedilen modeller de dahil olmak üzere çalışan kataloğu okuyun. Satırlar `native`/`routed`, `custom` ve `enabled`/`disabled` olarak bayraklanır. |
| `add <saglayici> <modelId>` | `--display-name <ad>`, `--context-window <tokens>`, `--modalities <text,image,audio>`, `--live`, `--json` | Özel modeli yerel olarak veya `--live` ile çalışan proxy’ye kaydeder. |
| `edit <custom-id>` | `--model-id <id>`, `--display-name <ad\|->`, `--context-window <tokens\|0>`, `--modalities <text,image,audio\|->`, `--json` | Özel bir modeli düzenleyin. `-` bir alanı temizler; `0` bağlam penceresini temizler. |
| `remove <custom-id\|provider/modelId>` | `--yes`, `--live`, `--json` | Özel modeli siler; `--live` ya da `--json` için `--yes` gerekir. |
| `list-custom` | `--json` | Diğer alt komutların aldığı `custom-id` ile tüm özel modelleri gösterin. |
| `enable <provider/model\|native-model>` | `--native`, `--json` | Bir modeli Codex için görünür yapın. |
| `disable <provider/model\|native-model>` | `--native`, `--json` | Bir modeli Codex'ten gizleyin. |
| `provider <ad> <on\|off>` | `--json` | Tek bir yazmada bir sağlayıcının her modelini etkinleştirin veya devre dışı bırakın. |
| `selected <saglayici>` | `--set <id,id...>`, `--clear`, `--json` | Sağlayıcı model izin listesini okuyun veya değiştirin. `--clear` her modelin sunulması için izin listesini kaldırır. |
| `context <status\|value <tokens> [--set-all]\|provider <ad> on [--value <tokens>]\|provider <ad> off\|all <on\|off>>` | `--json` | Küresel olarak veya sağlayıcı başına bağlam penceresi sınırını okuyun veya ayarlayın. `value <tokens> --set-all` ayrıca her yönlendirilen sağlayıcıyı yeniden yönlendirir (kontrol paneli anahtarı gibi); bu olmadan değer yalnızca varsayılan olur. `provider ... on --value <tokens>` yalnızca o sağlayıcı için açık bir sınır belirler (`--value` yalnızca `on` ile geçerlidir). |
| `shadow <status\|set> [model\|-]` | `--enabled <on\|off>`, `--json` | Codex'in arka plan yardımcı çağrıları için değiştirme modelini okuyun veya ayarlayın. `-` modeli temizler. `status` ayrıca proxy'nin müdahale ettiği yardımcı slug'ları olan `sourceModels`'ı bildirir (varsayılan: `gpt-6-luna`, `gpt-5.6-luna`; 0.144.x'e kadar olan istemciler açık bir `sourceModels` geçersiz kılmasının geri yükleyebileceği `gpt-5.4-mini` kullanmıştır). |

```bash
ocx models live --json                                  # Codex'in şu anda gerçekte görebildikleri
ocx models disable anthropic/claude-haiku-4             # bir yönlendirilen modeli gizle
ocx models enable gpt-5.6-sol                           # eğik çizgi yok, bu yüzden yerel olarak kabul edilir
ocx models provider zenmux off                          # gürültülü bir sağlayıcıyı toptan gizle
ocx models selected anthropic --set claude-opus-5,claude-fable-5
ocx models selected anthropic --clear                   # izin listesini tekrar kaldır
ocx models add deepseek deepseek-v4 --display-name 'DeepSeek V4' --context-window 128000 --modalities text,image
ocx models list-custom --json                           # düzenleme/kaldırma için custom-id'yi oku
ocx models remove deepseek/deepseek-v4 --yes
```

Eğik çizgi içeren bir model seçici yönlendirilir (`anthropic/claude-opus-5`);
yalın bir kimlik yerel bir OpenAI modeli olarak kabul edilir, bu nedenle
`--native` yalnızca aksi takdirde yönlendirilmiş görünecek bir kimlik için bu
okumayı zorlamak için gereklidir.

`--modalities` yalnızca `text`, `image` ve `audio` kabul eder. Codex bu alanı
kapalı bir enum olarak ayrıştırır ve başka herhangi bir değer içeren tüm bir
kataloğu reddeder, bu nedenle `add`, `edit` ve yönetim API'si katalog
yazıcısının daha sonra çıkarması gereken bir şeyi saklamak yerine hatalı değeri
reddeder (#759).


Ana hesap korumasında kısa ve uzun pencerenin her biri varsayılan olarak %98 eşiğine sahiptir; değerler 80–100 arası tam sayı ve `short <= long` olmalıdır. Her pencere bağımsız engeller. Bilinen sıfırlama zamanı geçince o pencere engeli bırakır ve yeni kullanım okuması ister; sıfırlama bilinmiyorsa gözlenen engel yeni kanıta kadar sürer. `__main__` için `use-remaining` ve limit sonrası harcama izni olan kullanılabilir krediler kilidi aşar. Ana kartta bir pencere geçici olarak %100'e kadar kullanıma açılabilir; `PUT /api/settings` içindeki `codexMainAccountHardLockUnlock` veya `codexMainAccountHardLockResume` ya da `ocx system settings --main-account-hard-lock-unlock short` / `--main-account-hard-lock-resume short` da kullanılabilir (`short`, `long`, `both` değerleri tek başına gönderilir). Eşikler karttan veya `--main-account-hard-lock-short N` ve `--main-account-hard-lock-long N` ile değiştirilir. Geçici izin pencerenin sıfırlanmasında, ana giriş değiştiğinde, farklı bir sıfırlama görüldüğünde veya OpenCodex yeniden başladığında biter; sıfırlama bilinmiyorsa en fazla bir pencere sürer. %100'de Codex Desktop tüm modeller için Gönder düğmesini kapatır. Geçersiz ayarlar başlangıç tanılarında ve `mainAccountHardLock.configIssues` içinde görünür.
