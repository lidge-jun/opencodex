---
title: Yapılandırma Referansı
description: opencodex'in yapılandırmayı nerede sakladığı, düzenlemelerin nasıl uygulandığı ve her yapılandırma alanına bağlantılar.
---

opencodex kalıcı yapılandırmasını `$OPENCODEX_HOME/config.json` içinde saklar,
normalde `~/.opencodex/config.json` konumundadır. Windows'ta varsayılan
`%USERPROFILE%\.opencodex\config.json`'dır.

## Yapılandırmayı düzenleme yolları

Göreve uygun düzenleme kanalını seçin:

- **Kontrol Paneli:** rehberli sağlayıcı, model, ajan, erişim ve depolama
  ayarları için web kullanıcı arayüzünü kullanın.
- **CLI:** `ocx init` başlangıç dosyasını oluştururken `ocx provider`, `ocx
  models`, `ocx combo`, `ocx agent` ve `ocx config` gibi komutlar sahip
  oldukları ayarları günceller veya inceler.
- **Dosya:** özel bir kullanıcı arayüzü veya CLI komutu olmayan alanlar için
  `config.json` dosyasını doğrudan düzenleyin. Dosya geçerli JSON olarak
  kalmalıdır.

Kontrol paneli, yönetim API'si ve değiştiren CLI komutlarının tümü aynı dosyaya
kalıcı hale gelir. Bu kanalları tercih edin veya elle düzenlemeden önce proxy'yi
durdurun. Çalışan bir süreç yapılandırmayı bellekte tutar, bu nedenle daha
sonraki canlı bir kaydetme, ilişkisiz el düzenlemelerini anlık görüntüsünden
yeniden yazabilir. Canlı kaydetmeler, bu yolların açık çakışma korumasına sahip
olduğu harici olarak düzenlenmiş `claudeCode` ve dinleyici bağlama alanlarını
birleştirir, ancak bu koruma her alt ağacı kapsamaz.

Dosya ayrıştırılamazsa opencodex dosyayı `config.json.invalid-<zaman-damgasi>`
olarak yedekler, konsolda uyarır ve varsayılanlarla başlar. Eksik bir dosya da
yeni yükleme varsayılanını kullanır: bir `openai` iletme sağlayıcısı.

