---
title: Yönetim API'si
description: opencodex kontrol düzlemi için kimlik doğrulama, hatalar ve uç nokta referansı.
---

Yönetim API'si, opencodex'in kontrol düzlemidir. `http://localhost:10100`
adresindeki kontrol paneli onun bir istemcisidir; başsız `ocx` sağlayıcı, model,
kombo, hesap, ayarlar, tanılama ve yaşam döngüsü komutları da istemcilerdir. API
yalnızca proxy çalışırken kullanılabilir.

Etkileşimli bir istemci için [Web Kontrol Panelini](/tr/guides/web-dashboard/)
veya otomasyon oluştururken bu referansı kullanın. Kalıcı değerler nihai olarak
[Yapılandırma](/tr/reference/configuration/) bölümünü takip eder.

<a id="authentication-model"></a>

## Kimlik doğrulama modeli

Yönetim API'sinin, veri düzlemi API anahtarlarından bağımsız kendi yönetici
kimlik bilgisi vardır. Başlangıçta opencodex bunu şu sırayla çözer:

1. Ayarlandığında `OPENCODEX_ADMIN_AUTH_TOKEN`.
2. Güçlendirilmiş bir gizli dosyada oluşturulan bir `ocx_admin_*` belirteci.

Dosya destekli belirteç, yalnızca dizini ve dosya izinleri veya ACL'leri
güçlendirildikten sonra kabul edilir. Bu garanti edilemezse, yönetim kimlik
doğrulaması kapalı olarak başarısız olur ve bir ortam belirteci sağlanana veya
dosya durumu onarılana kadar API 503 döndürür.

Yönetici belirtecini şu iki biçimden biriyle gönderin:

```http
X-OpenCodex-API-Key: <yonetici-belirteci>
```

```http
Authorization: Bearer <yonetici-belirteci>
```

:::caution
Yönetici belirteci her veri düzlemi kimlik bilgisinden farklı olmalıdır.
Başlangıç, bir proxy kabul anahtarıyla çakışan bir yönetim kimlik bilgisini
reddeder. Yönetici belirtecini Codex, Claude Code veya başka bir model
istemcisine koymayın; kontrol düzlemi değişikliklerini yetkilendirir.
:::

### Geri döngü kontrol paneli oturumları

Bir geri döngü bağlantısında, kontrol paneli önyüklemesi kısa ömürlü bir
`ocx_session_*` kimlik bilgisi alabilir. Her oturum beş dakika sürer ve tam
kontrol paneli kaynağına bağlanır. Güvenli istekler bu kaynakla eşleşmelidir.
Güvenli olmayan yöntemler ayrıca tarayıcı `Origin`'ini ve oturumun CSRF
belirtecini gerektirir.

Uzak bağlantıları da içeren veri düzlemi kimlik doğrulaması gerektiğinde oturum
verilmesi devre dışı bırakılır. Uzak bir operatör ham yönetici belirteci ile
kimlik doğrulaması yapmalıdır; geri döngü tarzı bir GUI oturumu basılmaz.

## Yaygın hatalar

Aşağıdaki tüm uç nokta satırları bu sınır hatalarını devralır. "Dikkate değer
hatalar" sütunu bu tabloyu tekrarlamak yerine rotaya özgü ek sonuçları listeler.

| Durum | Tip veya kod | Anlamı |
| --- | --- | --- |
| 401 | `opencodex admin token required` | Yönetici belirteci veya GUI oturumu eksik, geçersiz, süresi dolmuş, kaynak uyumsuz veya CSRF kanıtı eksik |
| 403 | `cross-origin request blocked` | İstek kaynağı yönetim izin listesinin dışında |
| 404 | `not_found` | Hiçbir yönetim rotası yöntem ve yol ile eşleşmedi |
| 413 | `request body too large` | Bir POST, PUT veya PATCH gövdesi 2 MiB yönetim sınırını aşıyor |
| 503 | `management API unavailable` | Yönetici kimlik bilgisi başlatma veya güçlendirme kullanılamıyor |
| 503 | `oauth_mutation_busy` | Başka bir OAuth kimlik bilgisi mutasyonu yazıcıyı tutuyor; yanıt `Retry-After: 1` içerir |
| 503 | `catalog_busy` | Katalog toplama işlemi zaten kapasitede; yanıt `Retry-After: 1` içerir |

## Uç nokta matrisi

