---
title: opencode
description: opencode içerisinden yönlendirilen herhangi bir modeli kullanın — opencodex bir çalışma zamanı sağlayıcı bloğu enjekte eder ve kendi opencode yapılandırmanıza dokunmaz.
---

opencode, sağlayıcılarını ortam değişkenleri yerine birleştirilmiş JSON
yapılandırma katmanlarından okur, bu nedenle enjekte edilecek
`ANTHROPIC_BASE_URL` tarzı bir yuva yoktur. `ocx opencode` bu boşluğu doldurur:
proxy'nin çalıştığından emin olur, görünür katalogdan bir sağlayıcı bloğu
oluşturur ve bunu OpenCode'un satır içi çalışma zamanı katmanı
(`OPENCODE_CONFIG_CONTENT`) aracılığıyla enjekte eder.

## Hızlı Başlangıç

```bash
ocx opencode
```

Bu, proxy'nin çalıştığından emin olur ve bu süreç için oluşturulan
`provider.opencodex` ve `providers.opencodex` blokları enjekte edilmiş olarak opencode'u başlatır. Fazladan
argümanlar doğrudan iletilir: `ocx opencode run "hello"`.

Yönlendirilen modeller seçicide `opencodex` sağlayıcısı altında görünür:

```text
opencodex/kiro/glm-5
opencodex/gpt-5.6-sol      # yerel slug'lar öneksiz kalır
```

Öneksiz yerel OpenAI `gpt-*` satırları yalnızca kanonik `openai` sağlayıcısı etkinken ve Codex Direct modunda değilken görünür; Codex Direct modu açıkken kullanılabilir hesap nitelikli `<namespace>/gpt-*` satırları dışa aktarımda korunur. Direct modu her çağıranın kendi OpenAI kimlik bilgisini iletirken opencode proxy'nin anahtarını gönderir ve devre dışı bir `openai` sağlayıcısı proxy'nin öneksiz tüm `gpt-*` seçicilerini reddetmesine yol açar; her iki durumda da başlatıcı, yönetilen entegrasyon ve `ocx export` çalıştırılamayan bir model sunmak yerine öneksiz `gpt-*` satırlarını atlar.

## Kendi yapılandırmanız asla değiştirilmez

Başlatıcı `~/.config/opencode/opencode.json`, proje `opencode.json` /
`opencode.jsonc` veya diskteki başka bir yapılandırma katmanını kopyalamaz veya
yeniden yazmaz. Bir `provider.opencodex` veya `providers.opencodex` geçersiz kılmasını algılamak için genel
veya proje yapılandırmasını okuyabilir, mevcut sağlayıcılarınız, ajanlarınız,
tuş atamalarınız, MCP girdileriniz ve göreli `{file:…}` referanslarınız orijinal
dosyalarından çözümlenmeye devam eder.

Yalnızca bu başlatma için opencodex, oluşturulan `provider.opencodex` ve `providers.opencodex` bloklarını
OpenCode'un satır içi çalışma zamanı katmanı aracılığıyla ekler. Bu katman,
genel/özel/proje yapılandırmasından sonra birleşir ve alt süreç için yalnızca
çakışan anahtarları geçersiz kılar.

| Katman | `ocx opencode` ile Davranış |
| --- | --- |
| Genel / özel / proje yapılandırması | Tam olarak yazdığınız gibi diskte bırakılır |
| Satır içi çalışma zamanı (`OPENCODE_CONFIG_CONTENT`) | Oluşturulan `provider.opencodex` ve `providers.opencodex` bloklarını alır (devralınan satır içi yapılandırmayla birleştirilir) |
| Göreli `{file:…}` yolları | Yine de bunları ilk tanımlayan yapılandırma dosyasına göre çözümlenir |

Bir genel veya proje yapılandırması da `provider.opencodex` veya `providers.opencodex` tanımlıyorsa,
başlatıcı bilgilendirici bir not yazdırır: `ocx opencode`'dan gelen çalışma
zamanı katmanı bu başlatma için onu geçersiz kılar.

