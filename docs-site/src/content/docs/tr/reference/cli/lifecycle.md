---
title: CLI Yaşam Döngüsü
description: Kurulum, başlatma, durdurma, servis, tanılama, senkronizasyon ve güncelleme komutları.
---

Bu komutlar, yerel opencodex proxy'sini ve Codex entegrasyonunu kurar,
çalıştırır, inceler, onarır ve günceller.

## Kurulum

### `ocx init` · `ocx setup`

Etkileşimli kurulum sihirbazı (`setup`, `init`'in bir takma adıdır). Bir
sağlayıcı (önayar veya özel), API anahtarı (değişmez veya `${ENV}`), varsayılan
model ve proxy portu sorar; `~/.opencodex/config.json` dosyasını kaydeder;
isteğe bağlı olarak proxy'yi `$CODEX_HOME/config.toml` (varsayılan
`~/.codex/config.toml`) içine enjekte eder; ve isteğe bağlı olarak Codex
otomatik başlatma dolgusunu kurar.

## Proxy yaşam döngüsü

### `ocx start [--port <port>] [--socks5 [host:port] | --socks5-off]`

Proxy sunucusunu başlatın (tercih edilen port `10100`). PID/çalışma zamanı portu
durumunu yazar ve ikinci bir canlı örneği başlatmayı reddeder. Tercih edilen port
doluysa `start`, portu tutan süreci sorgular ve her iki durumda da durur: orada bir
opencodex yanıt veriyorsa başlatmayı reddeder, aksi halde portu tutan sürecin
tanımlanamadığını bildirir. İlk proxy'yi çalışır durumda bırakıp Codex'i ikinciye
yönlendireceği için dinleyiciyi kendiliğinden başka bir porta taşımaz. Aynı
`OPENCODEX_HOME` kullanılırken farklı bir `--port` açıkça verilse de başlangıç reddedilir;
yalnızca gözlem ve sınır uygulama kiplerinin ikisi de aynı harcama günlüğüne yazar. Bağımsız
bir kardeş örnek için ayrı bir `OPENCODEX_HOME` kullanın. `port: 0` yalnızca port seçimini
işletim sistemine bırakır, durumu ayırmaz. Başlangıçta her sağlayıcının modellerini Codex'in kataloğuna
senkronize eder. Kapatıldığında — yönetilen bir servis olarak başlatılmadığı sürece
(`OCX_SERVICE=1`) — yerel Codex'i geri yükler. Çalışan bir proxy'nin yanında başlatılan kardeş örnek,
`ocx stop` ya da bir sinyalle durdurulduğunda da dahil ikisini de yapmaz: yalnızca kendi portundaki
doğrudan istekleri karşılar ve Codex, Grok ile Claude zaten çalışmakta olan proxy'yi göstermeye devam eder.

`--socks5` (varsayılan `127.0.0.1:10808`) SOCKS5 URL'sini `config.proxy` içine kaydeder ve giden
HTTP(S) isteklerini gerçek bir SOCKS5 tünelinden yönlendirir. `--socks5-off` yalnızca kaydedilmiş
SOCKS5 proxy'sini temizler; HTTP proxy'sini silmez. Değer yapılandırmada tutulduğu için `ocx update`
sonrasında da korunur. URL kullanıcı adı ve parola içerebilir, ancak başlangıç günlüklerinde gizlenir.

```bash
ocx start
ocx start --port 8080
ocx start --port 10100 --socks5
ocx start --socks5-off
```

### `ocx stop`

Gözetimsiz Link Child kapanma sinyalinde her yazmadan önce bağlantıyı doğrular ve dinleyiciyi bırakmadan önce yerel Codex ile yönetilen Grok ayarlarını geri yükler. Servis/Desktop, sibling, yeniden başlatma devri ve üst stop makbuzu ayarları korur. Kapanma sırasında yeniden başlatma `409 runtime_stopping` döndürür. Zorla sonlandırma sinyali atlayabilir; üst `ocx stop` geri yüklemesi yine gereklidir.

Windows x64’te WMI eşleşen hizmet sarmalayıcısının sahibini bildirmezse OpenCodex, çalışan sürecin tanıtıcısı üzerinden Windows hesabını ve oluşturulma zamanını doğrulayabilir. Sahibi doğrulanamayan sarmalayıcı çalışmaya devam eder. Hata özellikle Görev Zamanlayıcı kaydını belirtiyorsa kaydı `ocx service status` ile inceleyin.

Çalışan proxy'yi (PID'ye göre) durdurun, PID dosyasını kaldırın ve yerel Codex'i
geri yükleyin. Yönetilen bir arka plan servisi kuruluysa `ocx stop` proxy'yi
yeniden oluşturamaması için önce onu da durdurur. Web kontrol panelinin kenar çubuğundaki proxy kolunu sonuna kadar çekmek aynı eylemi (`POST /api/stop`) Windows Görev Zamanlayıcı dışındaki tüm arka uçlarda çalıştırır: orada görev bittikten sonra sarmalayıcı proxy'yi yeniden başlatabilir, bu yüzden panel `respawnable_service` ile reddeder, hiçbir şeyi değiştirmez ve `ocx stop` çalıştırmanızı ister.

Bağlı bir hub istemcisinde `ocx stop`, API üzerinden başarılı durdurma dahil, bağlantının sahip olduğu Codex yönlendirmesini, kataloğu ve Grok yapılandırmasını korur; `ocx start` bunları yeniden sunar. Remote Link Child açıkça durdurulduğunda ise paylaşılan geri yükleme başarılıysa yerel Codex yönlendirmesi, katalog ve yedeklenmiş oturum sürdürme geçmişi meta verileri geri yüklenir, yönetilen Grok yapılandırması kaldırılır. Kayıtlı Home bağlantısı korunur; `ocx disconnect` ile kaldırılır.

Geri yüklemeden sonra Codex'ten Home'u yeniden kullanmak için `ocx start` (servis kuruluysa `ocx service start`), ardından `ocx sync --restart-codex` çalıştırın. Yalnızca başlatmak yönlendirmeyi yeniden uygulamaz; sync Grok bloğunu yeniden oluşturmaz. Servis durdurulmadan önce bağlantı sahipliği doğrulanamıyorsa durdurma API'si HTTP 409 ve `sharedTeardown: "refused"` döndürür; proxy ve servis yöneticisi çalışmaya devam eder. Devam eden bağlanma veya bağlantıyı kesme işlemi bitince yeniden deneyin.

### `ocx restart`

Bir proxy çalışırken bu tam onaylanmış PID ve porttan yerinde yeniden
başlatmasını isteyin, normal boşaltmasını bekleyin ve aynı portta farklı bir
çalışma zamanı PID'sini doğrulayın. Yönetilen yönlendirme ve servis denetimi
boyunca kurulu kalır; belirsiz bir istek ayrı bir durdurma/başlatma olarak
yeniden oynatılmak yerine gözlemlenir. Hiçbir proxy çalışmıyorsa komut normal
`ensure` başlangıcına geri döner. Canlı bir dinleyici bir çalışma zamanı
PID'sine (güncelleme öncesi proxy dahil) onaylanamazsa yeniden başlatma bir
`ensure` veya durdurma/başlatma geri dönüşü olmadan kapalı olarak başarısız
olur. Sahipliği onayladıktan sonra bağımsız bir proxy için `ocx stop` ardından
`ocx start` kullanın. Servis tarafından yönetilen bir proxy için denetimin geri
yüklenmesi amacıyla `ocx stop` ardından `ocx service start` kullanın.

### `ocx ensure`

Bir arka plan proxy'sinin çalıştığından eşgüçlü olarak (idempotently) emin olun,
ardından canlı model kataloğunu senkronize edin. `codexAutoStart` `false` ise
otomatik başlatmanın devre dışı bırakıldığını yazdırır ve hiçbir şey yapmaz.

### `ocx restore [back]` · `ocx eject [back]`

Proxy'yi **durdurmadan** yerel Codex'i geri yükleyin — enjekte edilen
yapılandırma satırlarını ve yönlendirilen katalog girdilerini kaldırır, böylece
düz `codex` tekrar yerel olarak çalışır. `eject`, `restore`'un bir takma adıdır.