### Ajan ve istemci ayarları

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET, PUT /api/v2` | Yerel çoklu ajan v2 modunu ve iş parçacığı ayarlarını okuyun veya değiştirin | 400 geçersiz ayarlar; 502 geçiş veya kalıcılık arızası |
| `GET, PUT /api/injection-model` | Enjekte edilen alt ajan modelini, çabayı, istemi ve rehberlik ayarlarını okuyun veya ayarlayın | 400 geçersiz model, çaba veya gövde |
| `GET, PUT /api/effort-caps` | Küresel ve alt ajan akıl yürütme çabası tavanlarını okuyun veya ayarlayın | 400 geçersiz merdiven değeri |
| `GET, PUT /api/subagent-models` | Alt ajanlara sunulan modelleri okuyun veya sıralayın | 400 geçersiz liste veya beşten fazla model |
| `GET, PUT /api/subagent-model-fallback` | Sıralı geri dönüş zincirini ve yoklama aralığını okuyun veya ayarlayın | 400 geçersiz liste veya yoklama aralığı |
| `GET /api/grok` | Grok yönetilen yapılandırma durumunu ve aday modelleri okuyun | 400 durum okuma hatası |
| `PUT /api/grok/selection` | Hariç tutulan Grok modellerini kalıcı hale getirin | 400 geçersiz veya aşırı büyük seçim |
| `POST /api/grok/apply` | Kalıcı hale getirilen Grok yapılandırmasını yönetilen senkronizasyon aracılığıyla uygulayın | 409 `grok_apply_busy`; 400/500 uygulama hatası |
| `GET /api/grok/reset-coupons?accountId=...` | Aktif veya belirtilen xAI hesabı için kalan Grok faturalandırma sıfırlama jetonlarını ve geçerlilik pencerelerini okuyun | 400 eksik hesap; 401 kimlik doğrulaması yok; 502 yukarı akış gRPC-Web hatası |
| `POST /api/grok/reset-coupons/consume` | Uygun bir sıfırlama kuponunu kullanın. Gövde `{ accountId?, tokenId?, operationId? }`. İsteğe bağlı `operationId` (UUIDv4) kullanımı idempotent yapar: aynı kimliği yinelemek, çift kullanım olmadan kalıcı sonucu yeniden oynatır. Etkin bir pano oturumu gerekir. | 403 `session_required`; 400 geçersiz JSON/UUID; 401 kimlik doğrulaması yok; 409 `operation_id_owned_by_another_account` / `coupon_unavailable` / `operation_token_mismatch` / `operation_state_changed` / `attempt_in_progress` / `attempt_unresolved`; 502 yukarı akış hatası; 503 kayıt defteri kapasitesi / `ledger_unavailable`; 500 `attempt_mark_failed` |
| `GET /api/anthropic/reset-grants?accountId=...` | Bir Anthropic OAuth hesabının Claude kullanım limiti sıfırlama haklarını okuyun: uygunluk durumu, her hakkın kalan sıfırlama sayısı, geçerlilik aralığı ve sıfırladığı pencereler ile hâlâ yeniden denenebilen doğrulanmamış girişimler | 400 eşleşen hesap yok; 401 yeniden kimlik doğrulaması gerekli; 502 yukarı akış kullanılamıyor |
| `POST /api/anthropic/reset-grants/consume` | Bir sıfırlama hakkı kullanın. Gövde `{ accountId, grantId, operationId }`; `operationId`, istek kimliği olarak yukarı akışa gönderilen bir UUIDv4'tür; aynı kimliği yinelemek aynı talebi yeniden dener. Kontrol paneli oturumu gerektirir. | 400 geçersiz gövde; 401 yeniden kimlik doğrulaması gerekli; 403 `session_required`; 409 `grant_not_usable`, `in_flight`, `unresolved_prior_operation`, `unknown_outcome_expired`, `operation_identity_mismatch`; 500 `journal_write_failed`; 502 `unknown_outcome`; 503 günlük meşgul, kullanılamıyor veya dolu |
| `GET, PUT /api/claude-desktop` | Claude Desktop yönlendirilen/yerel profilini okuyun veya kalıcı hale getirin | 400 geçersiz veya kullanılamaz atama |
| `POST /api/claude-desktop/apply` | Kaydedilen profili Claude Desktop'ın yönetilen yapılandırmasına yazın | 400/500 yazma hatası |
| `GET /api/claude-desktop/status` | Kaydedilen ve uygulanan profili ve Desktop sağlığını inceleyin | 400 durum okuma hatası |
| `GET, PUT /api/claude-code` | Claude Code ağ geçidi, kimlik doğrulama modu, model haritası, bağlam, ajan ve sidecar ayarlarını okuyun veya güncelleyin | 400 geçersiz alan veya şekil |

`tokenId` gönderilirse boş olmayan bir dize olmalıdır; geçersiz değerler kimlik bilgileri okunmadan veya günlük açılmadan `400 invalid_token_id` ile reddedilir. 30 günlük saklama süresinde aynı `operationId` ile `accountId` olmadan yeniden deneme, etkin hesap değişse bile kayıtlı hesabı kullanır. Çalıştırılabilir bir `open` işlemi `tokenId` olmadan yeniden denenirse kayıtlı token kullanılır. Açıkça belirtilen farklı hesap veya token yine reddedilir. Kesin bir hatadan sonra pano, bekleyen isteğe ait geçici engeli kaldırarak yeni bir denemenin açıkça onaylanmasına izin verir; sonucu gerçekten belirsiz olan denemeler engelli kalır.

Deneme, kullanımdan önce deftere kalıcı olarak kaydedilir. Yalnızca üst hizmetten doğrulanmış başarılı kullanım yanıtı alınırsa `redeemed` kaydedilir; kuponun listeden kaybolması bu işlemin başarılı olduğunu kanıtlamaz. Zaman aşımı veya sonuç kaydı hatasından sonra yeniden deneme yalnızca kullanılabilirliği sorgular, kuponu tekrar kullanmaz ve `attempt_unresolved` döndürür. Yakın tarihli deneme `attempt_in_progress` döndürür. Geç tamamlanan incelemenin reddi yalnızca hâlâ `open` olan bir işleme yazılır. Aynı işlem içinde, hesap ve kupon kimliği eşleşen kesin nihai sonuç HTTP 200 ve özgün koduyla yeniden oynatılır. Sonuç belirsizse veya kimlikler eşleşmiyorsa `operation_state_changed` döner; kurtarma için aynı işlem kimliğini koruyun. Okunamayan veya kilitlenemeyen defter, kullanım yapmadan `ledger_unavailable` döndürür.

Doğrulanamayan kullanım HTTP 502, `error.code: "attempt_unresolved"` ve geçerli `operationId` döndürür. Bu kimliği koruyun; yeni kimlik farklı bir işlem başlatır. CLI kimliği göndermeden önce üretir ve teslimat veya yanıt belirsizse aynı `--operation-id` değerini koruma yönergesi verir. Birinci sürüm defterdeki eski `open` kayıtları ve doğrulanmamış `redeem_failed` kayıtları belirsiz denemeler olarak karantinaya alınır; yeniden kullanıma izin vermezler.

**Providers > xAI Grok > Accounts** bölümünde her hesabın bilet rozeti kalan kuponları ve geçerlilik aralıklarını gösterir. İletişim kutusu istemcinin ürettiği bir `operationId` gönderir. Teslimat veya sonuç belirsizse pano, tarayıcı sekmesi oturumu boyunca aynı denemeyi korur; iletişim kutusu kapatılıp yeniden açılsa, sayfa değiştirilse veya yeniden yüklense bile bu sürer. Bu kayıt istek gönderilmeden önce yazılır ve yalnızca aynı `operationId` için kesin bir yanıtla kaldırılır. Yenileme yalnızca GET gönderir ve başka bir kullanım POST isteğine izin vermez. Yönetici belirteciyle `ocx account grok-reset-coupons` komutunu kullanarak kuponları inceleyebilirsiniz. Kuponlar yalnızca panoda kullanılabilir.

Claude kullanım sıfırlamaları **Providers > Anthropic > Accounts** üzerinden aynı
şekilde çalışır. Oturum açmış her hesap satırında kalan sıfırlamaları gösteren
bir bilet rozeti bulunur; iletişim kutusu ikinci bir onaydan sonra bir sıfırlama
kullanır. Her sıfırlama hakkının kendi son kullanma tarihi ve sıfırladığı limitler olduğundan iletişim kutusu hangisinin kullanılacağını seçtirir: şu anda kullanılabilen ve ilk sona eren hak önceden seçilir, şu anda kullanılamayan haklar gerekçeleriyle birlikte devre dışı gösterilir ve onay adımı o `grantId` gönderilmeden önce seçilen hakkın adını, son kullanma tarihini ve sıfırladığı limitleri gösterir. Sunucu seçilen hakkı yeniden denetler ve kullanılamayan bir hakkı `409 grant_not_usable` ile reddeder. Sıfırlama, haftalık sıfırlama gününü değiştirmeden o hakkın sıfırladığı limitleri (genellikle 5 saatlik ve
haftalık limitleri) yeniler. Bir talep zamanında yanıt vermezse iletişim kutusu
`operationId` değerini korur ve on dakika boyunca aynı kimlikle yeniden deneme
olanağı sunar; Claude Code istemcisi de bu şekilde toparlanır. Bu süre içinde
o hesapta hangi sıfırlama hakkı için olursa olsun yeni bir işlem reddedilir. Sıfırlama yalnızca kontrol
panelinden kullanılabilir: tek başına yönetici belirteci `403 session_required`
yanıtını alır.

Model kadrosunun ve şifrelenmiş çalışan görevi davranışının arkasındaki
kavramlar için [Alt Ajan Arayüzü](/tr/guides/sub-agent-surface/) sayfasına
bakın.

### İstemci entegrasyonu geri alma günlüğü

| Yöntem ve yol | Amaç | Önemli hatalar |
| --- | --- | --- |
| `GET /api/client-integrations/journal?client=...` | Geri alma işlemlerini, isteğe bağlı olarak tek bir istemci için listeler. Her satır sunucunun hesapladığı `deletable` alanını içerir. | 400 geçersiz istemci |
| `DELETE /api/client-integrations/journal?opId=...` | Eski bir geri alma işlemini kullanımdan kaldırır ve mümkünse anlık görüntüsünü siler. Başarılı yanıtta `snapshotRemoved: false`, temizliğin bakım yeniden denemesi için saklandığını belirtir. | 400 eksik `opId`; 404 bulunmayan veya zaten kaldırılmış işlem; 409 istemcinin en yeni işlemi |

## Entegrasyon değişikliğini önizleme

Önizleme, bir değişikliğin ne yapacağını yapmadan gösterir. Bu yollar hiçbir şey yazmaz: anlık
görüntü, sahiplik kaydı, günlük satırı, kilit, bakım ve kurtarma yoktur.

| Yöntem ve yol | Amaç | Önemli hatalar |
| --- | --- | --- |
| `POST /api/client-integrations/preview` | Tek bir istemci için `apply`, `overwrite` veya `disable` planlar; gövde `{ "clientId": "...", "operation": "..." }` | 400 geçersiz istemci veya işlem; 400 `invalid_aside_profile_path`; 409 `integration_preview_unavailable` |
| `POST /api/client-integrations/restore/preview` | Bir geri almayı planlar; gövde `{ "opId": "...", "confirmDrift": false }` | 404 işlem bulunamadı; 400 `invalid_aside_profile_path`; 409 `integration_preview_unavailable` |
| `POST /api/client-integrations/aside/profiles/{profileId}/preview` | Tek bir Aside profilinin değişikliğini planlar; `restore` için `opId` gerekir | 400 geçersiz gövde veya profil belirtilmemiş; 404 profil veya işlem bulunamadı; 409 `integration_preview_unavailable` |

Plan; `version`, `clientId`, `operation`, `state`, `foreignEdit`, `kind` ve `path` çiftlerinden
oluşan bir `changes` listesi, opak bir `fingerprint`, `canApply` ve `willChange` içerir;
`refusalReason` ile `profileId` isteğe bağlıdır. Yollar ya yönetilen şema yollarıdır ya da sabit
`$snapshot`, `$ownership` ve `$journal` işaretleridir; çalışma sırasında belirlenen bir konum `*`
olarak görünür. Hiçbir yapılandırma değeri, dosya konumu veya seçilen öğenin adı döndürülmez.

`canApply` doğru ve `willChange` yanlışsa işlem başarılı olur ama yönetilen istemci belgesinde
hiçbir şey değişmez; örneğin zaten uygulanmış olanı yeniden uygulamak.

Aside profil değişikliği bu durumda yine de bir şey kaydeder: onay, herhangi bir istemci belgesine
dokunulmadan önce o profilin eşitleme tercihini yazar. Bu yüzden yönetilen bloğu zaten bulunmayan
bir profili kapatmak yalnızca tercihi saklar, belgeyi ve geçmişini olduğu gibi bırakır.

`integration_preview_unavailable`, şu anda kullanılabilir bir model listesi tutulmadığını belirtir:
yeni başlamış bir vekil bunun bir hâlidir, yapılandırma ya da sağlayıcı önbelleği değiştiği için
bırakılmış bir liste de öyle. `GET /api/client-integrations` okunduğunda keşif başarılı olur ve
yapılandırma belirlenebilirse liste oluşur; bu her zamanki çözümdür, bir güvence değildir.

## Önizlenen değişikliği onaylama

Değişiklik yolları, olağan gövdenin yanında `operation` ve `planFingerprint` kabul eder. İkisini
birlikte gönderin ya da hiçbirini: yalnızca birini taşıyan bir istek reddedilir, `operation` değeri
istenen değişiklikle çelişen bir istek de öyle. Aside bağlaması tek bir profile içindir; çünkü bir
parmak izi birbirinden bağımsız değişen birden çok dosyayı anlatamaz.

Sunucu yazmadan önce yeniden planlar ve onay artık olacak olanı anlatmıyorsa yeniden hesaplanmış
bir `plan` ile `409 integration_preview_stale` döndürür. Yeni plana bakarak yeniden karar verin;
istek kendiliğinden yinelenmez.

Parmak izi iyimser bir denetimdir, yetkilendirme değildir. Bir değişikliğin yapılıp
yapılamayacağına yönetim API kimlik doğrulaması ve sahiplik kuralları karar verir.

Silme, günlüğü yeniden yazmak yerine bir silme kaydı ekler. Geçerli geri alma noktasını korumak için
her istemcinin en yeni işlemi sunucu tarafında korunur.

### Kombolar

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET /api/combos` | Normalleştirilmiş komboları ve genel model kimliklerini listeleyin | Katalog çalışması `catalog_busy` döndürebilir |
| `PUT /api/combos` | Bir komboyu oluşturun, değiştirin veya yeniden adlandırın | 400 geçersiz kimlik, hedef, yapılandırma, yeniden adlandırma veya sıradan çakışma; 409 Codex hesabı ad alanı çakışması |
| `DELETE /api/combos?id=...` | Bir komboyu silin ve seçim/soğuma durumunu temizleyin | 400 eksik kimlik; 404 bilinmeyen kombo |

