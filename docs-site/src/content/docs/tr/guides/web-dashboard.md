---
title: Web Kontrol Paneli
description: Proxy sağlığı, sağlayıcılar, modeller, yetkilendirme rehberliği, kimlik doğrulama havuzları, kullanım ve günlükler için opencodex GUI'si.
---

opencodex, proxy'den sunulan yerel bir web kontrol paneli (`gui/` altında bir
Vite/React uygulaması) ile birlikte gelir. Sağlayıcıları, Codex/ChatGPT
hesaplarını, katalog modellerini, sidecar'ları, alt ajan ayarlarını ve istek
trafiğini yönetmenin en kısa yoludur.

## Açma

```bash
ocx gui
```

Bu komut tarayıcınızda çalışan proxy'nin adresini açar: varsayılan olarak `http://127.0.0.1:<port>`,
IPv6 loopback adresi `::1` için ise `http://[::1]:<port>`. Bu adresler, yerel tarayıcı eşleştirmesi için
gereken yapılandırılmış origin'i korur. Hub'da yönetim ingress'i etkinse `http://127.0.0.1:<yönetim portu>`
adresini açar. Gerekirse önce proxy otomatik olarak başlatılır. Geliştirme sırasında GUI geliştirme
sunucusunu çalışan bir proxy'ye karşı ayrı olarak çalıştırabilirsiniz:

```bash
ocx start
```

Proxy bu terminalde çalışmaya devam etsin. İkinci bir terminalde GUI geliştirme sunucusunu başlatın:

```bash
bun run dev:gui
```

## Oturum Açma

Varsayılan geri döngü bağlantısında (`localhost` / `127.0.0.1`) kontrol paneli
asla bir belirteç istemez: proxy sunulan sayfaya kısa ömürlü GUI oturumları
basar ve süreleri dolduğunda veya proxy yeniden başladığında bunları sessizce
yeniler. Yalnızca geri döngü olmayan bir ana bilgisayar adına bağlı bir kontrol
paneli yönetici belirtecini (`OPENCODEX_ADMIN_AUTH_TOKEN` veya otomatik olarak
oluşturulan `~/.opencodex/admin-api-token` dosyası) gerektirir.

Uzak bir kontrol panelinin bu kimlik bilgisine ihtiyacı olduğunda, bir tarayıcı
şifre yöneticisinin onu kaydetmeyi ve otomatik doldurmayı teklif edebilmesi için
standart bir şifre formu sunar. Kontrol panelinin kendisi belirteci yine de
yalnızca bellekte tutar ve `localStorage` veya `sessionStorage`'a yazmaz;
kaydedilip kaydedilmeyeceği tamamen tarayıcının veya şifre yöneticisinin
kararıdır.

**Bu cihazı hatırla** varsayılan olarak kapalıdır. Doğrudan HTTPS panelinde (veya yerel loopback üzerinden) yönetici belirteci, sunucunun verdiği HttpOnly, SameSite=Strict cihaz çerezi ve bu sitenin localStorage alanında saklanan ayrı bir cihaz kanıtıyla değiştirilir. HTTPS çerezi Secure ve ana makineyle sınırlıdır. Çerez de kanıt da yönetici belirteci değildir; hiçbiri tek başına çalışmaz. Aynı ana makine adının portları çerezleri paylaşır; origin kapsamındaki kanıt, hatırlanan cihazı bu panelin origin’ine bağlar. Yine de ayrı bir ana makine adı tercih edin. Yönetici belirteci localStorage veya sessionStorage içine yazılmaz. Tarayıcı depolaması kullanılamıyorsa veya kanıt kaydedilemiyorsa Hatırla işlemi kullanılamadığını bildirir. TLS'i sonlandıran bir ters proxy arkasındaki bağımsız bir panelde OpenCodex düz bir HTTP isteği görür ve bu adres için Hatırla'yı reddeder; oturum açma penceresi bunu açıklar ve seçeneği kapatır, Hatırla olmadan oturum açmak çalışmaya devam eder. Güvenilen bir Hub yönetim dinleyicisi istisnadır ve cihazları hatırlamaya devam edebilir. İstisna: bağımsız modda `dashboardTrustedProxy` ayarı, hatırlamayı bu tek proxy üzerinden de mümkün kılar (tam HTTPS origin, proxy IP adresleri ve güvenilen başlıklar belirtilir; ayrıntılar için kılavuzun İngilizce sürümündeki "Remember behind a reverse proxy" bölümüne bakın).

Özel dashboard-sessions.json çerezin, kanıtın, yönetici kimlik bilgisinin ve tarayıcı kimliğinin özetlerini, sunucu origin’ini ve sabit 30 günlük süreyi saklar. Safari ana ekran uygulaması yeniden açılınca geçerli cihaz kaydı kısa bir oturumu yeniler. Hatırlanan oturumlar onay gerektiren işlemleri yetkilendiremez: GitHub yıldızı, sıfırlama kredisi tüketimi, istem katmanı düzenlemeleri, Meta Muse girişi, masaüstü uyumluluk değişiklikleri veya kota doğrulaması. Bunlar için yeni bir yerel veya eşleştirilmiş oturum kullanın. Geçerli oturum buna izin vermiyorsa sıfırlama iletişim kutuları kullanımı devre dışı bırakır ve nedenini belirtir. Tüm arayüzleri (`0.0.0.0` veya `::`) dinleyen bağımsız proxy bu oturumu kendiliğinden başlatmaz. Panoyu `http://127.0.0.1:<port>` adresinde açın (başka bir bilgisayardaysa `ssh -L <port>:127.0.0.1:<port> <server>` üzerinden), o bilgisayardaki bir terminalde `ocx gui pair --origin http://127.0.0.1:<port>` komutunu çalıştırın ve kodu sıfırlama iletişim kutusuna girin. Oturum beş dakika sürer. Loopback dışından gelen bağlantılar reddedilir; yayımlanmış kapsayıcı portu (ana makine ağını kullanın) ve ters proxy üzerinden gelenler de buna dahildir. Loopback olmayan tek bir adrese bağlı proxy bu oturumların hiçbirini veremez; HTTPS eşleştirmesi veya Tailscale girişiyle [hub rolünü](/tr/guides/remote-hub/) kullanın. Paylaşılan bir makinede yalnızca bunun için loopback bağlamasına geçmeyin: loopback bağlaması proxy API anahtarlarını denetlemez, bu yüzden her yerel kullanıcı proxy’yi kullanabilir. Relay, başka origin ve uzak düz HTTP Hatırla seçeneğini desteklemez. Süre dolması, tarayıcı kimliği değişmesi veya belirtecin değiştirilip sunucunun yeniden başlatılması yeniden giriş gerektirir.