Geri yüklenen katalog, `gpt-5.3-codex-spark` dahil kullanımdan kaldırılan yerel modellerin
yalın kimliklerini ve güvenilir hesap önekli girdilerini dışarıda bırakır. Katalog yedeği olsa da
olmasa da bu kural geçerlidir; özgün yedek ve kullanıcının geçmiş model seçimleri korunur.

Proxy yaşam döngüsünü değiştirmeden düz `codex`'i zaten çalışan bir proxy'ye
yeniden yönlendirmek için her iki yazıma da `back` iletin:

```bash
ocx restore back
ocx eject back
```

### `ocx recover-history --legacy-openai --yes`

Tersine çevrilebilir yedekleme desteği var olmadan önce Codex App geçmişini
yeniden eşleyen eski geliştirme derlemeleri için açık kurtarma. Geçmiş
veritabanı kilitliyse önce Codex'i kapatın.

Bu, geniş kapsamlı ve yıkıcı bir yeniden etiketlemedir: kullanıcı iletisi bulunan ve şu anda
`opencodex` olarak etiketlenmiş her thread `openai` olarak değiştirilir, `exec` değeri `cli`
olarak normalleştirilir ve event marker ayarlanır. Geçerli dedicated-provider geçmişi de kapsama
dahildir. Durumu yedekleyin ve yalnızca bu kapsamın tamamını istiyorsanız çalıştırın.

Bir konuşmanın geçmişi yalnızca `.jsonl.zst` biçiminde bulunuyorsa, son kaydın sonunda satır sonu karakteri yoksa veya dosyanın sonundan en fazla 16 MiB okunduğunda son kayıtların biçimi belirlenemiyorsa ön denetim `history_rollout_uninspectable` hatası verir ve etiketleme başlamadan komut durur. Mevcut dosyaları yerinde bırakın. Bu komut mobil uygulamanın konuşma dizinini yeniden oluşturmaz.

### `ocx recover-history --ocx-compaction <thread-id> --yes`

Yönlendirilmiş bir sağlayıcı üzerinden sıkıştırılmış bir görevi yerel Codex ile sürdürmeden önce geçmişini onarın. Komut UUID ile yalnızca bir görevi seçer, önce özel ve bayt bayt bir yedek kaydeder, ardından yalnızca OpenCodeX'e ait `ocx1:`/`ocx2:` sıkıştırma durumunu yerel Codex'in yeniden oynatabileceği düz bir özete dönüştürür. Yerel şifreli içerik ve diğer görevler değişmeden kalır. Komutu çalıştırmadan önce seçili görevi kapatın; işlem sırasında rollout değişirse kurtarma dosyayı değiştirmeden durur.

### `ocx uninstall` · `ocx remove`

Servisi ve proxy'yi durdurun, servisi ve Codex dolgusunu kaldırın, yerel Codex'i
geri yükleyin, ardından yalnızca tüm geri yükleme adımları başarılı olduysa
opencodex yerel yapılandırmasını kaldırın. `remove`, `uninstall`'ın bir takma
adıdır. Yapılandırma temizliği yeni bir yükleme tarafından oluşturulan sahiplik
meta verilerini gerektirir; eski veya paylaşılan dizinler yerinde bırakılır.