Hedef stratejileri, soğuma süreleri, takma adlar ve yönlendirme hataları için
[Kombolar](/tr/guides/combos/) sayfasına bakın.

### Codex istem katmanları

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET /api/codex-prompt` | İstem katmanı anlık görüntüsünü okuyun: katmanlar, temel varyantlar, seçim ve drift durumu | — |
| `GET /api/codex-prompt/text` | `codex debug prompt-input` üzerinden modele görünen istem metnini yoklayın | Fail-soft: kullanılamayan yoklama HTTP hatası yerine gövdede bir duruma düşer |
| `PUT /api/codex-prompt/toggle` | Değiştirilebilir bir katmanı etkinleştirin veya devre dışı bırakın | 400 geçersiz gövde veya bilinmeyen katman; 409 `stale_revision`, `layer_not_toggleable` |
| `PUT /api/codex-prompt/custom` | Özel katman kümesini değiştirin | 400 geçersiz gövde, `invalid_characters`, normalleştirilmiş UTF-8 katmanı 65.536 baytı aşarsa `body_too_large`, 131.072 baytı aşarsa `composed_too_large`; 409 `stale_revision` |
| `PUT /api/codex-prompt/base/select` | Varsayılan temel istemi veya kayıtlı bir varyantı seçin | 400 geçersiz gövde, kayıtlı varyantla eşleşmeyen bir id için `unknown_layer`; 409 `stale_revision`, mevcut temel istem harici olduğunda `developer_instructions_not_owned` |
| `PUT /api/codex-prompt/base` | Bir temel varyantı oluşturun (`id` atlandı veya `id: null`), düzenleyin veya silin (`delete: true`). Sağlanan `id` yalnızca düzenleme içindir ve kayıtlı bir varyanta başvurmalıdır. `body` ölçülmeden veya saklanmadan önce normalleştirilir (sekmeler genişletilir, CR/CRLF LF'e katlanır) | 400 geçersiz gövde, `default` id veya kayıtlı varyantla eşleşmeyen bir id için `unknown_layer`, normalleştirilmiş UTF-8 gövdesi 65.536 baytı aşarsa `body_too_large`; 409 `stale_revision` |
| `POST /api/codex-prompt/adopt` | `config.toml` içindeki `developer_instructions` değerini özel katman olarak içe aktarın | 400 geçersiz gövde, `invalid_characters`, `body_too_large`, `composed_too_large`; 409 `config_unreadable`, `nothing_to_adopt`, `adopt_unsupported_form`, `stale_revision` |
| `POST /api/codex-prompt/repair` | `config.toml` ile sahip olunan projeksiyon arasındaki drift'i onarın | 400 geçersiz gövde; 409 `config_unreadable`, `nothing_to_repair`, `repair_unsupported`, `stale_revision` |

Katman modeli ve her katmanın yazdığı anahtarlar için [Codex İstem Katmanları](/tr/guides/codex-prompt/) sayfasına bakın.

### Yapılandırma, başlangıç, senkronizasyon ve güncellemeler

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET /api/config` | Maskelenmiş, yönetim açısından güvenli yapılandırma DTO'sunu döndürün | — |
| `PUT /api/config` | Devre dışı bırakılmış tam yapılandırma değiştirme koruması | 405; bunun yerine odaklanmış uç noktaları kullanın |
| `GET, PUT /api/settings` | Çalışma zamanı/başlangıç ayarlarını okuyun veya otomatik başlatmayı, akış modunu, uygulamaya ait bellek bütçesini ve `codexAccountPickerEnabled`'ı güncelleyin | 400 geçersiz, nesne olmayan veya boş güncelleme |
| `GET /api/startup-health` | Önbelleğe alınmış servis/dolgu başlangıç sağlığını okuyun | — |
| `POST /api/startup-action` | Servisi veya Codex dolgusunu kurun veya onarın | 400 geçersiz eylem; 500 eylem hatası |
| `GET, POST /api/windows-tray` | Windows tepsisi durumunu okuyun veya kurun/başlatın/durdurun/kaldırın | 400 desteklenmeyen platform/eylem; 500 işlem hatası |
| `GET /api/diagnostics/project-config` | Önbelleğe alınmış proje yapılandırma uyarılarını okuyun | — |
| `POST /api/sync` | Geçerli model kataloğunu Codex ile senkronize edin | 500 başarısız senkronizasyon |
| `GET /api/update/check` | `latest` veya `preview` paket kanalını eşzamansız denetleyip başarılı olursa önbelleği yenile | 400 geçersiz etiket |
| `POST /api/update/run` | Yeni paket sürümünü eşzamansız denetle, ardından isteğe bağlı yeniden başlatmayla güncelleme işini başlat | 400 geçersiz gövde; işe özgü çakışma/hata durumu |
| `GET /api/update/status` | Bir güncelleme işini kimliğe göre yoklayın | 404 bilinmeyen iş |
| `GET, PUT /api/sidecar-settings` | Web arama ve vizyon sidecar model/arka uç ayarlarını okuyun veya güncelleyin | 400 geçersiz şekil, arka uç veya sınır |
| `GET, PUT /api/shadow-call-settings` | Gölge çağrı müdahale ayarlarını okuyun veya güncelleyin | 400 geçersiz şekil veya değer |