## Bloğu kendi yapılandırmanıza yerleştirme

`ocx opencode`, sağlayıcı bloğunu yalnızca bir başlatma için enjekte eder; bu da
düz `opencode`'un proxy hakkında hala hiçbir şey bilmediği anlamına gelir.
Yönlendirilen modellerin düz `opencode`'dan — veya başlatıcıdan asla geçmeyen
bir düzenleyici uzantısından — kullanılabilir olmasını istediğinizde, `ocx
export` kendi yapılandırmanızla birleştirmeniz için aynı sağlayıcı bloğunu
yazdırır:

```bash
ocx export --client opencode
```

Proxy çalışıyor olmalıdır. Komut yapılandırmayı, kurallı hedefi
(`~/.config/opencode/opencode.json` veya ayarlandığında `XDG_CONFIG_HOME`
altında), birleştirme uyarısını ve ortam dışa aktarma satırını yazdırır. Bu
dosyaya asla dokunmaz — yukarıdaki bölüm geçerliliğini korur ve bloğu
yapılandırmanıza taşımak sizin açık eyleminizdir.

:::caution[Birleştirin, asla üzerine yazmayın]
İki bloğu da — `provider.opencodex` ve `providers.opencodex` — mevcut yapılandırmanızla birleştirin. Tüm dosyanın
dışa aktarılanla değiştirilmesi diğer sağlayıcılarınızı, ajanlarınızı, tuş
atamalarınızı ve MCP girdilerinizi yok eder. `ocx export --out` tam olarak bu
nedenle mevcut bir dosyanın üzerine yazmayı reddeder, bu nedenle `--out`'u
geçici bir yola yönlendirin ve blokları kopyalayın:

```bash
ocx export --client opencode --out ~/opencodex-opencode.json
```
:::

Başlatıcının çalışma zamanı bloğunun aksine, birleştirilmiş bir blok statik bir
anlık görüntüdür: kataloğunuzu takip etmez. Bir sağlayıcı ekledikten veya model
görünürlüğünü değiştirdikten sonra `ocx export`'u yeniden çalıştırın.

Birleştirildikten sonra opencode'u başlatmadan önce kabul anahtarını dışa
aktarın. Yalnızca geri döngüye bağlı bir dinleyici anahtarı denetlemez, ancak OpenCode
ayarlanmamış bir anahtarı reddeder; orada boş olmayan herhangi bir değer yeterlidir:

```bash
export OPENCODEX_OPENCODE_API_KEY=<anahtarınız>
```

## Kabul anahtarı diske yazılmaz

Proxy bir API anahtarı gerektirdiğinde, satır içi çalışma zamanı yapılandırması
sır yerine opencode'un `{env:…}` referansını taşır. Geri döngü (loopback)
bağlantıları bu referansı `apiKey` olarak kullanır; geri döngü olmayan
bağlantılar, proxy kabulünün herhangi bir yukarı akış `Authorization`
başlığından ayrı kalması için bunu yalnızca `x-opencodex-api-key` üzerinden
gönderir.

Geri döngü örneği:

```json
"options": {
  "baseURL": "http://127.0.0.1:10100/v1",
  "apiKey": "{env:OPENCODEX_OPENCODE_API_KEY}"
}
```

Geri döngü olmayan örnek:

Bu örnek uzak istemcide elle yapılandırılır. Önce bir TLS ön ucu yapılandırın ve HTTPS URL'sini kullanın; OpenCodex TLS sonlandırmaz ve `ocx opencode` bu URL'yi otomatik bulmaz. LAN üzerinde düz HTTP, kimlik bilgisini aktarım sırasında açığa çıkarır. Alternatif olarak proxy'yi loopback üzerinde tutup yerel bir SSH tüneli kullanın. Bkz. [Veri dinleyicisi için TLS](/tr/guides/remote-hub/#giving-the-data-listener-tls).