`ocx uninstall` root olarak veya yükseltilmiş (yönetici) bir Windows isteminden çalıştığında,
önce başka hiçbir hesabın yapılandırma dizinini, üstündeki dizinleri veya içindeki herhangi bir dizini
değiştiremediğini ve yapılandırma dizinindeki hiçbir bağlantının dizinin dışına çıkmadığını (Windows'ta hiç bağlantı bulunmadığını) denetler.
Denetimlerden biri başarısız olursa kaldırma işlemi hiçbir şeyi değiştirmeden durur ve nedenini bildirir.
`ocx uninstall` komutunu yapılandırma dizininin sahibi olan hesapla, `sudo` veya yönetici hakları
olmadan çalıştırın ya da bu dizinleri yalnızca o hesapla sınırlayıp bu tür bağlantıları kaldırdıktan
sonra yeniden çalıştırın. İstemin yükseltilmiş olup olmadığının anlaşılamadığı Windows ARM64'te de aynı
denetim uygulanır; denetim tamamlanamazsa opencodex'i durdurup yapılandırma dizinini kendiniz kaldırın.

Yapılandırma dizini içindeki üst dizini bir bağlantı (sembolik bağlantı veya junction) olan kayıtlı
bir girdi yerinde bırakılır ve kalan yol olarak listelenir; çalıştırma kısmi kaldırma olarak biter.
O bağlantıyı gerçek dizinle değiştirin veya kaldırın, ardından tamamlamak için `ocx uninstall`
komutunu yeniden çalıştırın.

Bir istemcinin yapılandırmasındaki değişiklik yarıda kaldıysa ve sonuçlandırılamıyorsa (örneğin istemcinin dizini yoksa veya
değişikliği daha yeni bir opencodex sürümü yaptıysa) kaldırma işlemi yapılandırma dizinini korur, istemciyi ve nedeni bildirir.
Her durumu güvenle tamamlamak için [Yarıda kalan değişiklikler](/tr/guides/integrations/#interrupted-changes) bölümüne bakın.

## Durum ve sağlık

### `ocx status [--json]`

Salt okunur bir tanılama özeti yazdırın: proxy PID, `/healthz` erişilebilirliği,
kontrol paneli URL'si, yapılandırma yolu, varsayılan sağlayıcı, Codex otomatik
başlatma ayarı, servis durumu, dolgu durumu ve maskelenmiş etkin Codex konumu.
Yalnızca açık, yüksek güvenilirlikli Windows Orca çalışma zamanı ana dizini
imzası eyleme geçirilebilir bir Uygulama-ana dizini uyumsuzluğu uyarısı ekler;
asla `CODEX_HOME`'u otomatik olarak değiştirmez.

İnsan çıktısı ayrıca OAuth girişleri özetinden sonra bir **OAuth sağlığı** bloğu
içerir: bilinen her hesap sağlıklı olduğunda `OAuth health: ok` veya sağlıklı
olmayan hesap başına (sağlayıcı, maskelenmiş hesap kimliği, yeniden kimlik
doğrulama gereksinimi, hız veya kota sınırlaması veya yenileme çakışması gibi
durum) artı isteğe bağlı bir `Action:` ipucu ile maskelenmiş bir satır içeren
`OAuth health: warning`. Hesap kimlikleri maskelenir; belirteçler ve e-postalar
asla yazdırılmaz. `--json` sözleşmesi şu anda bu sağlık bloğunu içermez.

```bash
ocx status
ocx status --json
```

Kısaltılmış örnek şekli:

```json
{
  "schemaVersion": 1,
  "proxy": {
    "running": false,
    "pid": null,
    "health": {
      "ok": false,
      "url": "http://127.0.0.1:10100/healthz",
      "message": "unreachable"
    }
  },
  "dashboard": {
    "url": "http://localhost:10100/"
  },
  "paths": {
    "config": "/Users/example/.opencodex/config.json",
    "pid": "/Users/example/.opencodex/ocx.pid",
    "runtime": "/path/to/bun"
  },
  "runtime": {
    "source": "bundled"
  },
  "codexHome": {
    "effectiveCodexHome": "C:\\Users\\[USER]\\.codex",
    "appCodexHome": "C:\\Users\\[USER]\\.codex",
    "mismatch": false,
    "warning": null,
    "action": null
  },
  "codexAutostart": true,
  "defaultProvider": "openai",
  "service": {
    "summary": "not installed (logs: /Users/example/.opencodex/service.log)"
  },
  "codexShim": {
    "summary": "Codex autostart shim: not installed"
  }
}
```

Gerçek nesne ayrıca `listen` (port, ana bilgisayar adı, çalışma
zamanı/yapılandırma kaynağı), yapılandırma yükleme tanılamalarını ve paketlenmiş
Codex eklenti tanılamalarını içerir. JSON şeması yalnızca eklemelidir:
gelecekteki sürümler alanlar ekleyebilir, ancak mevcut alanlar kararlı
kalmalıdır. API anahtarlarını, OAuth belirteçlerini, yetkilendirme başlıklarını,
istek içeriğini, e-postaları ve hesap kimliklerini kasıtlı olarak hariç tutar.

Canlı okuma, süre sınırı olan servis probunun tamamlanmasını bekler: tanılama
önbelleği boşsa veya süresi dolmuşsa macOS/Linux'ta en fazla 6,5 saniye,
Windows'ta en fazla 16,5 saniye. Önbellekten yapılan okumalar hızla sonuç döndürür.
Bir tanılama yeni bir sonuç vermeden biterse veya bu bekleme süresini aşarsa, sonraki beş
dakika içindeki okumalar yeniden beklemez: tanılama arka planda çalışmayı sürdürürken son
sonucu eski olarak işaretleyip hemen döndürür; bu nedenle yerel yönlendirmeye bağımlı bir
ana makine, yeni bir sonuç gelene kadar kısa süreliğine `at-risk` bildirebilir. Yeni bir sonuç
beklemeyi geri getirir; ayarları kaydetmek getirmez.
Zaman aşımında yine yerel tanılamalara dönülür; yalnızca `/healthz` sağlıklı diye
yeniden başlatma korumasının etkin olduğu doğrulanamaz.

### `ocx health [--json]`

Canlı proxy'yi kimlik kontrolünden geçirin. İnsan çıktısı PID/port bildirir;
`--json`, `{ok, pid, port}` yayar. Komut yalnızca sağlıklı olduğunda 0 ve aksi
takdirde 1 ile çıkar, bu da onu servis probları için uygun hale getirir.

### `ocx ready [--json] [--wait [--timeout <seconds>]]`

Kimliği doğrulanmamış `GET /readyz` uç noktası aracılığıyla senkronizasyon
sonrası hazırlığı kontrol edin. Hazır olduğunda `200` veya `pending` ve terminal
`failed` için `Retry-After: 1` ile `503` döndürür. Temizlenmiş HTTP kimliği
`{service, version, uptime, pid, port, status, protocol, minimumClientProtocol, managementUrl, features}` şeklindedir. `protocol` hub'ın güncel uzak protokolünü, `minimumClientProtocol` uyumlu en düşük istemci protokolünü ve `managementUrl` tarayıcıya görünen kanonik yönetim origin'ini belirtir. `/readyz` içermeyen
eski proxy'ler `unreachable` olarak kapalı başarısız olur; `/healthz` hazırlık
değil, ayrı bir canlılıktır. Komut varsayılan olarak bir prob gerçekleştirir;
`--wait`, hazır olana veya zaman aşımına kadar yoklar, ancak terminal `failed`
durumunu gözlemlediğinde hemen çıkar. Varsayılan zaman aşımı 45 saniyedir;
`--timeout <seconds>` `--wait` gerektirir ve 1–300 arası pozitif tamsayı
saniyeleri kabul eder. CLI JSON, `status`'un `ready`, `pending`, `failed` veya
`unreachable` olduğu `{ready, status, pid, port}` yayar. Çıkış kodları hazır
için 0; hazır değil, beklemede, başarısız, zaman aşımı veya erişilemez için 1;
ve geçersiz bağımsız değişkenler için 64'tür.

Proxy başlatılırken Codex ana dizininin bulunamadığı bildirilirse Codex’i bir kez açın veya `CODEX_HOME` değişkenini Codex’in daha önce hazırladığı dizine ayarlayın. Ardından `ocx sync` komutunu çalıştırın. Başarılı bir eşitleme yönlendirmeyi düzeltir, ancak `failed` durumu çalışan sürecin başlangıç sonucunu göstermeye devam eder. Proxy’yi yeniden başlatın ve yeni sürecin hazır olup olmadığını `ocx ready` ile kontrol edin.

CLI ile yönetilen hizmet için kayıtlı `CODEX_HOME` ve `OPENCODEX_HOME` değerlerini kullanın. Eski hizmet tanımında bu yollar yoksa aynı ayarlarla bir kez `ocx service repair` çalıştırın. Gerekirse Codex ana dizinini hazırlayın, `ocx sync` komutunu çalıştırın ve hizmeti yeniden başlatın. Proxy’yi masaüstü uygulaması yönetiyorsa uygulamadan yeniden başlatın.

CLI hizmetini mevcut başka bir Codex ana dizinine taşımak için ilk ayarlarla `ocx service uninstall` çalıştırın. Hizmet kaldırıldığı halde yerel Codex yapılandırması geri yüklenemediyse bildirilen hatayı giderip aynı ayarlarla `ocx restore` çalıştırın.

Windows’ta geri yükleme başarısız olup bekleyen bir temizlik kaydı bırakırsa dizinleri değiştirmeden önce hizmetin sahibi olan kurulumda ilk dizin ayarlarıyla `ocx stop` çalıştırın. Bu kayıt dururken `ocx update` paketi değiştirmeyi reddeder.

Kaldırma ve geri yükleme başarılı olunca `OPENCODEX_HOME` değerini koruyun, yeni `CODEX_HOME` değerini seçin ve ilk kurulumdaki arka uç ve seçeneklerle `ocx service install` çalıştırın. Yeni ayarlarla `ocx sync` çalıştırıp `ocx ready` ile durumu kontrol edin. Başlatma başarısızsa yukarıdaki kurtarma adımlarını uygulayın.

### `ocx doctor`

Salt okunur ortam ve bağlantı tanılamalarını çalıştırın: durum yolları ve dosya
sistemi türü, WSL ikili yüklemeleri, proxy ortamı/yapılandırması, ChatGPT
erişilebilirliği, Codex eklentisi ve proje yapılandırması uyarıları ve bekleyen
geçmiş geçişi. Codex app-home hedefleme bölümü ayrıca dar Windows Orca çalışma
zamanı ana dizini uyumsuzluğunu algılar ve geçerli olduğunda servis geçişini
açıklar. Bu tanılama tarafından gösterilen yollar işletim sistemi kullanıcı
adını maskeler. Doctor onarım ipuçları yazdırır ancak bunları uygulamaz. Windows'ta tek bir istisna
vardır: **Private files** bölümü, Windows açılmasına izin vermediğinde OpenCodex'in yazdığı bir
dosyanın izinlerini geri yükler. Dosyanın içeriği değişmez. Ayrıntılar için İngilizce
[Windows File Permissions](/troubleshooting/windows-acl-timeouts/#a-private-file-cannot-be-opened) sayfasına bakın.

**OAuth güvenilirliği** bölümü kimlik bilgisi depolama alanının yazılabilir olup
olmadığını, `OPENCODEX_HOME` altında yenileme tek uçuş/kilit dosyalarının
oluşturulup oluşturulamayacağını, bir kurtarma `Action:` ile sağlıklı olmayan
OAuth veya Codex havuz hesaplarını (maskelenmiş kimlikler) ve Codex iletme
yolunun resmi istemci meta verileri üretmediğine dair statik bir OK bildirir.
Doctor kimlik bilgilerinin içeriğini asla değiştirmez. Yukarıda açıklanan Windows dosya izinleri
dışında onarım uygulamaz.

## Katalog senkronizasyonu

### `ocx sync [--expect-link <linkId> | --expect-hub-key <apiKeyId>] [--local-only] [--json] [--restart-codex] [--restart-app-server-only] [--child <linkId>]... [--restart-children[=app-server] | --restart-children=codex --yes]` <span id="ocx-sync---restart-codex---restart-app-server-only"></span>

Remote Link Home üzerinde güncel katalog başarıyla kaydedildikten sonra `ocx sync`, uygun bağlı Child makineleri de eşitler. `--local-only` bu dağıtımı kapatır. `--json`, Home sonucunu ve her Child durumunu içeren tek bir `ocx.sync.fanout/1` belgesi yazdırır; atlanan Child için neden de belirtilir. Home'un kendi sıfırdan farklı çıkış kodu değiştirilmeden döndürülür. Home başarılı olduğunda dağıtım sırasında bağlı bir Child atlanırsa, hata verir veya zaman aşımına uğrarsa ya da bağlantı deposu okunamazsa çıkış kodu 6 üretilir. İstemci tarafından başlatılan bağlantılar ve `--local-only` gibi kasıtlı atlamalar önceki davranışı korur; atlanan bağlı Child için `hint` alanında bir öneri verilir. Metin kipindeki okunamayan depo hatası dosya yolu içermez. Kod 7, sürmekte olan bir güncelleme için ayrılmıştır. JSON kipinde Home eşitlemesi hata fırlatırsa stdout yine tek sonuç belgesi içerir ve stderr güvenli biçimde gösterilen bir tanı verir. `--child` ile dışarıda bırakılan bağlantılar (`not-selected`) ve bir Child işlemi tarafından tutulan Child'lar (`child-busy`) da kasıtlı atlamalardır ve çıkış kodu 6 üretmez. İstenen bir Child yeniden başlatması kesin olarak gerçekleşmediğinde çıkış kodu 6 üretilir.

Dağıtım, `--restart-children` (app-server süreçleri) veya `--restart-children=codex --yes` (Codex masaüstü uygulaması; canlı konuşmaları sonlandırır ve o makinede oturum açılmış bir masaüstü oturumu gerektirir) verilmedikçe bir Child üzerinde Codex yeniden başlatması istemez. Home seçilen her Child'ı önce eşitler, o Child'ın etkinliğini yeniden okur ve ancak ondan sonra yeniden başlatmayı ikinci bir sabitlenmiş eşitlemeyle gönderir. O anda bir model isteği aktaran Child (`restart-skipped:link-active`), etkinliği okunamayan Child (`restart-skipped:activity-unknown`), Windows Child'lar (`restart-skipped:windows`) ve `ocx-child` (`restart-unsupported:ocx-child`) için eşitlemeyi değil yalnızca yeniden başlatmayı atlar ve çıkış kodu 6 ile çıkar. Child türü kaydedilmemiş bir bağlantı ikinci eşitlemede yeniden başlatma bayrağını yine alır; Home onun `ocx-child` çalıştırdığını bu şekilde öğrenir ve `ocx-child` bayrağı yok sayar. Yeniden başlatma gönderilemediyse veya gönderildi ama sonucu bilinmiyorsa Child satırı `restart-not-run` ya da `restart-result-unknown` olur ve çıkış kodu yine 6'dır. `ocx link restart-codex` için olduğu gibi bu koruma en iyi çaba esaslıdır: etkinlik okuması ile yeniden başlatma arasında başlayan bir istek yine de sonlandırılabilir. `--child <linkId>` (tekrarlanabilir) dağıtımı yalnızca bu bağlantılarla sınırlar; diğerleri `not-selected` olarak bildirilir. `ocx link update` gibi bir Child işlemiyle meşgul olan Child, `child-busy` olarak atlanır. Bununla birlikte Child'ın sabitlenmiş eşitlemesi, değişen Home ayarlarını uyguladıktan sonra kendi OpenCodex istemci çalışma zamanını yeniden başlatabilir. Home zaman aşımında yerel SSH işlemini durdursa bile başlamış bir uzak eşitleme Child üzerinde devam edebilir.

> **Remote Link Child:** Tam `ocx` Child makinelerinde `ocx sync` Home'un Codex ayarlarını da uygular ve istemci çalışma zamanı bu uygulamadan önce başlamışsa yeniden başlatır; yeniden başlatma başarısız olursa önceki çalışma zamanı hizmet vermeye devam eder ve komut sıfırdan farklı bir kodla çıkar. Hafif `ocx-child` makinelerinde `ocx-child sync`, röle çalışmıyorsa `ocx-child serve` sürecini başlatır, `runtimeStartedAt < lastApplyAt` olduğunda yeniler ve `stale` olmayan eşitlemelerde en iyi çabayla parite bildirir (yenileme başarısız olursa önceki röle durdurulmuş olarak sıfırdan farklı kodla çıkar; Codex masaüstü uygulaması ve uzun ömürlü `app-server` süreçleri gerekirse ayrıca yeniden başlatılmalıdır). Child üzerindeki `ocx status --json` (veya `ocx-child status --json`) ile Home üzerindeki `ocx link status --json` alanları için [Remote Link apply parity](/reference/cli/lifecycle/#remote-link-apply-parity) (İngilizce) bölümüne bakın. Home üzerinde `ocx link check (--link-id <id> | --all)`, Home'un eklediği tam kurulumlu her Child'ın kurulu sürümünü ve güncelleme yolunu SSH üzerinden `ocx update --plan` ile okur (plan çağrısı için 60 saniye, kurulumu değiştirmez). Home, eklediği macOS veya Linux tabanlı `ocx-child` için durumu SSH üzerinden okur. Sürümü yalnızca bu bağlantının aktarıcısının kurulu yayın derlemesini çalıştırdığını doğrulayabilirse kaydeder. Kaynaktan derlenmişse veya doğrulama yapılamazsa sürüm bilinmez. Home, Windows'taki `ocx-child` kurulumlarını ve Child'ın başlattığı bağlantıları SSH üzerinden denetlemez. `ocx link status --json` her satıra bir `child` bloğu ekler. Bkz. [Child install, catalog and activity](/guides/remote-link/#child-install-catalog-and-activity) (İngilizce). `ocx link sync`, `ocx link restart-codex --yes` ve `ocx link update --yes` desteklenen tam kurulumlarda eşitleme, Codex yeniden başlatma ve güncelleme işleri çalıştırır ve `ocx.link.child-job/1` belgesini yazdırır. Hafif `ocx-child` eşitlemeyi destekler. Home bu makinelerde Codex'i yeniden başlatamaz. macOS ve Linux'ta program dosyası yalnızca operatörün isteğiyle değiştirilebilir. Windows'ta işlemi makinenin sahibi yapar. Bkz. [Operating Children from the Home](/guides/remote-link/#operating-children-from-the-home) (İngilizce). `ocx link policy`, Home'un Child politikasını okur veya değiştirir; otomatik katalog dağıtımı varsayılan olarak açıktır ve Home kataloğu değiştiğinde uygun Child'ları SSH üzerinden eşitler; bkz. [Automatic catalog fan-out and the Child policy](/guides/remote-link/#automatic-catalog-fan-out-and-the-child-policy) (İngilizce).

Açıkça istenen yeniden başlatma, katalog ve önbellek baytları değişmese bile `config.toml` değişikliği başarıyla kaydedildikten sonra da çalışır. Yalnızca yapılandırmayı işleyen bir işlem değişiklik yapmadığında, reddedildiğinde, ön kontrolde kaldığında veya yazma geri alındığında yeniden başlatma tetiklenmez. Yeniden başlatma bayrağı olmadan sync, Codex’i otomatik olarak yeniden başlatmaz.

Yapılandırılmış her sağlayıcıdan canlı model listesini alın ve birleştirilmiş
kataloğu Codex'e yeniden enjekte edin. Bir sağlayıcı ekledikten sonra veya
kullanılabilir modelleri yenilemek için çalıştırın.

Sağlayıcı keşfinden veya katalog/önbellek değiştirmeden önce `ocx sync`,
yönetilen Codex yapılandırmasının enjekte edilip edilemeyeceğini doğrular. Bu
doğrulama yapılandırmayı reddederse komut sıfır olmayan bir çıkış yapar, somut
nedeni stderr'e yazdırır ve mevcut kataloğu ve önbelleği değiştirmeden bırakır.
`ocx restore back`, yönlendirmeyi yeniden etkinleştirmeden önce aynı yazmasız ön
kontrolü kullanır.

Uzun ömürlü Codex `app-server` süreçleri hala çalışıyorsa `ocx sync`,
`opencodex-catalog.json` / `models_cache.json` güncellenmiş olsa bile önceki
bellek içi model listesini sunmaya devam edebilecekleri konusunda uyarır.
Eşleşen `codex … app-server` ve `codex-code-mode-host` süreçlerini yeniden
başlatmak **ve** model seçicinin kataloğu yeniden okuması için Codex masaüstü
uygulamasını macOS, Linux ve Windows'ta tamamen kapatıp yeniden başlatmak üzere
`--restart-codex` iletin. Canlı konuşmalar sona erer. Geniş `pkill -f codex`
eşleştirmesinden kasıtlı olarak kaçınılır.

`--restart-desktop-app`, `--restart-codex` için kullanımdan kaldırılmış bir
takma addır. Hâlâ çalışır, bir kullanımdan kaldırma bildirimi basar ve yalnızca
Windows'a özgü değildir.

`--restart-app-server-only` eski dar davranışı geri getirir: yalnızca geçerli
kullanıcıya ait eşleşen app-server / code-mode-host süreçlerine `SIGTERM`
gönderir, masaüstü uygulamasını çalışır bırakır (aktif turlar yine kesintiye
uğrayabilir). `--restart-codex` veya `--restart-desktop-app` ile birlikte
verilirse dar kapsam kazanır; çünkü canlı konuşmaları kaybetmek geri
alınamaz, eski bir seçici ise alınabilir.

Komut Codex uygulamasının içinden çalıştırıldığında yeniden başlatma ayrılmış
bir yardımcıya devredilir ve bu oturum uygulamayla birlikte sona erer.

**Sabitlenmiş eşitleme.** `ocx sync --expect-link <linkId>` (Remote Link Child) ve `ocx sync --expect-hub-key <apiKeyId>` (hub istemcisi), yalnızca bu makine hâlâ o bağlantıya veya o anahtarla bağlıysa eşitler. Aksi halde hiçbir şey değişmez, yerel sağlayıcılar eşitlenmez, komut 5 koduyla çıkar ve stderr'in son satırı `{"phase":"child_link_mismatch"|"hub_client_mismatch","reason":...}` olur. Hatalı veya tekrarlanan bir bayrak 2 koduyla çıkar. Ayrıntılar: [İngilizce başvuru](/reference/cli/lifecycle/#sync-only-from-the-expected-home---expect-link-and---expect-hub-key).

### `ocx sync-cache [--restart-codex] [--restart-app-server-only]`

Codex'in yerel model seçici önbelleğini geçersiz kılın, böylece aktif opencodex
kataloğundan yeniden oluşturulur. `ocx sync` ile aynı eski `app-server` uyarısı
ve isteğe bağlı yeniden başlatma bayrakları geçerlidir.

### `ocx catalog pull <https-url> [--auth-env <NAME>] [--json] [--restart-codex] [--restart-app-server-only]`

Başka bir OpenCodex örneğinin `/v1/catalog` uç noktasının sunduğu eksiksiz kataloğu kurar ve
ardından `models_cache.json` dosyasını eşitler. URL HTTPS olmalıdır; HTTP yalnızca loopback için
kabul edilir. URL içine gömülü kimlik bilgileri, sorgular, parçalar, yönlendirmeler, boyutu aşan
yanıtlar ve geçersiz kataloglar, herhangi bir yerel yazma işleminden önce reddedilir. Kimlik
doğrulama isteğe bağlıdır ve yalnızca ortam değişkeni adıyla (`--auth-env`) okunur, argv'den
alınmaz.

`HTTP_PROXY` veya `http_proxy` geçerliyken `NO_PROXY` ya da `no_proxy` içinde eşleşen bir istisna yoksa loopback HTTP istekleri, kimlik doğrulama başlıkları eklenmeden ve herhangi bir istek gönderilmeden reddedilir. `ALL_PROXY`/`all_proxy` ve yalnızca `HTTPS_PROXY`/`https_proxy` ayarları bu HTTP kısıtlamasını tetiklemez; HTTPS üzerinden katalog alımına izin verilmeye devam edilir. Ret mesajı proxy adresini veya kimlik doğrulama belirtecini içermez. Boş olmayan `http_proxy` ve `no_proxy` değerleri sırasıyla `HTTP_PROXY` ve `NO_PROXY` değerlerinden önce gelir. Bun ile uyumlu proxy atlama kuralları için ana makine adları, eşleşen `host:port` girdileri, `[::1]` gibi köşeli parantez içindeki IPv6 adresleri veya `*` kullanın; URL, yol veya `*.` öneki kullanmayın.

Katalog ve önbellek, paylaşılan Codex katalog kilidi altında yazılır; bir hata durumunda
last-known-good dosyalar korunur. Aynı baytlar, mtime değerlerini koruyan bir no-op'tur.
`--restart-codex`, `--restart-app-server-only` ve kullanımdan kaldırılmış takma ad
`--restart-desktop-app` yalnızca gerçek bir yazmadan sonra uygulanır ve `ocx sync` /
`ocx sync-cache` ile aynı anlama gelir. `ETag` koşullu istekleri bu komutun kapsamında
değildir. Tam `--json` zarfı ve çıkış kodları için [İngilizce referansa](/reference/cli/lifecycle/) bakın.

## Arka plan servisi

### `ocx service [install|repair|restart|start|stop|status|uninstall|remove]`

opencodex'i oturum açmada otomatik başlayan ve çökmede otomatik yeniden başlayan
oturumla yönetilen bir arka plan servisi (macOS **launchd**, Linux **systemd
kullanıcı birimi**, Windows **Görev Zamanlayıcı**) olarak çalıştırın. Servis
çalıştırmaları `OCX_SERVICE=1` ayarlar, böylece bir yeniden başlatma Codex
yapılandırmasını dalgalandırmaz.

Windows Görev Zamanlayıcı kurulumları normal işlem önceliğini (`Priority=4`) kullanır. Eski arka plan
önceliği (`7`; değer belirtilmediğinde de zamanlayıcının varsayılanı `7` olur), CPU çekişmesi sırasında
sağlık denetimi yanıtlarını geciktirebilir ve işlem çalışırken bile sistem tepsisinde Offline görünmesine neden olabilir.
Güncellemeden sonra kayıtlı bu önceliği değiştirmek ve servisi yeniden başlatmak için `ocx service repair` komutunu çalıştırın.
UAC onayı gerekebilir. Zaten normal veya yüksek öncelik ayarlanmışsa yalnızca öncelik nedeniyle yeniden kayıt yapılmaz.

Linux'ta systemd birimi, kurulum sırasında `PATH` üzerinde bulunan ilk normal, çalıştırılabilir `ocx`
dosyasını çağırır; kurulu paket ağacındaki Bun ve CLI yollarını değil. **mise** ve **asdf** gibi sürüm
yöneticileri sürümlü bir dizine kurar ve yükseltmede eskisini siler; kararlı shim'leri birimin
çözümlenmeye devam etmesini sağlar. `ocx` başlatıcısı olmayan kaynak checkout'ları doğrudan Bun + CLI
biçimini korur. Bun başlamadan önce seçilen güvenilir bir `OPENCODEX_BUN_PATH` shim üzerinden korunur;
paket içindeki paketlenmiş Bun yolları yükseltmelerden sonra yeniden keşfedilir.

macOS'ta launchd bunun yerine kurulum veya repair sırasında seçilen paket içi Bun ve CLI yollarını
kullanır. Bu, değiştirilebilir bir PATH shim'inin sonraki bir yeniden başlatmada servis API token'ını
ve yapılandırılmış proxy ortamını almasını engeller. Sürüm yöneticili bir kurulumu yükselttikten sonra,
servisi yeniden başlatmadan önce bu yolları tazelemek için `ocx service repair` komutunu çalıştırın.

macOS aracısı, varsayılan daemon sınıfının CPU ve I/O kısıtlamalarından kaçınmak ve yük altında sağlık denetimlerine yanıt verebilmek için `ProcessType=Interactive` kullanır. Mevcut bir kurulumu yükselttikten sonra bu politikayı da uygulamak için `ocx service repair` çalıştırın.

Yüklenmesi doğrulanmamış bir tanım, belirteç değişse bile sonraki onarıma kadar beklemede kalır. Kayıt yalnızca ilk launchd durum denetimi yapılabiliyorsa yeniden denenir; grafik oturum açılması gerekebilir. Başarıyla oluşturulmuş ilk yedek, bootstrap kabul edilip eşleşen iş doğrulanana kadar korunur. Yedekleme eldeki imkânlarla yapılır; yeni kurulumun önceki tanımı yoktur.

İlk launchd durum denetimi yapılamıyorsa repair, yeni plist veya yedek yazmadan işlemi reddeder. Değişen tanımın bootstrap işlemi reddedilir ve durum denetlenebiliyorsa önceki tanımı geri yükleme denenir. Bootstrap işleminden hemen sonraki denetim durumu okuyamıyorsa yeniden çıkarma veya geri yükleme yapılmaz: kabul edilen bootstrap doğrulanmamış yeniden yükleme uyarısı verir, reddedilen ise başarısız olur. Değişmemiş bir tanımda kurtarma kickstart işlemi başarılı olsa bile sonraki durum denetimi yapılamıyorsa iş yeniden çıkarılabilir. Yeniden denemeden önce `launchctl print gui/$(id -u)/com.opencodex.proxy` ile inceleyin. Yeni kurulum sahipsiz kurtarma dosyalarını, tam kaldırma ise plist olmasa da bu dosyaları siler. Yeni kurulumun kurtarma dosyası temizliği, bekleme işaretçisi silme ve kaldırma temizliği yalnızca zaten bulunmayan dosyaları yok sayar. Bu adımlardaki diğer hatalar başarısızlık olarak bildirilir ve kurulum durumu silinmez. Doğrulanmış onarım kurulum durumunu yazdıktan sonra `.prev` yedeğinin silinmesi eldeki imkânlarla yapılır; bu silme hatası onarımın başarılı sonucunu değiştirmez.

Bu değişiklikten önce kurulan tanımlar hâlâ eski sürümlü yolları taşır ve kendilerini taşıyamaz —
eski yürütülebilir dosya silindiğinde, onu düzeltecek hiçbir opencodex kodu çalışmaz. Yükseltmeden
sonra bir kez `ocx service repair` çalıştırın. Bundan sonra Linux servis başlatmaları başlatıcıyı
izler; macOS repair'i yeni paket yollarını launchd tanımına yazar. Zaten çalışan bir proxy harici
yükseltmeyle değiştirilmez: kurulu CLI çalışan proxy'den daha yeni ise, yeni derlemenin hizmet vermesi
için `ocx service restart` çalıştırın. macOS'ta bu durumda `repair` yeterli değildir: tanım değişmedi
ve hiçbir şeyi değiştirmeyen bir repair hiçbir şeyi yeniden yüklemez. Bunun yerine proxy daha yeni ise,
[`ocx status`](#ocx-status---json) altında açıklandığı gibi CLI kurulumunu ve `PATH`'i kontrol edin.

| Alt komut | Eylem |
| --- | --- |
| none | Servis yoksa kurup başlatın; varsa mevcut servise `repair` uygulayın. Sağlıklı bir Windows Task Scheduler tanımı yeniden kullanılır; eski bir tanım yeniden kaydedilebilir ve yükseltme gerektirebilir. |
| `install` | Servisi oluşturur ve başlatır. Windows Görev Zamanlayıcısı yeni görevi önce mevcut izinlerle kaydetmeyi dener. |
| `repair` | Kurulu bir servisi yerinde yenileyin. macOS'ta yönetici yalnızca bir şey değiştiğinde yeniden yüklenir; böylece sağlıklı, değişmemiş bir iş çalışmaya devam eder ve yenileme bir kesinti olmaz. Linux ve Windows'ta servis yeniden başlatılır; sağlıklı bir Windows Task Scheduler tanımı yeniden kullanılır, eski bir tanım ise yeniden kaydedilebilir ve yükseltme gerektirebilir. |
| `restart` | Aynı yenileme ve her platformda garantili yeniden başlatma. macOS'ta değişmemiş, zaten yüklü bir iş yerinde kickstart edilir. `repair` komutunun takma adı değildir. |
| `start` | Kurulu bir servisi başlatın. |
| `stop` | Servisi durdurun ve yerel Codex'i geri yükleyin. |
| `status` | Servis ve proxy tanılamalarını artı günlük yollarını bildirin. |
| `uninstall` | Servisi kaldırın ve yerel Codex'i geri yükleyin. |
| `remove` | `uninstall`'ın takma adıdır. |

```bash
ocx service
ocx service install
ocx service repair
ocx service restart
ocx service status
ocx service uninstall
```

Windows'ta bare `ocx service`, yükleme yolunu ancak Task Scheduler ve WinSW'nin her ikisinin de yok olduğu kanıtlandıktan sonra çalıştırır. Durum sorgularından herhangi biri belirsizse hiçbir şey kaydetmeyi reddeder ve `ocx service status` çalıştırmanızı ister; yalnızca yokluk doğrulandıktan sonra açık `ocx service install` kullanın.

`install`, `start` ve `repair`, başarı bildirmeden önce kurulu servise
yerleştirilmiş portta bir proxy'nin gerçekten yanıt verdiğini onaylar — her üç
platformda da. 20 saniyeye kadar beklerler ve ardından sunulan portu
yazdırırlar:

```
✅ opencodex service installed and serving on port 10100.
```

Hiçbir şey yanıt vermezse uyarırlar ve **sıfır olmayan bir çıkış yaparlar**:

```
⚠️  Service installed, but no proxy answered on port 10100 within 20s.
   The manager registered the job; that is not the same as serving.
   Log:       ~/.opencodex/service.log
   Meanwhile: ocx start   (serves in the foreground)
```

Burada sıfır olmayan bir çıkış, *kurulu değil* değil, *kayıtlı ancak hizmet
vermiyor* anlamına gelir. Servis yöneticisi işi kabul etti; arkasındaki proxy
asla portu bağlamadı. Mesajda adı geçen günlüğü okuyun ve bu arada ön planda
hizmet vermek için `ocx start` kullanın.

`ocx service status` ham yönetici çıktısı yerine aynı üç durumu bildirir:

```
✅ installed and loaded (launchd; logs: …)
   Serving on port 10100.
```

```
⚠️  installed and loaded (launchd; logs: …)
   Registered, but no proxy is answering on port 10100.
   launchd is running an OLDER plist than the one on disk.
   Fix:    launchctl bootout gui/$(id -u)/com.opencodex.proxy && ocx service repair
   Log:    ~/.opencodex/service.log
   Repair: ocx service repair
   Meanwhile: ocx start           (serves in the foreground)
```

Artık hizmet veriyor, hiçbir şeye bağlı değil veya önceki bir tanımı
çalıştırıyor olsa da kayıtlı bir işi aynı şekilde bildiren ham `launchctl list`
/ `systemctl status` satırını yazdırmaz. `Diagnostics:` satırı hala günlük
yolunu ve herhangi bir eski yerleşik yol bulgusunu taşır.

Windows'ta zamanlayıcı arka ucu Görev Zamanlayıcı kaydını proxy
erişilebilirliğinden ayrı olarak bildiren kendi daha zengin durum çıktısını
tutar.

macOS'ta bu daha ince bir arızayı da kapsar: `launchctl load` 0 ile çıkarken
stderr'de arıza bildirir, bu nedenle tutmayan bir yükleme komut bir onay işareti
yazdırırken launchd'nin servis tanımının **önceki** bir sürümünü çalıştırmasına
neden olurdu. `install` artık bu durumda yüksek sesle başarısız olur ve eski işi
temizleyen `launchctl bootout` komutunu adlandırır.

Windows'ta `ocx service status`, Görev Zamanlayıcı kaydını kimliği doğrulanmış
OpenCodex proxy erişilebilirliğinden ayrı olarak bildirir. Yerelleştirilmiş
`schtasks` tablosunu yazdırmaz, bu nedenle özet Windows kod sayfaları arasında
okunabilir kalır.

Windows Görev Zamanlayıcı ile yeni bir kurulumda CLI önce görevi mevcut izinlerle kaydetmeyi dener. Erişim reddedilirse yönetici olarak açılmış PowerShell'de `ocx service install --scheduler` komutunu çalıştırın veya `ocx service install --scheduler --allow-uac` ile Windows'un yükseltme onayı istemesine izin verin. Seçenek belirtilmezse kayıt sırasında veya başarısız bir kurulumun temizliği sırasında UAC istemi açılmaz. Geri alma sırasında görev silinmeye çalışılırsa ve sonuç doğrulanabilirse CLI görevin hâlâ kayıtlı olup olmadığını bildirir. Kurulum başarısız olursa yeniden denemeden önce `ocx service status` ile durumu kontrol edin. Bu seçenek yalnızca Görev Zamanlayıcı için açıkça verilen `service install` komutuyla kullanılabilir. Yükseltme onay gerektirir ve kurulum yine de başarısız olabilir.

Windows Görev Zamanlayıcı'da OpenCodex görevi yoksa görev `/f` kullanılmadan kaydedilir. `ocx service install` tanıdığı bir erişim reddini UAC istemi açmadan bildirir. Kontrol panelinde Görev Zamanlayıcı için **Yükle** seçildiğinde `ocx service install --allow-uac` çalışır. Böylece Windows kayda izin vermezse CLI yetki yükseltme isteyebilir.

OpenCodex kendi mevcut görevini `/f` ile değiştirirken işlemin yükseltilmiş yetkiyle çalışmadığını doğrularsa çıkış kodu 1'i de erişim reddi olarak yorumlayabilir. Kontrol panelinin yükseltilmiş yetkiyle ayrıca yeniden deneme davranışı yalnızca **Yükle** için geçerlidir. **Onar** gerektiğinde yetki yükseltmeyi kendi içinde yönetir.

OpenCodex görevinin bulunmadığı doğrulandığında, mevcut proxy durdurulmadan önce
görev kaydedilir ve gerekirse UAC onayı alınır.
Görev çalıştırılmadan kaydedilir; yalnızca kayıt başarılı olduktan sonra
OpenCodex eski dinleyiciyi durdurur, servis varlıklarını yayınlar ve zamanlanmış
görevi başlatır. Bu nedenle UAC'yi iptal etmek veya reddetmek çalışan proxy'yi
ve Codex yönlendirmesini yerinde bırakır. Mevcut veya çakışan zamanlayıcı
kayıtları güvenli olmayan en iyi çaba geri alması olarak silinmek yerine kapalı
olarak başarısız olmaya devam eder.

Başlatma sırasında `another process owns the runtime mutation lease` bildirilirse ya da `ocx service status` `Runtime mutation lease busy` gösterirse, proxy çalışmıyor olsa bile bu kiralama başlatmayı veya hizmet değişikliklerini engelliyordur. Mesaj; kilit yolunu, kayıtlı PID'yi, bu PID'nin şu anda canlı olup olmadığını, alınabildiyse yürütülebilir dosyanın adını ve kiralamanın yaşını içerir. Sürecin kimliği doğrulanmaz: PID yeniden kullanılmış olabilir, bu yüzden canlılık durumu ve yürütülebilir dosya adı o PID'yi şu anda kullanan süreci tanımlar. İşlemin bitmesini bekleyip yeniden deneyin; yalnızca bu PID'ye dayanarak kilidi silmeyin ya da bir süreci durdurmayın. Kiralamanın yaşı 30 saniyeyi aştığında ve kayıtlı PID artık canlı olmadığında, sonraki bir değişiklik girişimi eskimiş kiralamayı geri alabilir; `ocx service status` yalnızca onu inceler.

### `ocx codex-shim <install|status|uninstall|remove>`

macOS ve Linux'ta `ocx codex-shim install`, çözümlenen OpenCodex dizininde özel `<OPENCODEX_HOME>/bin/codex` sarmalayıcısını ve kabuğa yüklenecek `<OPENCODEX_HOME>/codex-shell-env.sh` dosyasını oluşturur. Yerel başlatıcı brew, npm veya fnm'nin kurduğu yerde kalır; paket yöneticisi güncellemeleri ve önceki sürüme dönüşler yeniden sarmalama gerektirmez. Windows'ta betik başlatıcıları mevcut konumlarında sarılmaya devam eder, gerçek `codex.exe` değiştirilmez. Yalnızca `codex.exe` varsa `ocx service install` kullanın.

brew/fnm PATH ayarlarından sonra kurulumun yazdırdığı etkinleştirme komutunu çalıştırın. Varsayılan dizinde:

```sh
. "$HOME/.opencodex/codex-shell-env.sh"
```

Özel bir dizin için yazdırılan tırnaklı yolu kullanın. Dosyayı tekrar yüklemek özel bin tekrarlarını kaldırıp dizini PATH'in başına koyar. Gelecekteki kabuklar için bu satırı başlangıç dosyasındaki PATH ayarlarından sonra kendiniz ekleyin; OpenCodex kabuk başlangıç dosyalarını düzenlemez. Kurulum üst kabuğun PATH'ini değiştiremez. Sarmalayıcı çalıştırılabiliyorsa geçerli kabukta henüz etkin olmasa da kurulum başarılıdır; reddedilen kurulum veya çalışmayan sarmalayıcı hata verir. `ocx status`, `ocx codex-shim status`, `ocx doctor` ve `ocx connect`, PATH sarmalayıcıyı seçmiyorsa **not active** durumunu ve etkinleştirme komutunu gösterir. connect uyarıları çıkış kodunu değiştirmez. Takma adlar, işlevler, masaüstü ve servis başlatmaları ayrıca ayarlanmalıdır.

Bir kurulum veya onarım uygulanmadan önce OpenCodex servis başlangıcı atlanırken
kaydedilen başlatıcıyı `--version` ile çalıştırır. Başlatıcı `codex`'i tekrar
dolguya çözdüğünde, sıfır olmayan bir çıkış yaptığında, beş saniyeyi aştığında,
alt süreçleri çalışır durumda bıraktığında veya güvenli bir şekilde doğrulanıp
temizlenemediğinde değişikliği reddeder ve geri alır. Bu nedenle `codex-shim
install` koşulsuz değildir. Reddedilirse PATH girdisinin somut bir yürütülebilir
dosya veya başlatıcı olması için Codex'i yeniden yükleyin ve yeniden deneyin;
dinamik bir komut yöneticisi başlatıcısı bu denetimleri karşılayamadığında bunun
yerine `ocx service install` kullanın.

Eski, yerinde kurulu Unix shim yalnızca açıkça çalıştırılan `ocx codex-shim install` ile taşınır. Kaydedilen yerel başlatıcı, mevcut daha yeni başlatıcının üzerine yazılmadan geri yüklenir; ardından özel sarmalayıcı kurulur. Geri yüklemeden sonra özel kurulum başarısız olsa da yerel başlatıcı geri yüklenmiş kalır ve işlem yeniden denenebilir. Kayıtlı başlatıcı yoksa veya çalışmıyorsa paket yöneticisiyle onarın; OpenCodex başka bir kurulumu tahmin etmez ve yöneticinin yolunu yeniden sarmalamaz.

Yalnızca başlatıcı kurulumu Codex isteklerinin OpenCodex kullanacağını
kanıtlamaz. Çalıştırılabilir bir sarmalayıcı kurulduktan sonra komut geçerli Codex yönlendirmesini
kontrol eder ve yönlendirme harici, kullanıcıya ait veya doğrulanamaz olduğunda
yeşil bir sonuç yerine bir uyarı bildirir. Ayrıca giden proxy değişkenleri
yalnızca geçerli süreçte mevcutken `config.proxy` ayarlanmadığında veya
çözümlenmediğinde uyarır, çünkü Codex başlatıcıları ve arka plan servisleri bu
ortamı devralmayabilir. Bu denetimler salt okunurdur ve asla proxy değerlerini
yazdırmaz; otomatik başlatmaya güvenmeden önce bildirilen devri çözün ve `ocx
doctor` çalıştırın.

Unix'te otomatik onarım yalnızca özel sarmalayıcıyı yeniler; paket yöneticisinin başlatıcılarını yeniden yazmaz veya eski yerinde shim'i taşımaz. Windows'ta tamamlanan harici güncelleme shim'i değiştirirse sonraki sıradan `ocx` komutu kararlı yeni başlatıcıyı yedekleyip shim'i geri yükler. Değişmekte olan başlatıcıya dokunulmaz ve daha sonra yeniden denenir. `ocx status`, `ocx doctor`, `ocx codex-shim status`, `ocx system codex-cli-update check` ve ayrılmış ad alanındaki hatalı çağrılar bu onarımı yapmaz. Onarım hataları istenen komutun çıkış kodunu değiştirmeden uyarı verir. Elle onarım: `ocx codex-shim install`. Devre dışı bırakmak için `codexShimAutoRestore` değerini `false` yapın veya süreç için `OPENCODEX_CODEX_SHIM_AUTO_RESTORE=0` ayarlayın.

Windows toplu iş dosyası `call codex.cmd` sonrasında durursa ayrı bir komut isteminde `ocx codex-shim install` çalıştırın. Bu komut 1. revizyondaki sorunlu sarmalayıcıyı değiştirir ve kayıtlı başlatıcıyı korur. Otomatik onarım, sarmalayıcının dışında bir komut çalıştırılana kadar bekler.

| Alt komut | Eylem |
| --- | --- |
| `install` | Dolguyu kurun (veya eskiyse onarın). |
| `uninstall` | Unix özel dosyalarını kaldırır, yerel Codex kalır; Windows’ta özgün başlatıcıyı geri yükler. |
| `remove` | `uninstall`'ın takma adıdır. |
| `status` | shim durumunu ve özel sarmalayıcının PATH üzerinde etkin olup olmadığını bildirir. |

```bash
ocx codex-shim install
ocx codex-shim status
ocx codex-shim uninstall
```

Unix'te kaldırdıktan sonra başlangıç dosyasındaki yükleme satırını silin ve kabuğu yeniden başlatın veya özel bin girdisini PATH'ten çıkarın. Yalnızca sahip olunan sarmalayıcı, kabuk ortam dosyası ve durum kaldırılır; paket yöneticisinin başlatıcısına dokunulmaz. Eski yerinde Unix shim kayıtlı geri yükleme bilgileriyle kaldırılır.

:::tip[Servis mi Dolgu mu?]
Her zaman açık bir arka plan proxy'si için `ocx service` kullanın (önerilir).
Bir arka plan programı olmadan hafif, isteğe bağlı başlatma için `ocx
codex-shim` kullanın — proxy yalnızca `codex` başlatıldığında başlar.
:::

### `ocx tray <install|start|stop|status|uninstall|remove> [--json] [--no-start]`

Windows durum tepsisi simgesini kurun ve kontrol edin. Windows oturum açılışında
başlar ve tek tıklamayla proxy kontrolleri sağlar. `start` ve `stop` yalnızca
simgeyi kontrol eder; proxy'yi kontrol etmek için menüsünü kullanın.
`--no-start`, `install` için geçerlidir ve tepsiyi hemen başlatmadan kurar.
Kullanımdan kaldırıldı: OpenCodex masaüstü uygulaması Windows, macOS ve Linux'ta tepsi sağlar;
`ocx tray`, masaüstü uygulaması olmayan kurulumlar için kullanılmaya devam eder.
Yeni bir paket sürümü bilindiğinde tepsi, çevrimiçi, uyarı veya çevrimdışı simgesine mavi bir nokta ekler ve **Update available** gösterir. Yerel önbellekteki rozeti yaklaşık dakikada bir denetler; eski veya kullanılamayan sonuçlar noktayı kaldırır. Menü öğesi panoyu açar ve paket güncellemesini oradan başlatabilirsiniz. Otomatik yükleme yapmaz.

## Kontrol Paneli

### `ocx gui`

Çalışmıyorsa proxy'yi otomatik olarak başlatarak `http://127.0.0.1:<port>`
adresindeki [web kontrol panelini](/tr/guides/web-dashboard/) açın; hub'da yönetim ingress'i etkinse `http://127.0.0.1:<yönetim portu>` adresini açar.

## Güncelleme

`ocx update`, Codex CLI'yi değil OpenCodex'in kendisini günceller. Yapılandırılmış Codex CLI adayının provenance bilgisini sınırlı ve salt okunur biçimde denetlemek için [sistem denetim komutları](/tr/reference/cli/agents/) arasındaki `ocx system codex-cli-update check` komutunu kullanın. Komut package registry'ye istek göndermez ve güncelleme kurmaz.

### `ocx update [--tag latest|preview]`

OpenCodex mise üzerinden kurulduğunda bu komut proxy'yi durdurmadan veya paket dosyalarını değiştirmeden önce başarısız olur ve doğrulanmış yerel mise diğer adını kullanarak `mise upgrade <tool>` komutunu gösterir. Güncelleme denetimi kullanılabilir kalır ve kurulumun harici olarak yönetildiğini bildirir. Okunamayan veya tutarsız mise sahiplik meta verileri de araç adını tahmin etmeden değişikliği reddeder; `--tag preview` mise içinde yapılandırılmış seçimi değiştirmez.

Linux'ta kayıtlı başlatıcısı mise paket başlatıcısı (mise shim'i değil, `<tool>/latest/node_modules/.bin/ocx`) olan bir arka plan hizmeti `mise upgrade` işlemini kendiliğinden izler: yeni sürüm oturduktan yaklaşık on saniye sonra etkin istekleri boşaltır ve yeni sürümle yeniden başlar; mise daha sonra çalıştığı sürümü temizlerse de aynı şekilde toparlanır. macOS'ta, mise shim'i üzerinden kurulan bir hizmette ve ön plandaki bir proxy'de yükseltmeden sonra kendiniz yeniden başlatın (macOS'ta önce `ocx service repair`).

opencodex'i npm'den kendi kendine güncelleyin. Kararlı kurulumlar `@latest`
kullanır; önizleme kurulumları `--tag latest|preview` iletmediğiniz sürece
`@preview` üzerinde kalır. Bir kaynak kod kopyasını algılar ve bunun yerine `git
pull && bun install` yapmanızı söyler ve o etiket için zaten en yeni
sürümdeyseniz işlem yapmaz (no-op). Herhangi bir şeyi durdurmadan önce npm
kurulumları sınırlı bir Unix önbellek sahipliği ve erişim kontrolü çalıştırır.
İç içe sembolik bağlantılar `lstat` ile kontrol edilir ancak takip edilmez;
Windows bu yalnızca Unix denetimini açıkça atlar. Bir arıza tepsi ve proxy hala
çalışırken iptal eder. Çalışan bir proxy daha sonra dosyalar değiştirilmeden
önce durdurulur; kurulu bir servis otomatik olarak yeniden oluşturulur ve
başlatılır, ön plan kurulumu ise sonraki adım olarak `ocx start` yazdırır.
Kontrol paneli güncelleme kayıtları kalıcı hale getirilmeden önce
profil/önbellek yollarını ve UID/GID değerlerini maskeler.

Önizleme sürümleri `X.Y.Z-preview.<date>` veya `X.Y.Z-preview.<date>.<attempt>` biçiminde adlandırılır, örneğin `2.100.6-preview.20261119.1`; deneme, o tarihteki yayınları numaralandırır. preview kanalında önizlemeler önce temel sürüme, sonra tarihe, sonra denemeye göre sıralanır ve denemesi olmayan bir sürüm deneme 0 sayılır. Her iki kanalda da kararlı bir sürüm, bir önizleme kurulumuna yalnızca temel sürümü önizlemeninkinden yüksekse önerilir ve kararlı kanal hiçbir zaman önizleme önermez. Bu kurallar güncelleme denetimleri, bildirimler ve panodaki güncelleme önerisi için geçerlidir. `ocx update` ise seçilen etiketin gösterdiği sürüm kurulu sürümden farklı olduğunda onu kurar; bu yüzden bir önizleme kurulumunda `ocx update --tag latest`, temel sürümü daha yüksek olmasa bile güncel kararlı sürüme geçer.

```bash
ocx update
ocx update --tag preview
```

Yeni sürümler, [Sürüm iş
akışı](https://github.com/lidge-jun/opencodex/actions/workflows/release.yml)
bunları npm'de yayınladığında kullanılabilir hale gelir.

## Remote Hub istemci yaşam döngüsü

`ocx connect <url> --pairing-code-stdin`, `ocx connect status`, `ocx sync` ve `ocx connect rotate --pairing-code-stdin` kullanın. `ocx disconnect` yerel durumu çevrimdışı geri yükler ancak hub anahtarını iptal etmez. Bağlıyken `ocx connect revoke --admin-token-stdin` kayıtlı `apiKeyId` değerini iptal eder; bağlantıdan sonra hub üzerindeki **Rota → API Anahtarları** kullanılmalıdır. Sırlar yalnızca stdin üzerinden geçer, argv'ye yazılmaz.