### Günlükler, kullanım ve depolama

İstek günlükleri, üst servis yanıt veren modeli bildirdiğinde `servedModel` alanını saklar. Üst servise gönderilen model
istemciye gösterilen modelden farklı olduğunda `wireModel` alanını da saklar. Bu modeller farklıysa kontrol paneli
`wire → served` gösterir; bilgi balonunda her iki değer de korunur. Üst servisten yanıt veren modele ilişkin bilgi
gelmezse bu alan boş kalır; istenen modelden çıkarım yapılmaz.

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET /api/logs` | Filtrelenmiş bellek içi istek günlüklerini sorgulayın | — |
| `GET, PUT /api/debug` | Hata ayıklama bayraklarını okuyun; yakalama kategorilerini ayarlayın, temizleyin veya sıfırlayın | 400 geçersiz veya boş güncelleme |
| `GET /api/debug/logs` | Sınırlı sağlayıcı/hata ayıklama günlüğü girdilerini okuyun | — |
| `GET /api/debug/usage-logs` | Sınırlı kullanım hata ayıklama girdilerini okuyun | — |
| `GET /api/debug/injection-logs` | Sınırlı rehberlik enjeksiyonu hata ayıklama girdilerini okuyun | — |
| `GET /api/claude/inbound-debug` | Claude gelen hata ayıklama durumunu ve girdilerini okuyun | — |
| `GET /api/usage` | Kullanımı aralığa ve istemci yüzeyine göre özetleyin; Codex yanıtları ayrıca kararlı PII olmayan günlük etiketlerine göre anahtarlanan bir `accounts` dökümü içerir | Depolama okunamıyorsa 500 `{ "error": "read_failed" }` döndürür |
| `GET /api/metrics` | Mantıksal istekler, fiziksel gönderimler, kurtarma türleri, süre ve TTFT için süreç yerel Prometheus metin metriklerini döndürür. İstek metriklerinin etiketleri kapalı kümelerdir; Kiro göstergeleri yalnızca sınırlı opak hesap etiketleri ekler; istek veya kimlik bilgisi tanımlayıcıları dışa aktarılmaz. Dört `opencodex_kiro_quota_{used_credits,limit_credits,used_percent,seconds_to_reset}` göstergesi yalnızca önbelleği okur ve en fazla 32 opak hesap etiketi kullanır. Toplama sırasında ağ sorgusu yapılmaz. | Başlangıçta `metricsExport.enabled` true değilse 404; olağan yönetim kimlik doğrulaması gerekir ve veri düzlemi kimlik bilgileri erişim sağlamaz |
| `GET /api/storage` | Sepete göre Codex depolama kullanımını tarayın | Tarama hatasında bir `error: "scan_failed"` yükü döndürür |
| `POST /api/storage/cleanup/preview` | Arşivlenmiş oturum temizliğini önizleyin ve bağlayıcı bir özet döndürün | 400 `invalid_json` veya `invalid_percent` |
| `POST /api/storage/cleanup` | Önizlenen arşivlenmiş kümeyi karantinaya alın veya kalıcı olarak kaldırın | 400 geçersiz girdi; 409 eski/meşgul/başvurulan durum; 500 dosya sistemi/veritabanı hatası |
| `GET /api/storage/trash` | Karantinaya alınan temizleme girdilerini listeleyin | 500 `trash_list_failed` |
| `POST /api/storage/trash/restore` | Karantinaya alınan bir girdiyi geri yükleyin | 400 geçersiz kimlik; 404 eksik çöp; 409 meşgul/hedef çakışması; 500 geri yükleme hatası |
| `GET /api/storage/trash/restore/test-stream` | Yalnızca test amaçlı geri yükleme akış kancası | Test kancaları kapalıyken 404 `not_available` |
| `GET, PUT /api/storage/cleanup-policy` | Zamanlanmış temizleme politikasını ve iş durumunu okuyun veya güncelleyin | 400 geçersiz politika |
| `POST /api/storage/cleanup-policy/run` | Manuel bir temizleme politikası çalıştırması başlatın | 409 `already_running`; 500 `cleanup_failed` |
| `GET /api/storage/cleanup-policy/test-stream` | Yalnızca test amaçlı politika akış kancası | Kullanılamadığında 404 `not_found` |

Bir satır mevcut ayrıştırıcı boyut sınırını aşarsa `GET /api/usage` ve `GET /api/keys` okunabilir satır toplamlarını korur ve yanıt düzeyinde `usageIncomplete: true` ile `usageIncompleteReason: "oversized_rows"` ekler. Bu tanı, boş veya eşleşmeyen sonuçlar dahil önbellekte ve artımlı eklemelerde korunur; yeniden oluşturma sırasında tekrar hesaplanır. Sağlayıcı, model ve API anahtarı kimlikleri kısaltılmaz. Bayrağın bulunmaması tüm kayıtların geçerli olduğunu kanıtlamaz. Bu bilgi `historyTruncated`, `entriesTruncated` ve token ölçüm kapsamından ayrıdır.

`GET /api/usage?range=30d&surface=codex` için `accounts`, gözlemlenen her Codex
havuz etiketi için bir satır içerir. Her satır `accountLogLabel`, belirteç
toplamları, `usageCoverageRatio` ve geçerli olarak yapılandırılmış görüntüleme
fiyatlandırmasına dayalı isteğe bağlı bir `estimatedCostUsd` bildirir. Aktif
kullanıcı `modelCosts` katmanları paketlenmiş doğrulanmış katalog ve fiyat geri
dönüşlerine göre önceliklidir ve geçmiş kullanım özet okunduğunda aktif olan
fiyatlandırmadan yeniden tahmin edilir. Bu bir API eşdeğeri tahmindir, bir
abonelik ücreti değildir. Yeni ana havuz istekleri ayrılmış `main` etiketini
kullanır; eski yalın `openai` satırları geçerli yapılandırmadan yeniden atanmak
yerine belirsiz bir sepette kalır.

`models`, `providers` ve `days[].models` içindeki satırlar da `cacheHitRate`
taşır: sağlayıcının istem önbelleğinden sunulan girdi belirteçlerinin `[0, 1]`
aralığıyla sınırlandırılmış payı. Sağlayıcı hiç önbellek telemetrisi
bildirmediğinde veya satırda hiç girdi belirteci olmadığında bu değer `0` değil,
`null` olur; çünkü "önbellek verisi yok" ile "gerçekten %0 isabet oranı" farklı
olgulardır ve bunları aynı şekilde gösteren bir grafik yanıltıcıdır.

:::caution
Depolama temizleme uç noktaları arşivlenmiş oturum verilerini taşıyabilir veya
kalıcı olarak kaldırabilir. Her zaman önce önizleyin ve döndürülen özeti
gönderin. Kurtarma gerekebileceğinde karantinayı tercih edin.
:::

### Modeller ve katalog

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET /api/catalog` | Kurulu Codex katalog belgesini döndürün | 404 katalog bulunamadı |
| `GET /api/models` | Kontrol paneli/CLI model satırlarını döndürün | Toplama doyduğunda `catalog_busy` |
| `GET /api/client-config?client=...` | Desteklenen herhangi bir dosya entegrasyonu için salt okunur bir istemci yapılandırması oluşturun | 400 desteklenmeyen istemci; 503 katalog kullanılamıyor |
| `PUT /api/disabled-models` | Paylaşılan devre dışı model listesini değiştirin | 400 geçersiz JSON |
| `PUT /api/model-visibility` | Sağlayıcı veya model düzeyindeki görünürlüğü atomik olarak değiştirin | 400 geçersiz sağlayıcı, kapsam, hedef veya gövde; 409 `initial_model_selection_pending` (Model listesini yenileyip tekrar deneyin.) |
| `GET, POST /api/custom-models` | Özel modelleri listeleyin veya bir tane ekleyin | 400 geçersiz alanlar; 404 sağlayıcı eksik; 409 yinelenen model |
| `PUT, DELETE /api/custom-models/{id}` | Bir özel modeli düzenleyin veya silin | 400 geçersiz kimlik/alanlar; 404 bulunamadı; 409 yinelenen model |
| `GET, PUT /api/selected-models` | Sağlayıcı izin listelerini ve kullanılabilirliğini okuyun veya bir izin listesini değiştirin | 400 eksik sağlayıcı/gövde; 404 bilinmeyen sağlayıcı; PUT 409 `initial_model_selection_pending` |
| `GET, PUT /api/model-presets` | Ön ayarları okuyun veya preset/all/custom modunu seçin | 400 geçersiz mod veya desteklenmeyen ön ayar; 404 bilinmeyen sağlayıcı; PUT 409 `initial_model_selection_pending` |