Daha yeni bir opencodex sürümünün yazdığı dosya farklı ele alınır. Bu sürümün tanımadığı ayarlar
konsol uyarısında adlarıyla listelenir ve başka bir şeyi değiştirdiğinizde dosyada kalır. Bu kayıt,
9007199254740991 değerinden büyük bilinmeyen bir tam sayıyı yuvarlayabilir. Bilinmeyen ayar içeren bazı
bloklar, örneğin `metricsExport`, güncelleyene kadar ayarlanmamış olarak okunur ve değiştirilmeleri
reddedilir. Aynısı, varsayılan değerlerine dönen `protocols` için de geçerlidir. Diğer bloklar kullanılmaya devam eder ve değiştirildiklerinde bilinmeyen ayar korunur. Bunun iki istisnası vardır. Sunucunun kendi tuttuğu kayıtlar değiştiğinde, içlerindeki bilinmeyen ayarlarla birlikte tümüyle yenilenir. Bunlar bir hesabın duraklatma durumu, kota bekletmeleri ve bir sağlayıcının ilk model seçimidir. `apiKeys` gibi bir nesne listesinde, bilinmeyen ayar içeren bir girdinin benzersiz bir `id` değeri yoksa listedeki değişiklikler reddedilir. Yalnızca adlardan oluşan listeler ve benzersiz id taşıyan girdiler bundan etkilenmez. `egress` alanında böyle bir ayar bulunan Codex hesabı, siz güncelleyene veya
o alanı kaldırana kadar hiçbir şey göndermez. Telemetri seçimi istisnadır: bu sürüm onu okuyamazsa
sonraki kayıt onu siler. Ayarlanmamış olarak okunan bir üst düzey bloğu
değiştirmek için önce `ocx config unset <name>` ile kaldırın. `providers.<name>.requestPacing` gibi iç içe bir
bloğu `config.json` dosyasından kendiniz kaldırın.
Dosyanın tamamı daha yeni bir biçim kullanıyorsa (`openaiProviderTierVersion` 2'den büyükse) opencodex
başlamaz, nedeni ve yolu gösterir ve dosyayı değiştirmez. Kullanmak için opencodex'i güncelleyin.

Yerel `ocx config set`, `unset`, `import`, çevrimdışı `ocx effort`, özel modeller için add/remove
ve sağlayıcılar için add/remove/set-default işlemleri, mevcut `config.json` geçersiz veya okunamaz
olduğunda dosyanın baytlarını değiştirmeden işlemi reddeder. Yeniden denemeden önce
`ocx config validate` komutunu çalıştırıp dosyayı onarın. Yapılandırma zaten varsa import işlemi de
okunabilir ve geçerli bir hedef dosya gerektirir.

## Öncelik ve varsayılanlar

`config.json` içindeki geçerli değerler yerleşik varsayılanları geçersiz kılar.
Eksik isteğe bağlı alanlar, alan sayfalarında belgelenen varsayılanları
kullanır. `OPENCODEX_HOME` varsayılan yapılandırma dizinine göre önceliklidir.
`apiKey: "${PROVIDER_API_KEY}"` gibi bir ortam referansını kabul eden alanlar bu
değişkeni istek zamanında çözer. Giden proxy oluşturma için önceden ayarlanmış
bir `HTTP_PROXY` veya `HTTPS_PROXY`, üst düzey `proxy` alanına göre
önceliklidir.

Yönlendirmenin kendi sıralı çözümleme kuralları vardır; bkz.
[Yönlendirme](/tr/reference/configuration/routing/).

## Yapılandırma alanları

- [Sağlayıcılar](/tr/reference/configuration/providers/) — sağlayıcı girdileri,
  kimlik doğrulama, uç noktalar, kataloglar, izin listeleri, bağlam sınırları,
  kotalar ve sağlayıcıya özgü seçenekler.
- [Yönlendirme](/tr/reference/configuration/routing/) — `defaultProvider`, model
  çözümleme sırası, kombolar, takma adlar ve kombo çaba varsayılanları.
- [Ajanlar](/tr/reference/configuration/agents/) — çoklu ajan modu,
  yetkilendirme rehberliği, geri dönüş modelleri, yerel varsayılan
  senkronizasyonu ve çaba sınırları.
- [Sunucu ve çalışma zamanı](/tr/reference/configuration/server/) — dinleyici ve
  uzaktan erişim, kabul anahtarları, zaman aşımları, depolama, sidecar'lar,
  başlangıç davranışı ve gölge çağrılar.

## Sırları dosyanın dışında tutun

API anahtarları için `${ENV_VAR}` referanslarını tercih edin. Değişmez `apiKey`,
`apiKeyPool[].key` ve `apiKeys[].key` değerleri sırdır; bunları kaydetmeyin,
günlüklere yapıştırmayın veya paylaşmayın. OAuth ve iletme sağlayıcı
belirteçleri `config.json` yerine ayrı kimlik bilgisi depolarında saklanır.
Hesap kimlikleri ve e-postaları da gizli kalmalıdır; desteklendiğinde genel
seçici takma adlarını kullanın.

:::note[Atomik yazmalar]
opencodex, yönetilen `config.toml` ve `opencodex-catalog.json` dosyalarını
geçici bir dosya ve ardından yeniden adlandırma (`atomicWriteFile`) yoluyla
yazar. Bu, `ocx stop` ve proxy kapatma işleyicisi gibi eşzamanlı yazıcılar
Codex'i aynı anda geri yüklediğinde kısmi dosyaları önler.
Windows'ta `opencodex-catalog.json` salt okunur özniteliği taşıdığı için yeniden adlandırma
reddedilirse opencodex özniteliği kaldırıp bir kez daha dener; yine başarısız olursa ham `EPERM` yerine
`Codex catalog is read-only: <path>` bildirir.
:::