Kenar çubuğu veya mobil işlemlerde başarılı **Bu cihazı unut** ya da başarılı çıkış, kaydı ve türetilen tüm oturumları hemen iptal eder ve tarayıcı kanıtını siler. Başarısız çıkışta yeniden deneme için kanıt korunur. Sunucu değişikliği yayımlamadan önce kayıt içeriğini diske eşitler; çökme sonrası dizin girdisinin kalıcılığı mümkün olduğunca sağlanır. Eski belirteç anahtarları okunmadan veya taşınmadan silinir. Yalnızca güvenilir cihazda kullanın; Safari AutoFill özelliğini geri getirmez.

## Kota özeti çubuğu

Başlangıç güvenliği sayfası dışındaki her sayfanın üst kısmında sağlayıcıların kalan kotaları
`OpenAI %31 kaldı` ve `Claude %54 kaldı` gibi tek satırda gösterilir. Özet, sağlayıcı çalışma alanıyla aynı kota
raporlarını okur (`GET /api/provider-quotas`, sekme görünürken 60 saniyede bir) ve hiçbir
zaman yukarı akışta yenilemeye zorlamaz.

- Her etiket, bildirilen pencereler arasında tercih edileni gösterir: önce haftalık, sonra
  aylık, sonra 5 saatlik, sonra sağlayıcı adlı bir pencere veya ön ödemeli krediler.
- Ön ödemeli kredilerin %10'u veya daha azı kaldığında etikette kredi bakiyesi gösterilir.
  Öncelikli normal dönem de kritik düzeydeyse o dönem önceliğini korur.
- Kalan kota %30'a düştüğünde etiket kehribar rengine, %10'a düştüğünde kırmızıya döner.
- Bildirilen tüm pencereleri okuma zamanı ve varsa sıfırlama saatiyle görmek için etiketin
  üzerine gelin veya klavyeyle odaklayın. Dokunmatik ekranda ilk dokunuş bu ayrıntıları gösterir.
- Etikete tıklamak (dokunmatik ekranda ikinci dokunuş) Sağlayıcılar'da o sağlayıcının Hesaplar
  sekmesini açar; hesaplar veya API anahtarları orada yönetilir.
- Çubuk her zaman tek satırdır. Etiketler sığmadığında yatay kaydırın veya iki uçtaki « ve »
  düğmelerini kullanın.
- Proxy, API anahtarıyla yapılan OpenAI, xAI, Groq, Anthropic veya Mistral isteklerinin
  desteklenen yanıtlarındaki verileri anahtara ve modele göre gruplar. Her pencere için
  **kalan / limit** gösterilir. Yalnızca bir değer biliniyorsa sıfır olsa bile etiketiyle
  gösterilir. İki değerin de bilinmediği pencereler atlanır.
- Kota raporu bulunmayan ve API anahtarı için kalan miktarı da limiti de bilinmeyen
  sağlayıcılar gösterilmez. Gösterilecek sağlayıcı yoksa çubuk gizlenir.
- Sağ kenar, kontrol panelinin raporları en son ne zaman okuduğunu gösterir. Son okuma
  başarısız olduğunda ve önceki değer hâlâ gösterildiğinde amber renge döner.

## Neler yapabilirsiniz