Manuel model, Models panosunda aynı sağlayıcı ve model kimliğine sahip satırın yerini alır. OpenAI manuel satırı `openai/<model>` kimliğini ve görünürlük kontrollerini korur. Silindiğinde hesap niteleyicisi olmayan yerel satır geri gelir. Hesapla nitelenen yerel satırlar ayrı kalır. Yerel rotalar ve hesap yetkileri değişmez. Yerel olmayan OpenAI görünürlük hedefi, yapılandırılmış bir manuel modelle eşleşmelidir.


Güvenilir ilk model listesi hazır olana kadar `/api/selected-models` ve `/api/model-presets` için geçerli PUT istekleri de HTTP 409 ve `initial_model_selection_pending` kodunu döndürür. Model keşfini örneğin `GET /api/models` ile yenileyin ve başarılı olduktan sonra yeniden deneyin.

### OAuth hesapları, sağlayıcı anahtarları ve veri düzlemi anahtarları

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET /api/oauth/providers` | Genel OAuth giriş akışlarına sahip sağlayıcıları listeleyin | — |
| `GET /api/key-providers` | API anahtarı girişi aracılığıyla yapılandırılan sağlayıcıları listeleyin | — |
| `POST /api/oauth/login` | Bir OAuth girişi veya hesap ekleme akışı başlatın | 400 bilinmeyen/geçersiz sağlayıcı; `oauth_mutation_busy` |
| `POST /api/oauth/login/code` | Manuel bir geri arama URL'si veya yetkilendirme kodu gönderin | 400 geçersiz sağlayıcı/kod; `oauth_mutation_busy` |
| `POST /api/oauth/login/cancel` | Devam eden bir genel OAuth akışını iptal edin | 400 bilinmeyen sağlayıcı |
| `GET /api/oauth/status` | Bir sağlayıcının OAuth akışını yoklayın | 400 bilinmeyen sağlayıcı |
| `POST /api/oauth/logout` | Seçilen sağlayıcı kimlik bilgisini kaldırın | 400 bilinmeyen sağlayıcı; `oauth_mutation_busy` |
| `GET, DELETE /api/oauth/accounts` | Maskelenmiş hesapları listeleyin veya bir hesabı kaldırın Kiro satırları otomatik seçimden dışlandığında `autoSelectable` ve kapalı bir `skipReason` taşır; tek etkin hesap yine istek gönderebilir. Kota isteğe bağlıdır. | 400 geçersiz sağlayıcı/kimlik; 404 hesap eksik; `oauth_mutation_busy` |
| `PUT /api/oauth/accounts/active` | Aktif OAuth hesabını seçin | 400 geçersiz sağlayıcı/hesap; `oauth_mutation_busy`; 503 `affinity_reset_not_persisted` (Anthropic: `selectionCommitted: true`, `retryable: true`; hesap seçimi kaydedildi; hesap etkin olsa bile aynı isteği yeniden gönderin) |
| `GET, PUT, PATCH /api/oauth/accounts/pool` | Anthropic OAuth havuz politikasını okuyun veya güncelleyin | 400 Anthropic olmayan sağlayıcı veya geçersiz politika |
| `POST /api/oauth/accounts/clear-cooldown` | Bir OAuth hesabının çalışma zamanı soğuma süresini temizleyin | 400 geçersiz sağlayıcı/hesap |
| `PUT /api/oauth/accounts/alias` | Bir OAuth hesap takma adını ayarlayın veya temizleyin | 400 geçersiz sağlayıcı/hesap/takma ad |
| `PUT /api/oauth/accounts/pause` | Anthropic veya genel OAuth hesabını duraklatın/sürdürün. Body `{ provider, accountId, paused }`; etkin hesap duraklatıldığında varsa kullanılabilir başka hesaba geçilir. | 400 desteklenmeyen sağlayıcı veya geçersiz body; 404 hesap yok; `oauth_mutation_busy`; 503 `affinity_reset_not_persisted` (Anthropic: `pauseCommitted: true`, `retryable: true`; duraklatma durumu kaydedildi; hesabı ve durumu koruyup `retryAffinityReset: true` ekleyerek yeniden deneyin; sunucu yeniden başlatıldıktan sonra da sıfırlama doğrulanır) |
| `GET, POST, DELETE /api/providers/keys` | Maskelenmiş sağlayıcı anahtarlarını listeleyin, bir tane ekleyin/etkinleştirin veya kaldırın | 400 geçersiz girdi; 404 sağlayıcı/anahtar eksik |
| `PUT /api/providers/keys/active` | Bir sağlayıcının etkin anahtarını seçin | 400 geçersiz girdi; 404 sağlayıcı/anahtar eksik |
| `PUT /api/providers/keys/alias` | Bir sağlayıcı anahtarı takma adını ayarlayın veya temizleyin | 400 geçersiz girdi; 404 sağlayıcı/anahtar eksik |
| `PUT /api/providers/keys/pause` | Bir sağlayıcı API anahtarını duraklatın veya sürdürün. Body `{ name, id, paused }`; etkin anahtar duraklatıldığında halka sırasına göre bir sonraki kullanılabilir anahtar seçilir. Başarılı yanıtta sonuç `activeAccountId` (veya `null`) ve `activeAccountChanged` yer alır. | 400 geçersiz girdi; 404 sağlayıcı/anahtar eksik |
| `GET, POST, PATCH, DELETE /api/keys` | Veri düzlemi kabul anahtarlarını listeleyin, oluşturun, düzenleyin veya silin | 400 geçersiz gövde/kimlik; 404 anahtar eksik |
| `PUT /api/oauth/accounts/affinity-reset` | Hesap gerektirmeden provider konuşma bağlantılarının sıfırlanmasını doğrulayın. Body `{ provider }`; başarı: `affinityResetConfirmed: true`. CLI: `ocx account reset-affinity anthropic --json` (`anthropic2` supported). | 400 invalid body/provider; 503 `affinity_reset_not_persisted`, `retryable: true` |

Pano, hesap kaybolsa bile sıfırlamanın kaydedildiği doğrulanana kadar uyarıyı korur. Yükleme hatası, duraklatma veya yeniden giriş gereksinimi denemeyi silmez. Hesabın yokluğu listeden doğrulandığında Yeniden Dene, `{ provider }` ile `PUT /api/oauth/accounts/affinity-reset` çağırır; uyarı yalnızca `affinityResetConfirmed: true` ile kaldırılır. Bu işlem ilk hatadan sonra oluşanlar dahil tüm bağlantıları temizler, hesap seçmez veya devam ettirmez ve boş listede de çalışır. Bekleyen sıfırlama varken silme `retryAffinityReset=true` gönderir; kayıt hatası 503 `affinity_reset_not_persisted`, `deletionCommitted: true` ve `retryable: true` döndürür. Hesap zaten silinmiştir: silmeyi değil yalnızca sıfırlamayı yeniden deneyin. Normal silme kalan hesapların bağlantılarını korur. İşlem kayıtlı Anthropic OAuth örnekleriyle sınırlıdır ve mevcut yönetim kimlik doğrulaması ile kaynak kontrollerini korur.

Kimlik bilgisi listesi yanıtları kasıtlı olarak maskelenir. OAuth erişim
belirteçleri ve eksiksiz sağlayıcı API anahtarları kontrol paneli istemcilerine
döndürülmez.

#### Anthropic OAuth: `pause` / `resume`

CLI komutu Anthropic OAuth hesabını id veya benzersiz takma ad ile duraklatır ya da sürdürür. Önce tam eşleşme, ardından büyük/küçük harf duyarsız eşleşme aranır. CLI ve kontrol paneli aynı `PUT /api/oauth/accounts/pause` uç noktasına `{ provider: "anthropic", accountId, paused }` gönderir. `paused` hesapta saklanır ve `GET /api/oauth/accounts` yanıtında gösterilir. Proaktif havuz kapalı olsa bile duraklatılan hesap seçimden, oturum bağlarından ve 429 sonrası adaylardan çıkarılır. Tüm hesaplar duraklatılmışsa biri sürdürülene kadar istekler 403 döndürür. Önceden gönderilmiş istekler devam eder; kimlik bilgileri ve sağlık durumu korunur. Duraklatma yeniden başlatma ve yeniden girişten sonra da sürer, hesap silinince kaldırılır. Hesaba özel eşikler bu işleme dahil değildir.

### Sağlayıcılar

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET /api/providers` | Maskelenmiş sağlayıcı yapılandırmasını ve keşif durumunu listeleyin | — |
| `POST /api/providers` | Doğrulanmış bir sağlayıcı ekleyin veya değiştirin ve isteğe bağlı olarak onu varsayılan yapın | 400 geçersiz/tehlikeli hedef veya yapılandırma; 409 ad alanı çakışması |
| `PATCH /api/providers?name=...` | İzin verilen sağlayıcı alanlarını (birleştirilmiş bir `headers` bloğu dahil), etkin/varsayılan durumunu veya OpenAI hesap modunu güncelleyin | 400 geçersiz alan veya geçiş; 404 bilinmeyen sağlayıcı |
| `DELETE /api/providers?name=...` | Mümkün olduğunda varsayılanı yeniden atayarak bir sağlayıcıyı silin | 404 bilinmeyen sağlayıcı; 409 `last_provider`; 409 `provider_has_dependent_combos` |
| `POST /api/providers/test?name=...` | Sınırlı bir canlı sağlayıcı bağlantı/model keşif probu gerçekleştirin | 404 bilinmeyen sağlayıcı; arızalar normalde `ok: false` kanıtı olarak döndürülür |
| `GET /api/provider-quotas` | Sağlayıcı kota raporlarını okuyun; `refresh=1` yenilemeye zorlar | — |
| `GET, PUT /api/provider-context-caps` | Küresel, tüm sağlayıcılar veya tek sağlayıcı bağlam sınırlarını okuyun veya güncelleyin | 400 geçersiz istek; 404 bilinmeyen sağlayıcı |
| `GET /api/provider-presets` | Çalışma zamanı kayıt defterinden türetilen GUI sağlayıcı önayarlarını döndürün | — |