```json
"options": {
  "baseURL": "https://proxy.example.com/v1",
  "headers": {
    "x-opencodex-api-key": "{env:OPENCODEX_OPENCODE_API_KEY}"
  }
}
```

Gerçek değer yalnızca alt süreç ortamı üzerinden iletilir.
`OPENCODEX_API_AUTH_TOKEN` önceliklidir, ardından güçlendirilmiş servis
belirteci dosyası, ardından yapılandırılmış bir API anahtarı gelir — geri döngü
olmayan bir bağlantının gerektirdiği budur.

Bir geri döngü bağlantısı (`127.0.0.1`, varsayılan) veri düzlemi anahtarı istemez.
Ancak OpenCode boş olmayan bir `apiKey` gerektirir ve ayarlanmamış bir `{env:…}` referansını
istek gönderilmeden `Missing auth credential: apiKey` ile reddeder. Yönetilen entegrasyon veya
panodaki istemci yapılandırması kimlik doğrulamasız geri döngü dinleyicisini hedeflediğinde `apiKey`
olarak gizli olmayan `opencodex-loopback` yer tutucusunu yazar; dışa aktarılacak bir şey kalmaz.
`ocx export` dahil diğer yollar referansı korur: gerektiği yerde kabul anahtarını, anahtarı denetlemeyen bir geri döngü bağlantısında ise boş
olmayan herhangi bir değeri `OPENCODEX_OPENCODE_API_KEY` olarak dışa aktarın. Yalnızca bir geri döngü URL'si,
hiçbir anahtarın denetlenmediğini göstermez: `0.0.0.0` adresine bağlı genel bir dinleyici `127.0.0.1` üzerinden
erişildiğinde de kabul edilen bir anahtar ister; SSH yönlendirmesiyle erişilen kimlik doğrulamalı bir dinleyici de
öyledir. Hedef anahtarı denetlediğinde anahtarı dışa aktarın; örneğin `hostname` geri
döngünün ötesine ayarlandığında ve istemci kimlik doğrulamasız geri döngü dinleyicisini hedeflemediğinde; bkz. [Uzaktan erişim](/tr/reference/configuration/server/#uzaktan-erişim). Bu
kabul anahtarı opencodex'in kendisine aittir ve
[Sağlayıcılar](/tr/guides/providers/) altında yapılandırılan yukarı akış
sağlayıcı anahtarlarıyla ilgisizdir.

## Geri Alma (Reverting)

Geri alınacak bir şey yoktur — `~/.opencodex` altında oluşturulmuş hiçbir
yapılandırma dosyası yazılmaz. Düz `opencode` çalıştırdığınızda kendi
yapılandırmanızı tam olarak eskisi gibi okur.

## Model sınırları

`limit.context` yalnızca katalog yetkili bir bağlam penceresi bildirdiğinde
yazılır; bildirmediğinde tüm `limit` bloğu atlanır ve opencode kendi
varsayılanlarını korur.

Çıktı sınırı, katalogdaki veya oluşturulan meta verilerdeki bilinen model sınırını kullanır. Sınır bilinmiyorsa önce `defaultMaxOutputTokens` bağlam penceresinin aşağı yuvarlanmış yarısıyla sınırlanır, ardından bu değer ile `32000` arasından büyük olan seçilir. Çıktı sınırı her zaman bağlam penceresiyle sınırlanır; `32000` altındaki bilinen sınırlar da korunur.

`opencodex` sağlayıcı bloğu her başlatmada yeniden oluşturulur, bu nedenle
içinde yapılan model başına ince ayarlar hayatta kalmaz. Bunun yerine özel
girdileri kendinize ait bir sağlayıcı anahtarı altında tutun.

## Gereksinimler

opencode kurulu olmalı ve `PATH` üzerinde bulunmalıdır:

```bash
npm install -g opencode-ai
```