| Alan | Ne yapar |
| --- | --- |
| **Kontrol paneli özeti** | Çoklu ajan modu, çevrimiçi durum, sürüm, çalışma süresi, sağlayıcı sayısı, 30 günlük token toplamı, aktif sağlayıcılar ve kullanılabilir yerel/yönlendirilen modeller. |
| **Alt ajan yetkilendirmesi** | OpenCodex yetkilendirme rehberliği ve ayrı yerel varsayılan katılımı tarafından paylaşılan yerel veya yönlendirilen bir model ve isteğe bağlı akıl yürütme çabası seçin. Bu, proxy tarafında spawn başına bir yönlendirici değildir; aşağıya bakın. |
| **Sidecar'lar** | Web arama modelini ve çabasını artı vizyon açıklama modelini seçin. Değişiklikler bir sonraki istekte geçerli olur. |
| **Bakım** | Codex model kataloğunu yeniden senkronize edin, projeye özel yapılandırma atlama uyarılarını inceleyin, en son veya önizleme sürümünü kontrol edin ve isteğe bağlı proxy yeniden başlatmasıyla bir güncelleme çalıştırın. Masaüstü kabuğunda güncelleme öğesi, paket güncelleyicisini çalıştırmak yerine yerel uygulama güncelleme sayfasını açar. |
| **Başlangıç güvenliği** | Ayrı servis ve başlatıcı dolgu sağlığı artı tam onarım komutlarıyla enjekte edilen Codex yönlendirmesinin yeniden başlatmada hayatta kalıp kalmadığını gösterin. |
| **Windows sistem tepsisi** | Tek tıklamayla proxy başlatma, durdurma, yeniden başlatma, kontrol paneli erişimi ve durum için kullanıcı başına bir oturum açma tepsisi yükleyin. Tepsi bir kontrolördür, bir proxy yeniden başlatma servisi değildir. |
| **Codex otomatik başlatma** | Zaten kurulu bir Codex başlatıcı dolgusunun `ocx ensure` çalıştırmasına izin verin. Bu anahtar bir dolgu veya arka plan servisi kurmaz. |
| **Telemetri** | **Proxy ayrıntıları** (`#proxy-telemetry`) altında **Anonim kullanım istatistiklerini paylaş** anahtarını değiştirin ve **JSON önizlemesi** görünümünü inceleyin. Onay açılır penceresi yalnızca **Devam** tıklandığında (`PUT /api/telemetry`) seçimi kaydeder; kapatılması hiçbir şey kaydetmez. Bkz. [Telemetri ve Gizlilik](/tr/guides/telemetry/). |
| **Sağlayıcılar** | Sağlayıcıları ekleyin, düzenleyin, varsayılanı ayarlayın (yalnızca etkin sağlayıcılar), etkinleştirin/devre dışı bırakın ve kaldırın; desteklendiğinde OAuth hesap havuzlarını ve API anahtarı havuzlarını yönetin. Geçerli varsayılanı kaldırmak, bir tane varsa kalan ilk etkin sağlayıcıya geçer; aksi takdirde silme reddedilir ve geçerli varsayılan tutulur. Sağlayıcı Ayarları, eksik, yavaş veya aşırı büyük `/models` kataloglarına sahip uç noktalar için canlı model keşfini devre dışı bırakabilir. Claude (Anthropic) OAuth havuzları için oturum açmış her hesap kendi 5 saatlik ve haftalık hız sınırı çubuklarını gösterir (kullanım kimlik bilgisi başınadır); başarısız bir araştırma bilinen son çubukları tutar ve bir sonraki başarılı yenilemeye kadar bunları kullanılamaz olarak işaretler. |
| **Sağlayıcı ekle** | Hesap girişi, API anahtarı hizmetleri, yerel sunucular veya özel bir uç nokta için kayıt defteri destekli önayarları arayın. |
| **Codex Auth** | ChatGPT/Codex havuz hesapları ekleyin, sonraki oturum hesabını seçin, 5 saatlik / haftalık / 30 günlük kotaları yenileyin, kota otomatik geçişini etkinleştirin veya devre dışı bırakın, %1–100 eşiğini ayarlayın ve geçici arıza yük devretmesini yapılandırın. |
| **Alt Ajanlar** | `spawn_agent` geçersiz kılma listesinde en fazla 16 yalın yerel veya ad alanlı yönlendirilen modeli öne çıkarın. |
| **Modeller** | Yerel GPT ve yönlendirilen modelleri açıp kapatın, sağlayıcı izin listelerini ve bağlam sınırlarını ayarlayın, v1/base/v2'yi seçin ve v2 iş parçacığı sınırını yapılandırın. Sayfa hub'a kaydedilen kataloğu, bu istemcinin getirdiği kataloğu ve çalışan bir istemcideki etkinleştirmeyi ayrı durumlar olarak gösterir. Getirme zamanı en son hub kaydının alındığını kanıtlamaz; çalışma zamanı etkinleştirmesi doğrulanmamış olarak gösterilir. Yapılandırılmış sağlayıcılar, keşif kapalı olduğunda veya hiçbir satır döndürmediğinde sıfır modelli gruplar olarak görünür kalır. |
| **Günlükler** | Belirteçler, talep edilen çaba ve (varsa) etkili giden çaba, çözümlenen model, sağlayıcı, durum, istek kimliği, süre ve hata ayrıntılarıyla son istekleri otomatik yenileyin. Ayrıntı görünümü, adaptör bir tane yaydığında tam akıl yürütme hat alanını içerir. Yüklenen Günlükler halkası için toplam belirteçleri ve tahmini liste fiyatı maliyetini görmek üzere donuk görüşme/oturum kimliğine göre (istemci bir tane gönderdiğinde) filtreleyin. |
| **Kullanım / Hata Ayıklama** | Belirteç kullanımı kapsamını ve eğilimlerini inceleyin veya isteğe bağlı sağlayıcı aktarımı ve kullanım çıkarma tanılamalarını etkinleştirin. |
| **Depolama** | Salt okunur CODEX_HOME disk dökümü (oturumlar, arşivler, DB'ler, ekler). İsteğe bağlı arşivlenmiş temizleme: en eski %N'yi önizleyin, ardından `CODEX_HOME/.trash` konumuna karantinaya alın (varsayılan) veya açık bir onay kutusu arkasında kalıcı olarak silin. **Otomatik temizleme politikası** isteğe bağlıdır ve **varsayılan olarak KAPALIDIR** (`storageCleanupPolicy.enabled`); Depolama sayfasında eşik/hedef/zamanlama/mod yapılandırın veya **Şimdi çalıştır (Run now)**'ı tetikleyin. Karantinaya alınan girdiler Depolama sayfasından geri yüklenebilir (JSONL + iş parçacıkları). Aktif oturumlar salt okunur kalır. Codex en yeni/aktif `state_*.sqlite` dosyasını kilitli tuttuğu sürece temizleme ve geri yükleme reddedilir. |
| **Durdur** | Proxy'yi ve kurulu arka plan servisini zarif bir şekilde durdurun, yerel Codex'i geri yükleyin ve çıkın (`POST /api/stop`). Windows'ta Görev Zamanlayıcı arka ucunda panel reddeder ve `ocx stop` çalıştırmanızı ister: görev bittikten sonra sarmalayıcı proxy'yi yeniden başlatabilir ve bu yeniden başlatma penceresini istemci yapılandırmanız geri yüklenmeden önce yalnızca proxy dışında çalışan bir stop doğrulayabilir. Reddedildiğinde hiçbir şey değiştirilmez. |

Kullanım, panel, sağlayıcı çalışma alanı, sağlayıcı kataloğu ve API anahtarı görünümleri, okunabilir kayıt kalmasa bile dışlanan kayıtlar için uyarı gösterir. Sayılar, tarihler ve kullanım sıralamaları yalnızca okunabilir kayıtlara dayanır. Geçmiş eksikse en çok kullanılan model sırası kaydedilmez; başka bir sıra seçin veya yeniden denemeden önce geçmişi onarın.

### Uygulamaya göre kullanım

Usage, geçerli erişim kapsamı içinde **Tüm uygulamalar**, **Tüm cihazlar** ve **30 gün** seçili olarak açılır. Sayfa açıkken uygulama, cihaz veya zaman aralığını daraltabilirsiniz; yeniden açıldığında varsayılanlar geri gelir.

Uygulama başına istek sayısını yükleyen kontrol panellerinde **Orca**, **GOAT** ve **T3 Code** filtreleri, proxy her birini desteklediğini doğruladığında etkinleşir. Eski proxy sürümlerinde bazı filtreler devre dışı kalabilir.

Tüm uygulamalar seçiliyken Models ve Providers bölümlerinden sonra **Uygulamalar** dökümü görünür. Seçilen cihazlar ve dönem için uygulama başına toplam jetonlardaki payı, jeton sayısını, tahmini API liste fiyatı maliyetini, istek sayısını ve kullanımı ölçülen istek sayısını gösterir. Codex CLI, masaüstü ve IDE kullanımı Codex altında birleştirilir. `orca_desktop` olarak tanımlanan istekler uygulama filtresinde, **Uygulamalar** tablosunda ve günlüklerde ayrı bir **Orca** başlığı altında gösterilir. Daha önce **Bilinmeyen** olarak kaydedilen isteklerin sınıflandırması değişmez. İstemci bilgisi olmayan eski kayıtlar **Sınıflandırılmamış** olarak gösterilir; **Bilinmeyen** ve **Diğer** kategorilerinden ayrıdır. Tek bir uygulama seçildiğinde döküm gizlenir. Dökümü sağlamayan proxy için kullanılamadığı belirtilir; boş döküm, raporda uygulama kullanımı olmadığı anlamına gelir.

### İstek günlüklerini filtreleme

İstek ayrıntıları, genel proxy hatası metni yerine kaydedilmiş upstream hata nedenini öncelikli gösterir. Fiziksel gönderim sayısı geçerliyse her zaman gösterilir; eksik veya geçersiz muhasebe bilgisi sıfır yerine **Unavailable** olarak görüntülenir. **Retries**, yalnızca muhasebesi tamamen kesinleşmiş ve tutarlı tek bir deneme kaydı bulunduğunda ilk gönderimden sonraki ek gönderim sayısını gösterir. Birden fazla deneme, çözümlenmemiş veya tutarsız muhasebe ve kayıplı attempt normalizasyonu, uydurma yeniden deneme sayısı yerine retries alanını gizler. Bilinmeyen kalıcı nedenler, ham atıf olmadan durum tabanlı başlığa döner. **Upstream reason**, sınıflandırılmış bir sağlayıcı durumunu (örneğin hız sınırı, kota veya kredinin tükenmesi, bağlam penceresinin aşılması, desteklenmeyen konum, hesap doğrulaması gerekmesi veya modelin kullanılamaması), **Failure detail** ise takılma zaman aşımı veya bayt sınırı gibi proxy tarafından yazılan metni gösterir; yeni satırlar sağlayıcının kendi hata metnini saklamaz. Eski `usage.jsonl` dosyalarında hâlâ bulunabilir, ancak pano okurken bu metni atar.

Logs, uygulama sekmeleri yerine tüm uygulamaların isteklerini birlikte gösterir ve her isteğe yalnızca simge içeren bir istemci rozeti ekler. Tanınan istemciler SVG logolarını, bilinmeyen veya diğer istemciler ise nötr bir soru işareti simgesini kullanır. Uygulama adları görünür metin olmadan ekran okuyuculara sunulmaya devam eder. İstemci bilgisinin olmaması, Codex veya istek hatası anlamına gelmez. Rozet, sağlayıcı ve protokolden bağımsız olarak istemci uygulamasını belirtir; uygulama filtresi değildir.

Filtreler yüklü günlükte yakalanan istekler, sağlayıcı, tam model adı, durum, zaman, hız ve konuşma kimliğini birleştirir. Seçenekler yedek denemeleri de içerir; model eşleşmesi büyük/küçük harfi ve dış boşlukları yok sayar, kısmi adları eşleştirmez. Kaybolan seçenek tüm kayıtlara döner.

Son 15 dakika, saat ve gün pencereleri Logs sekmesinde otomatik yenileme kapalıyken de 30 saniyede bir güncellenir. Hız, tam istek süresindeki saniyelik çıktı jetonudur: 15 altı, 15 dahil 50 altı, en az 50; hız filtresi açıkken ölçülemeyenler dışlanır. Başarı 2xx, hata 4xx/5xx anlamındadır.

Sayaç eşleşen ve yüklü toplam sayıları gösterir; sıfırlama tüm satırları geri getirir. Eşleşme olmaması boş günlükten ayrılır. Yüklü günlüğün dışındaki geçmiş sorgulanmaz.

### Bir bölüme bağlantı verme

Tek bir düzen vardır, bu nedenle yapılandırılacak bir düzen anahtarı yoktur.
Bunun yerine kontrol paneli bölümleri adreslenebilirdir: `#dashboard` Genel
Bakış'ı açar, `#dashboard/providers` ve `#dashboard/models` diğer ikisini açar.
Yeniden Yükle, yer imi ve Geri işlemlerinin tümü bulunduğunuz bölümü korur.
**Sağlayıcılar** adresi, açık olan sağlayıcıyı ve sekmeyi gösterir; örneğin
`#providers?provider=anthropic&tab=accounts`. Sekmeler: `overview`, `models`, `usage`, `accounts`, `settings`.
**Günlükler** `#logs` ve `#logs/debug` ile aynı şekilde çalışır. Daha eski bir
`#providers/workspace` yer imi artık `#providers` üzerine iner.

**Günlükler** ve **Kullanım**'daki maliyet değerleri bildirilen belirteçlerden
hesaplanan API liste fiyatı eşdeğerleridir. Bunlar fatura makbuzları veya gerçek
bir ücret kanıtı değildir; bunun yerine abonelik kullanımı veya sağlayıcı
kredileri geçerli olabilir.

## Model görünürlüğü

**Modeller** anahtarları nihai Codex görünürlüğünü gösterir: yönlendirilen bir
model yalnızca sağlayıcı izin listesi onu içerdiğinde (veya hiçbir izin listesi
ayarlanmadığında) ve devre dışı bırakılmadığında açıktır. Bir modeli açmak her
iki filtreyi de atomik olarak uzlaştırır; **Tümünü aç (All on)** sağlayıcı izin
listesini temizler, böylece yeni keşfedilen modeller de açık olur.

**Tümü** sekmesi (`#models/overall`), tüm sağlayıcıların modellerini katalogla aynı sırada tek bir
listede gösterir; arama kutusu, **Tümü** / **Açık** / **Kapalı** filtresi ve aynı anahtar vardır. İki
sekme aynı durumu okur ve tek bir kayıt kuyruğunu paylaşır; birinde yapılan değişiklik diğerinde hemen görünür.

**Modeller** sayfasından ayrılmadan veya sunucu değiştirmeden önce kayıt sonucunu bekleyin: ayrılırken
kuyrukta bekleyen ve henüz gönderilmemiş değişiklikler atılır.

Sağlayıcının en az bir modelinin fiyatı biliniyorsa **Yalnızca ücretsiz** filtresi görünür. OpenCodex `pricing`, `metadata.pricing` ve `cost.text` alanlarını birlikte değerlendirir. Yalnızca fiyat bilgileri eksiksiz ve tüm ücretleri sıfır olan modelleri gösterir. Önbellek dahil herhangi bir ücret varsa veya fiyat bilgisi eksik ya da bilinmiyorsa model listelenmez. Tek başına `cost.text` yalnızca OpenCode Go için yeterlidir.

### Sağlayıcı çalışma alanında modelleri yönetme

Sağlayıcının **Modeller** sekmesi, kapalı olanlar dahil sağlayıcının tüm modellerini listeler ve her
birinde **Modeller** sayfasındakiyle aynı açma/kapama anahtarı bulunur; iki sayfa aynı durumu okur ve
yazar. Anahtar hemen kaydeder. Bu kayıt ve ardından gelen yeniden okuma bitene kadar diğer anahtarlar,
**Ekle** ve **Sil** bekler; böylece aynı anda tek bir değişiklik sürer ve başka bir sağlayıcı seçmek onu
iptal etmez; ancak bitmeden **Sağlayıcılar** sayfasından ayrılmak isteği iptal edebilir. Kaydedilip
kaydedilmediğini bir sonraki yükleme gösterir. Bir modeli kapatmak yalnızca katalog görünürlüğünü değiştirir; tanımı silmez veya doğrudan
yönlendirme ilkesini değiştirmez. **Modeller bölümünde görünürlüğü yönet**, **Modeller** sayfasını açar.

**Sil**, kayıtlı özel tanımı kaldırır. Alttaki yerel veya canlı keşfedilmiş model yeniden görünebilir;
bu nedenle model sayısı aynı kalabilir.

**Ekle**, özel tanımı kaydeder; mevcut kapalı durumu veya sağlayıcı seçim kurallarını kaldırmaz.
Kaydedilen model kapalı kalabilir; anahtarıyla açın. Kayıt doğrulandıysa katalog yenilemesi başarısız
olsa bile tanım kaydedilmiştir. Yeniden
eklemek yerine yenileme mesajını izleyin. Değişiklik doğrulanamıyorsa tekrar denemeden önce
modellerin durumunu yenileyin.

Sağlayıcının model sayısı, sunucunun döndürdüğü güncel model envanterindeki devre dışı olmayan
benzersiz girdileri, arama ve görüntüleme sınırı uygulanmadan önce sayar. Bu sayı izin listesinin
boyutu veya canlı keşif sayısı değildir; girdinin sağlayıcıdan keşfedildiğini de kanıtlamaz.
Seçim rozetleri ve keşif bilgileri bu sayıdan ayrıdır.

Bu sayı sağlayıcı listesinde görünür. Sağlayıcının **Modeller** sekmesinin başlığı ise toplam içinden
kaç modelin açık olduğunu gösterir: toplam, kapalı modeller dahil listedeki her girdiyi sayar; bir model
**Modeller** sayfasındakiyle aynı kurala göre açıktır: devre dışı değildir ve ayrıca ya Codex'in
yerleşik (native) GPT modelidir, ya sağlayıcısının izin listesi yoktur ya da izin listesi onu içerir.
Ollama gibi yerel sunucu sağlayıcılarının modelleri bu istisnaya girmez.

## Yetkilendirme seçicisi ve spawn yönlendirmesi

Kontrol Panelinin **Alt ajan yetkilendirmesi** seçicisi `injectionModel`'i ve
isteğe bağlı olarak `injectionEffort`'ı saklar. **OpenCodex çoklu ajan
rehberliği**, bu değerleri kullanan yetkilendirme talimatlarını bağımsız olarak
denetler. Uygun v2 turlarında bu rehberlik ana ajana `spawn_agent`'a hangi tam
modeli ve akıl yürütme çabasını ileteceğini söyler; modeli temizlemek saklanan
çabayı da temizler.

Varsayılan olarak kapalı olan **Yerel Codex alt ajan varsayılanları olarak
kullan (Use as native Codex subagent defaults)** anahtarı, OpenCodex aktif Codex
yönlendirmesini yönettiğinde bir sonraki senkronizasyonda/yeniden başlatmada
aynı seçimi Codex'in yerel `[agents]` varsayılanlarına uygular. Harici kullanıcı
tarafından yönetilen sağlayıcı yapılandırmaları dokunulmadan kalır. Bu
varsayılanlar yeni oluşturulan Codex görevlerini etkiler ve kendileri
yetkilendirmeye neden olmaz. Kullanıcıya ait mevcut `[agents]` varsayılanları
üzerine yazılmak yerine korunur, bu nedenle talep edilen varsayılanları geçersiz
kılmaya devam edebilirler.

:::caution
Hiçbir kontrol proxy tarafında modeller arası bir spawn yönlendiricisi değildir.
OpenCodex rehberliği Codex'ten `spawn_agent`'a geçersiz kılmalar iletmesini
ister; yerel `[agents]` varsayılanları yalnızca Codex senkronize edildikten
sonra yeni bir görev oluşturduğunda geçerlidir. Kurallı v1/base/v2 davranışı
için [Alt Ajan Arayüzü](/tr/guides/sub-agent-surface/) sayfasına bakın.
:::

## Remote Hub oturumları, anahtarları ve kullanımı

Pano yönetim düzlemi doğrudan client→hub model trafiğinden ayrıdır. **Rota → API Anahtarları** bekleyen döndürmeyi gösterir, yeni sırrı bir kez görüntüler ve açık onay veya iptal ister. Tarayıcı logout yalnızca mevcut oturumu geçersiz kılar. Bağlı kullanım hub üzerinde `apiKeyId` ile filtrelenir; bağlantı kesilince yerel kayıt kullanılır ve yansıtma yapılmaz.

### Kaydedilmiş bir API anahtarını görüntüleme

Kaydedilmiş bir anahtarın tam değerini göstermek için açık eşleştirme veya güvenilir Tailscale
kimlik doğrulamasıyla oluşturulmuş bir pano oturumu gerekir. Otomatik yerel oturum maskelenmiş
listeyi okuyabilir, ancak kaydedilmiş değerleri gösteremez. Yönetici belirteci de yalnızca oturumlara
izin verilen bu işlemi çağıramaz. Mevcut Remote Hub eşleştirme akışını veya varsa güvenilir Tailscale girişini kullanın.

Yerel eşleştirme formu yalnızca HTTP üzerinden doğrudan `127.0.0.1` veya `[::1]` IP adresinde açılmış,
aynı origin'e sahip bağımsız panoda sunulur. Origin, sunucunun yapılandırılmış geri döngü IP bağlama
adresine uymalı veya sunucu tüm arayüzleri dinliyorsa sunucunun portunu kullanmalıdır. `localhost` veya bir takma adres kullanıyorsanız sunucunun bağlama adresini kontrol edin:
`127.0.0.1` için `http://127.0.0.1:<port>`, `::1` için `http://[::1]:<port>` adresinde yeniden açıp
eşleştirin. hostname değeri `localhost` olan sunucuda uygun bir yerel eşleştirme origin'i yoktur.
Pano, takma adresli URL'den gerçek bağlama adresini belirleyemediği için başka bir URL önermeden genel ret açıklamasını gösterir.

Eşleştirmeden sonra değeri istemek için anahtara yeniden tıklayın. Eşleştirme tek başına anahtarı göstermez.
Paylaşılan oturum temizlendiğinde veya değiştirildiğinde, eşleştirme başladığında, panelden ayrıldığınızda,
tarayıcı sekmesi ya da masaüstü penceresi gizlendiğinde veya sunucu değiştiğinde gösterilen değerler ve
kopyalama durumu temizlenir. Bir kez gösterilen yeni ve yedek anahtar değerleri de temizlenir.
Yetkili oturumun süresi dolarsa veya iptal edilirse yeniden eşleştirin.

Spawn geçersiz kılma garantisi **yerleşik** v2 rehberlik metni için geçerlidir.
Özel bir `injectionPrompt` bu metnin yerini tamamen alır ve `{{model}}` ve
`{{effort}}` yer tutucularını (ve isteğe bağlı olarak `{{roster}}`) içermelidir,
aksi takdirde bu değerler enjekte edilen rehberlikte görünmez.

Seçici, etkinleştirilmiş yerel ve yönlendirilen modellerin yanı sıra küresel
Codex çaba merdivenini sunar. API seçilen çabayı küresel olarak doğrular; Codex
yine de hedef katalog girdisine karşı bir spawn çabasını doğrular.

## Codex Auth ve hesap havuzları

**Codex Auth** sayfası yerel ChatGPT/Codex rotasını yönetir.

Her hesabın 5 saatlik ve haftalık çubukları kalan kotayı gösterir. Sıfırlamadan sonra
çubuk tamamen doludur ve `%100 kaldı` yazar. Kullanım arttıkça çubuk kısalır ve
`%0 kaldı` yazdığında tamamen boşalır. Sıfırlama zamanı ayrıca gösterilir. Sağlayıcının
**Genel Bakış** ve **Kullanım** sekmeleri ile kota özeti çubuğu da kalan yüzdeyi gösterir.

Pool modu ana ve eklenen Codex hesapları arasında seçim yapar; Direct yalnızca
arayan/ana girişi kullanır. Devam eden istekler yakalanan kimlik bilgilerini
korur ve bir 401/403 yeniden kimlik doğrulaması veya 429 soğuma süresi bağlılığı
temizleyebilir ve başka bir uygun Pool hesabına dönebilir. Bu, `openai-apikey`
ve diğer sağlayıcılardan ayrıdır.

- Manuel olarak bir hesap seçmek hemen uygulanır: zaten bağlı olan bir iş
  parçacığı bir sonraki isteğinde ona geçer ve yalnızca devam eden istekler
  yakaladıkları hesabı tutar. Manuel bir seçim de sabitlenir: kart bir
  **PINNED** rozeti gösterir ve boşaltılana, başka bir hesap seçene kadar veya
  herhangi bir hesabın seçim sırasını değiştirene kadar daha yüksek bir seçim
  sırası bu hesabı öncelikleyemez.
  Rozete yeniden tıklamak sabitlemeyi kaldırmak için onay ister. Onay seçim bilgisini temizler;
  bağlı iş parçacıkları mevcut hesaplarını korur, yeni veya bağlanmamış istekler yeniden seçim
  sırasını ve eşikleri izler.
  Onay açıkken sabitlenen hesap değişirse bu onay yeni sabitlemeyi kaldıramaz. İşlem reddedilirse veya sonuç belirsizse hesap görünümü yenilenir; yeniden onaylamadan önce mevcut seçimi kontrol edin.
- Her hesap kartı bir **Seçim sırası (Selection order)** kontrolü taşır (İlk,
  Daha Önce, Normal, Daha Sonra, Son). Daha yüksek sıra önce kullanılır ve havuz
  ancak üzerindeki her hesap boşaldığında veya kullanılamaz olduğunda daha düşük
  bir sıraya düşer. Değişen bir sıra bir sonraki bağımsız istekten itibaren
  geçerlidir ve zaten bağlı olan bir iş parçacığını asla taşımaz. Codex Desktop
  (ana) hesabı diğerleri gibi sıralanır, böylece **Son** olarak ayarlanabilir ve
  yedek olarak tutulabilir. Bu beş önayarın dışındaki `ocx account priority`'den
  ayarlanan bir sıra kartta görünür ve seçilebilir kalır.
- İş parçacığı bağlılığı istek başına dalgalanmayı önler. `pool.cacheAffinity`
  varsayılan olarak açıkken uzun süredir çalışan bir iş parçacığı, kullanım eşiğe
  ulaştı diye yeniden bağlanmaz; hesap tükenene veya hizmet veremez hale gelene
  kadar kalır ve o zaman yalnızca kullanımı kesin olarak daha düşük ve gerçek kota
  payı olan bir hesaba geçer. Bayrağı kapatınca, kesinlikle daha düşük kullanımlı
  uygun bir hesap varsa eşik yeniden bağlaması geri gelir.
- Yeni oturumlar en düşük kullanımlı uygun hesabı seçebilir. Ücretli planlar
  bilinen en sıcak 5 saatlik, haftalık veya 30 günlük pencereyi puanlar;
  Go/Ücretsiz planlar yalnızca 30 günlük pencereyi kullanır.
- WHAM `limit_window_seconds` sağladığında Codex Auth, her birincil pencerenin
  haftalık olduğunu varsaymak yerine en az 28 günlük birincil pencereyi 30 gün
  olarak sınıflandırır. Süresi olmayan yanıtlar eski haftalık yorumu korur.
- **Kotaları yenile (Refresh quotas)**, yönlendirmenin ve hesap kartlarının aynı
  değerleri kullanması için hesap kullanımını hemen yeniden okur.
- Havuz isteği günlükleri `p3fa91c` gibi donuk etiketler kullanır, asla hesap
  e-postalarını kullanmaz.
- Her hesap kartı ayrıca bu kararlı günlük etiketini, gözlemlenen 30 günlük
  belirteç toplamını, geçerli olarak yapılandırılmış görüntüleme
  fiyatlandırmasını kullanan yaklaşık bir API eşdeğeri maliyeti ve ölçülen
  kullanıma sahip denemelerin oranını gösterir. Aktif kullanıcı `modelCosts`
  katmanları paketlenmiş doğrulanmış katalog ve fiyat geri dönüşlerine göre
  önceliklidir ve geçmiş kullanım özet okunduğunda aktif olan fiyatlandırmadan
  yeniden tahmin edilir. Maliyet mutabakat için bir tahmindir, bir ChatGPT
  Plus/Pro abonelik faturası değildir. Açık atıftan önceki geçmiş yalın `openai`
  satırları geçerli ana hesaba atanmak yerine belirsiz kalır.
- **Model seçicisinden belirli bir Codex hesabını hedefleme** açık bir
  katılımdır. Etkinleştirildiğinde sıradan desteklenen GPT seçici satırları
  genel hesap seçicisi başına bir girdiyle değiştirilir. Birini seçmek o
  görüşmeyi eşlenen hesaba kilitler: dönmez, geri dönmez veya aktif Havuz
  hesabını değiştirmez. Yerleşik Codex App girişinin kendi seçicisi vardır;
  oluşturulan haritalar normalde `main` kullanır, gerektiğinde `main-2` gibi
  çakışma güvenli bir sonek kullanır. Eklenen hesaplar kararlı, gizlilik
  açısından güvenli etiketler alır ve mevcut özel seçici etiketleri korunur.
  Mevcut görüşmeler ve kaydedilen model seçimleri yönlendirmeye devam eder.
  Ayarı kapatmak hesapları, seçicileri veya tam rotaları silmeden oluşturulan
  seçici girdilerini gizler. Düz GPT model kimlikleri yapılandırılmış Havuz veya
  Direct davranışını kullanmaya devam eder.
- Hesap ekleme, kaldırma ve seçici ayarı değişiklikleri model kataloğu
  yenilenmeden önce kaydedilir. Bu sınırlı yenileme tamamlanamazsa kontrol
  paneli sarı renkli bir kurtarma ile başarı bildirimi gösterir; yeniden denemek
  için `ocx sync` çalıştırın. Hesabın veya ayarın kendisi kaydedilmiş olarak
  kalır.

Pool modunda sağlayıcılar genel bakışı, havuzda kalan kapasitenin ağırlıklı tahminini,
etkin hesabın kalan kotasını ve bir sonraki kapasite yenilenmesini gösterir.
Tahmin yalnızca bilgi amaçlıdır. Görünür alanlar, eksik kapsam
anlamı ve yönlendirme sınırı için [Sağlayıcılar genel bakış havuz
kapasitesi](/tr/guides/providers/#sağlayıcılar-genel-bakış-havuz-kapasitesi)
bölümüne bakın.

## Hesaplar ve limitler · Çoklu kimlik doğrulama

- **Diğer sağlayıcı limitleri**, Claude gibi birden fazla hesabı olan sağlayıcılarda her hesabın limitlerini, sıfırlanma zamanını ve durumunu gösterir. Hesap takma adıyla, takma adı yoksa maskelenmiş e-postasıyla, e-posta da yoksa kısa bir hesap kimliğiyle görünür. **Hesap yönetimini aç**, o sağlayıcının **Hesaplar** sekmesini açar.
- Hesabın **Daha fazla işlem göster** menüsünden **Kalan dahil kotayı kullan** seçeneğini açarak geçiş eşiğinden sonra da hesabı kullanabilirsiniz. Ücretli kredi ayarları değişmez. Codex Desktop’ın yerleşik oturum açma yuvasında ana kota kilidi de atlanır. Hesap değiştirseniz bile ayar geçerlidir.
- **Gelişmiş ayarlar** altında **Oturum açılan hesabın kotasını koru** yeni oturumlarda diğer hesaplara öncelik verir. Yedek istekler ve belirli bir hesaba yönlendirilen istekler yine bu kotayı kullanabilir. Mevcut oturum bağları korunur.
- Sonraki istek için bağları ve eşleşen sabitlemeyi kaldırmak üzere **Mevcut bağlantıları kaldır** işlemini ayrıca onaylayın. Önizleme değişebilir. Gönderim anındaki masaüstü hesabı, bağlı hesaplar ve sabitleme esas alınır. Ayarı kapatmak bunları geri getirmez.
- Duraklatılan Codex havuzu hesapları ve desteklenen Anthropic OAuth hesapları için **Sağlıklıysa devam et** kullanılabilir. Güncel kullanım doğrulanamazsa hesabın neden duraklatılmış kaldığı gösterilir. Elle **Devam Ettir** seçeneği de vardır.
- Kayıtlı hesabın **Daha fazla işlem göster** menüsünde **Kota geçmişi** veya havuzun altında **Havuz pencereleri** seçeneğini açın. Önbellekteki veriler açılışta yüklenir ve kota harcanmaz. Beş saatlik pencereleri karşılaştırmak etkinleştirme planlamaz.

## Yıldız vermek ajanın değil sizin kararınızdır

Kenar çubuğunun yıldız düğmesi — ve etkileşimli bir terminalde `ocx start`'ın
sorduğu tek seferlik soru — **kendi `gh` girişinizden** geçer. opencodex hiçbir
GitHub belirteci tutmaz ve öğrendiği tek şey evet veya hayır cevabınızdır.

Bu GitHub hesabınıza yazdığından, ajan odaklı arayanların sizin adınıza yanıt
vermesine izin verilmek yerine reddedilir:

- `ocx start` ve `ocx service install`, bir ajan veya CI donanımı onları
  çalıştırdığında (`CLAUDECODE`, `CODEX_THREAD_ID`, `CURSOR_TRACE_ID`, `CI` ve
  benzeri) **istemi tamamen atlar**. Tek seferlik işaretçi yazılmadan kalır, bu
  nedenle gerçek istem bir sonraki elle yazılan çalıştırmanızda yine de görünür.
  Ajanın bunun yerine size sorması söylenir — ve geçiştirebileceği yumuşak bir
  kenar notu olarak değil, yanıtlamanız gereken düz bir Evet/Hayır seçeneği
  olarak sorması söylenir. Yanıtlamaya hiç fırsat bulamazsanız ajana
  sessizliğinizi hayır olarak değerlendirmek yerine tekrar sorması söylenir.
- Proxy bir ajan oturumu altında çalıştığında ve isteğin kontrol paneli tarayıcı
  oturumu olmadığında `POST /api/github/star` `code: "agent_consent_required"`
  ile `403` yanıtı verir. Yönetici belirtecine sahip olmak rıza değildir:
  makinenizdeki bir ajan bu dosyayı okuyabilir.
- Kontrol paneli düğmesi normal şekilde çalışmaya devam eder. Gerçek bir tıklama
  aynı kaynaktan oturum kanıtı taşır, bu nedenle proxy'yi bir ajan başlatmış
  olsa bile siz olarak tanınır.
- Hayır demek onu sonlandırır. Hiçbir şey kalıcı hale getirilmez ve daha sonra
  sizi dürtmek için hiçbir model istemine hiçbir şey eklenmez.

## Kontrol paneli proxy ile nasıl konuşur

GUI, proxy'nin JSON yönetim API'si üzerinde ince bir istemcidir. Yararlı uç
noktalar şunları içerir:

| Uç nokta | Amaç |
| --- | --- |
| `GET` / `PUT /api/settings` | Ayarları okuyun veya Codex otomatik başlatmayı, akış/bellek ayarlarını ve hesap hedefli seçici görünürlüğünü güncelleyin. |
| `GET` / `POST /api/github/star` | `gh` kaynaklı yıldız durumunu okuyun veya depoya yıldız verin. POST, bir kontrol paneli oturumu olmayan ajan odaklı arayanlar için `403` `agent_consent_required` ile reddedilir. |
| `GET /api/startup-health` | Sırsız yönlendirme, servis, dolgu ve yeniden başlatma güvenliği tanılamalarını okuyun. |
| `POST /api/startup-action` | Sabit, izin listesine alınmış eylemler aracılığıyla arka plan servisini veya Codex başlatıcı dolgusunu kurun. |
| `GET` / `POST /api/windows-tray` | Windows tepsisi kurulumunu ve görünür süreç durumunu okuyun veya değiştirin. POST `install`, `start`, `stop` veya `uninstall` kabul eder. |
| `POST /api/sync` | Paylaşılan model kataloğunu yeniden oluşturun ve Codex model önbelleğini eski haline getirin. |
| `GET /api/update/check` · `POST /api/update/run` · `GET /api/update/status` | Kendi kendini güncelleme işlerini kontrol edin, çalıştırın ve izleyin. Çöken bir işin otomatik olarak kurtarılması için çalışan PID'leri kalıcı hale getirilir; eski PID'siz işler on dakika sonra kurtarılır. |
| `GET` / `PUT /api/sidecar-settings` | Arama/vizyon sidecar model ayarlarını okuyun veya ayarlayın. |
| `GET` / `PUT /api/injection-model` | Paylaşılan alt ajan model/çaba seçimini ve bağımsız rehberlik/yerel varsayılan anahtarlarını okuyun veya ayarlayın. |
| `GET` / `PUT /api/v2` | Arayüz modunu, Codex özellik bayrağını ve v2 iş parçacığı sınırını okuyun veya ayarlayın. |
| `GET /api/providers` · `POST /api/providers` · `PATCH /api/providers?name=...` · `DELETE /api/providers?name=...` | Sağlayıcıları listeleyin, ekleyin/değiştirin, etkinleştirin/devre dışı bırakın, varsayılanı ayarlayın veya kaldırın. `PATCH`, etkin bir sağlayıcıda bağımsız `{ "setDefault": true }` kullanır; `POST`, oluştururken/değiştirirken `setDefault` içerebilir (ayrıca yalnızca etkin olanlar). Geçerli varsayılanı silmek, bir tane varsa kalan ilk etkin sağlayıcıya yeniden atar; aksi takdirde API `code: "last_provider"` ile `409` döndürür ve geçerli varsayılanı tutar. |
| `GET /api/models` · `PUT /api/disabled-models` | Yerel/yönlendirilen model satırlarını listeleyin ve paylaşılan devre dışı model kümesini güncelleyin. |
| `GET /api/selected-models` · `PUT /api/model-visibility` | Sağlayıcı izin listelerini okuyun ve bir modelin veya sağlayıcı grubunun nihai görünürlüğünü atomik olarak değiştirin. |
| `GET /api/key-providers` · `GET /api/oauth/providers` | API anahtarı ve OAuth sağlayıcı kataloglarını okuyun. |
| `POST /api/oauth/login` · `GET /api/oauth/status` | Bir sağlayıcı OAuth akışını başlatın ve tamamlanmasını yoklayın. |
| `GET /api/codex-auth/accounts?refresh=1` | Ana ve havuz hesaplarını listeleyin, kota yenilemeye zorlayın ve ana hesap `hasCredential` / terminal `needsReauth` durumunu bildirin. |
| `PUT /api/codex-auth/active` · `PUT /api/codex-auth/auto-switch` · `PUT /api/pool/settings` | Bir sonraki istek için hesabı seçin ve havuz yönlendirmesini yapılandırın. |
| `GET /api/codex-auth/active` · `PUT /api/codex-auth/accounts/priority` | Geçerli hesabı okuyun (`pinned` ve hangi hesabın `pinnedAccountId` olduğu dahil) ve bir hesabın seçim sırasını ayarlayın. |
| `POST /api/codex-auth/login` · `GET /api/codex-auth/login-status` | Tarayıcı girişi aracılığıyla bir havuz hesabı ekleyin. |
| `GET /api/logs?tail=50&limit=20&offset=0&provider=...&status=5xx` | İsteğe bağlı kuyruk, sağlayıcı ve tam/sınıf durum filtreleriyle son istek meta verilerini okuyun. `limit`/`offset` ile sayfalama en yeni satırdan geriye doğru ilerler (`offset=0` en son sayfayı döndürür). Yanıt şekli: `{ timeZone, generatedAt, total, logs }` burada `total`, sayfalamadan önceki filtrelenmiş satır sayısıdır. |
| `GET` / `PUT /api/subagent-models` | Öne çıkan 16 `spawn_agent` geçersiz kılma modelini okuyun veya ayarlayın. |
| `POST /api/stop` | Proxy'yi/servisi durdurun, yerel Codex'i geri yükleyin ve çıkın. Windows Görev Zamanlayıcı arka ucunda `respawnable_service`, bu durum okunamadığında `service_state_unknown` ile reddedilir; her iki durumda da hiçbir şey değiştirilmez. |

:::tip
Kontrol panelinden **Ollama Cloud** veya başka bir katalog sağlayıcısı eklemek,
metin ve vizyon sınıflandırmasını kaydedilen sağlayıcı yapılandırmasına
kopyalar, böylece [vizyon sidecar'ı](/tr/guides/sidecars/) manuel sınıflandırma
olmadan doğru şekilde geçişlenir.
:::