Bağlam sınırı yanıtı `caps` (etkin sınırlar) ve `values` (devre dışıyken de saklanan son seçimler)
alanlarını içerir. Sağlayıcının sınırını `value` olmadan etkinleştirmek seçimini geri yükler;
ilk etkinleştirmede genel `contextCapValue` kullanılır. Bu kural OpenAI için de geçerlidir:
anahtar özel bir 922k modu seçmez. Etkin sınır tüm yerel pencereleri sınırlar; uzun bağlamı
destekleyen modeller yalnızca kendi desteklenen üst sınırlarına kadar genişletilebilir.
`{ "value": 600000, "setAll": true }`, genel değeri ve yalnızca etkin sınırları günceller.
Sınırı kapalı olan sağlayıcılar, daha sonra yeniden etkinleştirildiğinde kullanılacak seçimlerini korur.
`value` olmadan `{ "setAll": true }`, yapılandırılmış tüm sağlayıcıların sınırlarını geçerli genel
değerle etkinleştirir ve saklanan seçimlerini değiştirir. Devre dışı bırakmak seçimi silmez;
yeniden yüklemeden sonra da saklar, ancak bir sınır olarak uygulamaz.

`provider_has_dependent_combos` bir güvenlik engelidir: sağlayıcılarını silmeden
önce bağımlı komboları kaldırın veya düzenleyin.

### Kenar çubuğu ve rızaya bağlı eylemler

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET /api/github/star` | Kullanıcının `gh` oturumu aracılığıyla depo yıldız durumunu okuyun | Duruma özgü sabit sonuç kodları |
| `POST /api/github/star` | Depoyu yalnızca kimliği doğrulanmış bir insan eyleminden yıldızlayın | Kontrol paneli oturumu kanıtı olmayan ajan odaklı arayanlar için 403 `agent_consent_required` |
| `GET /api/update/badge` | Kayıt sorgusu yapmadan önbellekteki paket rozetini oku; önbellek yoksa, kanal farklıysa veya 40 saatten eskiyse `unknown: true` döndür. `surface=desktop&session=<id>` yalnızca belirtilen masaüstü uygulaması oturumunu okur. | 400 geçersiz surface; eksik veya süresi dolmuş masaüstü oturumu `unknown: true` döndürür |
| `POST /api/update/desktop-snapshot` | Masaüstü kabuğu, Tauri güncelleyicisinin görüntü durumunu bağlı proxy istemcisi üzerinden yayımlar | `Origin` üstbilgisi varsa veya ham `admin-token` principal yoksa 403; geçersiz alanlarda 400; 1 KiB üzerinde 413 |

Masaüstü snapshot geçici görüntü durumudur, kurulum isteği değildir. Proxy bellekte en fazla 32 oturum tutar ve bir oturumu son heartbeat sonrasında 180 saniyede sona erdirir. surface=desktop olmayan normal tarayıcı paket rozetini okumaya devam eder.

Proxy, uygun paket kurulumunda başlangıçtan sonra önbellek eksikse veya 20 saatten eskiyse denetim yapar; ardından tazeliği saat başı kontrol eder. `OCX_DISABLE_UPDATE_CHECK=1` yalnızca otomatik denetimleri kapatır. Açıkça yapılan denetim ve çalıştırma istekleri kullanılabilir.

:::caution
Yönetim kimlik doğrulaması proxy'ye erişimi kanıtlar; kullanıcının kimliğini
harcama rızasını kanıtlamaz. Bir ajan `agent_consent_required` etrafından
dolaşmamalıdır. Depoya yıldız verip vermeyeceğini kullanıcı seçmelidir.
:::

### Sistem yaşam döngüsü

`POST /api/system/restart`, gövde yoksa veya `{}` ise varsayılan 60 saniyelik boşaltma süresini korur. Bir yönetim oturumu veya yönetici token'ı, `{"drainGraceMs":2000}` ile daha kısa süreyi açıkça seçebilir. Değer 1 ile 60000 milisaniye arasında bir tam sayı olmalıdır. Geçersiz gövde veya değer, yeniden başlatmayı başlatmadan 400 döndürür; hedef sürece bağlı yerel yeniden başlatma capability'si bu seçeneğe izin vermez (403). Yanıttaki `drainTimeoutMs`, ilk kabul edilen süreyi bildirir; tekrarlanan çağrılar mevcut süreyi veya son tarihi değiştirmez. Yanıt gönderme gecikmesi bu süreye dahildir; temizleme ve yeni sürecin hazır olması için ayrı 60 ve 70 saniyelik bütçeler korunur. Kesilen bir istek zaten yürütülmüş olabilir: yeniden göndermeden önce sonucunu kontrol edin. Otomatik yeniden gönderme eklenmez.

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET /api/system/memory` | Skaler süreç, yığın (heap), akış, yanıt durumu, denetleyici ve aktif tur metriklerini döndürün | — |
| `POST /api/system/restart` | İstemci enjeksiyonunu kaldırmadan boşaltma duyarlı bir süreç yeniden başlatması başlatın | 202 döndürür; tekrarlanan çağrılar mevcut boşaltmayı bildirir |
| `POST /api/stop` | Servisi durdurun, yerel Codex'i geri yükleyin, yönetilen Grok enjeksiyonunu kaldırın ve proxy'yi boşaltın | 409 servis sahipliği çakışması; çağıran `ocx stop` değilken bir Windows Görev Zamanlayıcı sarmalayıcısı proxy'yi yeniden başlatabiliyorsa 409 `respawnable_service` (hiçbir şey değiştirilmez); kurulu yönetici durmayı reddederse 409; Görev Zamanlayıcı durumu okunamıyorsa 409 `service_state_unknown` (hiçbir şey değiştirilmez; sorguyu onarıp yeniden deneyin) |

### Codex kimlik doğrulama yetkilendirmesi

`GET /api/settings`, geçerli `codexAccountPickerEnabled` boolean değerini
bildirir. Bu katı boolean'ı içeren bir `PUT`, boş bir haritayı etkinleştirirken
gizlilik açısından güvenli hesap seçicilerini başlatır, devre dışı bırakırken
veya yeniden etkinleştirirken mevcut seçici etiketlerini korur, önce kalıcı hale
getirir ve ardından yalnızca geçerli seçici görünürlüğü değiştiğinde sınırlı bir
katalog yakınsaması talep eder. Başarılı yanıt `catalogRefreshPending` içerir:
`false`, katalog işleminin tamamlandığı (veya yenilemeye gerek olmadığı)
anlamına gelir; `true`, ayarın kaydedildiği ancak katalog yenilemesini yeniden
denemek için `POST /api/sync` kullanılması gerektiği anlamına gelir. Kalıcılık
veya seçici tahsis arızası bellek içi ayarları geri alır ve yakınsamayı
çalıştırmaz.

Kök yönetim dağıtıcısı her `/api/codex-auth/*` isteğini Codex hesap yöneticisine
devreder. Rotaları şunlardır:

| Yöntem ve yol | Amaç | Dikkate değer hatalar |
| --- | --- | --- |
| `GET, POST, DELETE /api/codex-auth/accounts` | Codex hesaplarını listeleyin/yenileyin veya silin. POST devre dışı bırakılmış bir uyumluluk uç noktası olarak tutulur; başarılı DELETE yanıtları `catalogRefreshPending` içerir. | POST her zaman 403 `manual_import_disabled` döndürür; 400 geçersiz DELETE girdisi |
| `PUT /api/codex-auth/accounts/alias` | Bir hesap takma adını ayarlayın veya temizleyin | 400 geçersiz hesap/takma ad |
| `PUT /api/codex-auth/accounts/pause` | Bir hesabı ve aynı kimliğe sahip mevcut ana hesap/havuz kayıtlarını elle duraklatın veya devam ettirin; `affectedAccountIds` döndürür | 400 geçersiz hesap/durum; 404 hesap bulunamadı; 503 ana hesap kimliği kullanımda veya okunamıyor |
| `PUT /api/codex-auth/accounts/pause-exhausted` | Kotası tükenen hesapları duraklatın | Mutasyon kilidi arızaları 503 olur |
| `POST /api/codex-auth/accounts/clear-cooldown` | Bir hesap veya tüm hesaplar için çalışma zamanı soğuma süresini temizleyin | 400 geçersiz kimlik |
| `GET, PUT /api/codex-auth/active` | Aktif hesabı okuyun veya seçin | 400 geçersiz veya eksik hesap; 409 duraklatılmış/eski satır çakışması |
| `PUT /api/codex-auth/auto-switch` | `id` olmadan `{ threshold }` ile genel eşiği, `{ id, threshold }` ile hesaba özel eşiği ayarlayın; `id: '__main__'` Codex Desktop hesabını seçer. `id` belirtilmişken `threshold: null` hesaba özel değeri kaldırır ve genel eşikten kalıtımı geri yükler | 400 geçersiz kimlik/eşik; 404 eksik hesap |
| `PUT, PATCH /api/codex-auth/pool-strategy` | Codex hesap havuzu seçim stratejisini güncelleyin | 400 geçersiz strateji/yapılandırma |
| `PUT /api/codex-auth/failover` | Hesap yük devretme eşiğini ayarlayın | 400 geçersiz eşik |
| `GET /api/codex-auth/quota` | Hesaba göre önbelleğe alınmış kota durumunu okuyun | — |
| `GET /api/codex-auth/reset-credits` | Bir hesap için sıfırlama kredisi uygunluğunu inceleyin | 400 eksik hesap kimliği; yukarı akış durum doğrudan geçişi; 500 arama hatası |
| `POST /api/codex-auth/reset-credits/consume` | Uygun bir sıfırlama kredisini tüketin. İsteğe bağlı `operationId` (UUIDv4) kullanımı işlemi idempotent yapar: aynı kimlik ikinci bir kredi harcamak yerine tek bir kalıcı sonucu yeniden oynatır. Etkin bir pano oturumu gerekir. | 403 `session_required`; 400 eksik hesap kimliği veya geçersiz `operationId`; kimlik başka bir hesaba aitse 409 `identity_mismatch`; yukarı akış durum doğrudan geçişi; 503 `server_busy`, `capacity` veya `unavailable`; 500 tüketme hatası |
| `POST /api/codex-auth/login` | Codex girişini veya yeniden kimlik doğrulamasını başlatın | 400 geçersiz istek; çakışma/meşgul giriş durumları |
| `POST /api/codex-auth/login/code` | Bir Codex giriş akışı için manuel bir kod gönderin | 400 geçersiz akış/kod |
| `POST /api/codex-auth/login/cancel` | Yalnızca `{ "flowId": "..." }` ile belirtilen bekleyen Codex girişini iptal edin | 400 akış kimliği eksik, bilinmiyor veya beklemede değil |
| `GET /api/codex-auth/login-status` | Bir akışı veya hesap giriş durumunu yoklayın. Tamamlanan yeni hesap akışı yalnızca kurtarma gerektiğinde `catalogRefreshPending: true` içerir. | Bilinmeyen akışlar `expired` bildirir; aktif olmayan akış `idle` bildirir |

Yeni bir hesap yapılandırma satırı kaydedilirse ancak kimlik bilgisi kurulumu
tamamlanamazsa, OAuth `login-status`, `code:
"codex_credential_persistence_failed"`, `accountId`, `needsReauth: true` ve
isteğe bağlı `catalogRefreshPending: true` ile `status: "error"` bildirir;
depolama hatası ayrıntıları açığa çıkarılmaz. Hesap satırı kaydedilmiş olarak
kalır: hesap oluşturmayı yeniden denemeden önce yeniden kimlik doğrulaması yapın
veya silin.

Bu yetkilendirilmiş aile altındaki yapılandırma yazıcısı veya kimlik bilgisi
yenileme kilidi zaman aşımları `CONFIG_MUTATION_LOCK_UNAVAILABLE` koduyla HTTP
503 döndürür. İstemciler bu yanıtı kalıcı bir hesap hatası olarak değerlendirmek
yerine kısa süre sonra yeniden denemelidir.

Hesap oluşturma ve silme, katalog yakınsamasından önce kimlik
bilgilerini/yapılandırmayı işler. Başarısız veya ertelenmiş bir katalog denemesi
kalıcı hesap mutasyonunu asla geri almaz ve dahili sağlayıcı, hesap, yol veya
kimlik bilgisi ayrıntılarını asla yansıtmaz; istemciler yalnızca tamamlama
boolean'ını alır. Bir hesabı silmek seçici bağlamasını korur, böylece hesap
yokken tam rotalar kapalı olarak başarısız olur ve bu hesap kimliği tekrar
eklenirse aynı seçici geri yüklenir.

## Bir istemci seçme

Sıradan yönetim için [Web Kontrol Paneli](/tr/guides/web-dashboard/) en güvenli
rehberli iş akışını sağlar. Başsız ana bilgisayarlar ve otomasyon için ilgili
`ocx` komutlarını kullanın: aynı canlı API'yi çağırırlar ve proxy erişilemez
olduğunda veya işlem başarısız olduğunda sıfır olmayan bir sonuç döndürürler.
Doğrudan HTTP, yukarıdaki tam uç nokta sözleşmelerine ihtiyaç duyan
entegrasyonlar için en yararlıdır.

## Uzak oturumlar ve veri anahtarı döndürme

`POST /api/keys/rotate {id}` on dakikalık geçişi başlatır ve yeni sırrı yalnızca bir kez döndürür. `POST /api/keys/rotate/commit {id,rotationId}` onaylar, `DELETE /api/keys/rotate {id,rotationId}` iptal eder. Yönetim kimlik doğrulaması gerekir; veri anahtarı bunları çağıramaz. `POST /api/session/logout` mevcut `gui-session`, eşleşen Origin ve CSRF ister. Admin token 403 alır ve onay oturumu oluşturamaz.

## Anthropic hesap kullanım eşiği

`PUT /api/oauth/accounts/auto-switch`

Anthropic OAuth örnekleri ve Google Antigravity dahil genel OAuth sağlayıcıları; `{ provider, accountId, threshold }` 0–100 tam sayısı veya devralmak için null kabul eder. Eşiğin eksik olması hatadır; API anahtarlı ve desteklenmeyen sağlayıcılar 400 ile reddedilir. Kaydedilen geçersiz kılma yeniden başlatma ve yeniden girişte korunur, hesapla birlikte silinir. Genel havuzlar `providers.<name>.oauthAccountFailover.autoSwitchThreshold` (varsayılan 80), Anthropic örnekleri kendi `anthropicAccountPool.autoSwitchThreshold` (varsayılan 80) değerini devralır. Genel havuzlarda açık pozitif sağlayıcı eşiği veya herhangi bir hesap geçersiz kılması `pool.kernel` ya da strateji gerektirmeden üst sınırı etkinleştirir; sağlayıcının açık `enabled: false` ayarı proaktif tercihi yine reddeder.

DTO: `autoSwitchThresholdOverride` (tam sayı/null), `autoSwitchThreshold` (havuz varsayılanı), `effectiveAutoSwitchThreshold`. 0 yalnızca kullanıma dayalı geçişi kapatır; duraklatma ve 429 kurtarması sürer.

HTTP: 400 invalid/unsupported; 404 missing account; `oauth_mutation_busy` on lock contention.

### Forced Claude Code subagent model

The Subagents page offers **Force all subagents onto one model**, off by default. Select an exposed roster-style id, such as `combo/tev-auto`, then enable the switch. The roster is offered first; unavailable saved roster entries cannot be force targets.

`ocx agent subagents force combo/tev-auto` sets `claudeCode.subagentModelForce`; `ocx agent subagents force -` clears it. `ocx agent status` reports the setting. `GET /api/subagent-models` returns `force`, `forceAvailable`, and `forceStatus`; `PUT` accepts `{ "force": "combo/tev-auto" }` or `{ "force": null }` without changing the roster. Omitting `force` leaves it unchanged. Invalid or unexposed targets are rejected on write; stale targets are reported and skipped at launch.

This takes effect on the **next routed `ocx claude` launch**, injecting `CLAUDE_CODE_SUBAGENT_MODEL` as an explicit proxy alias (with `[1m]` only for an authoritative million-token window; native Claude targets use a reversible native alias) and `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1`. Each nonempty shell-exported variable independently wins. Native launches inject neither variable; plain `claude` is not affected. No plugin files or `settings.json` are modified by this setting.

Claude Code **2.1.257 or newer** is required for FORCE. Plugin and built-in agents (including Explore/Plan) and per-call model arguments are overridden. Forks and subagent skills with `model: inherit` keep the main conversation model. The main loop and Haiku/small-fast sidecars are unaffected. Existing roster files remain available.

The dashboard warns about old or unknown CLI versions, unavailable targets, and either variable already present in `settings.json` → `env` (which overrides launch env). Detection is read-only and server-local: it cannot inspect another launch shell, another machine, or project-local settings. An unknown result is not proof of force support.
