---
title: Gelen gövde kabulü
description: Artırılmış istek gövdesi sınırlarının eşzamanlı HTTP isteklerini, yeniden denemeleri ve bellek muhasebesini nasıl etkilediği.
---

[Sağlayıcı yapılandırması referansı](/tr/reference/configuration/providers/),
tek bir gelen JSON gövdesinin çözümlenmiş azami boyutu olan `maxInboundBodyBytes`
ayarını açıklar. Varsayılan 256 MiB olarak kalır; yapılandırılan değerler 1 MiB
ile 512 MiB arasında sınırlandırılır. Sınırı değiştirdikten sonra dinleyici ve
okuyucuların aynı sınırı kullanması için proxy'yi yeniden başlatın.

Paylaşılan bütçe varsayılan olarak 1 GiB'dır. Bütçeyi artırmak, aşağıda açıklanan kuyruk ve
yanıtın yaşam döngüsü boyunca rezervasyonun tutulmasına ilişkin ödünleşimleri ortadan kaldırmaz.

## Paylaşılan bütçeyi açıkça seçin

`maxConcurrentInboundBodyBytes`, `config.json` içinde bayt cinsinden isteğe bağlı bir
**üst düzey** ayardır. Varsayılanı **1 GiB (`1073741824`)** değeridir. Ayar atlanırsa, `0` veya geçersiz bir değer verilirse bu varsayılan kullanılır.
Geçerli bir pozitif tam sayı, kullanıldığı anda **512 MiB–2 GiB (`536870912`–`2147483648`)**
aralığına sınırlandırılır. Değişiklikten sonra proxy'yi yeniden başlatın. Aynı süreçteki tüm
dinleyiciler tek bütçeyi paylaşır; bu bütçe `appOwnedMemoryBudgetMb` ayarından ayrıdır.

İstek başına 512 MiB sınırı seçip paylaşılan bütçeyi açıkça 2 GiB yapmak için bu alanları
mevcut `config.json` dosyanızın üst düzeyine ekleyin, ardından yeniden başlatın:

```json
{
  "maxInboundBodyBytes": 536870912,
  "maxConcurrentInboundBodyBytes": 2147483648
}
```

Bu, olası en yüksek bellek kullanımını artıran bir operatör seçimidir. Proxy kullanılabilir
RAM'i otomatik algılamaz veya bütçeyi buna göre seçmez.

## Sınırı artırmak eşzamanlılığı değiştirir

Etkin sınır 256 MiB'ı aştığında kapsanan her HTTP isteği, **gövdeden herhangi
bir veri okunmadan önce** istek başına etkin payın tamamını ayırmalıdır. Bu rezervasyonlar
süreç genelindeki `maxConcurrentInboundBodyBytes` bütçesini paylaşır; varsayılan
**1 GiB** değeridir.

Boyut denetimli JSON ayrıştırması tamamlanmadan önce küçük bir `Content-Length`
veya küçük bir sıkıştırılmış aktarım gövdesi rezervasyonu azaltmaz. Kabul
denetimi bu değerleri çözülmüş ya da normalleştirilmiş JSON boyutunun güvenilir
kanıtı olarak kullanmaz.

Boyut sınırları içinde başarılı JSON ayrıştırmasından sonra okuyucu,
rezervasyonu aktarımda gözlenen bayt sayısı, çözülmüş bayt sayısı ve çevirici
ölçüm için bir bütçe sağladığında mevcut normalleştirilmiş JSON ölçümünün en
büyüğüne indirir. Mevcut UTF-8 ve yeniden serileştirilmiş JSON denetimleri
korunur; girdi bayt uzunluğu daha büyük olabilen normalleştirilmiş JSON
boyutunun yerine geçmez. Rezervasyon yalnızca azalır ve başlangıçta ayrılan
istek başına payı aşmaz; daha büyük bir normalleştirilmiş JSON ölçümü bile
rezervasyonu artırmaz.

**Varsayılan 1 GiB paylaşılan bütçe** ve **istek başına 512 MiB sınırı** ile, henüz
ayrıştırılmamış **iki yükleme** tam payını ayırabilir. Önceki istekler **bir bayt** bile olsa
rezervasyon tuttuğu sürece 1 GiB'dan az yer kalır; bu yüzden aynı anda yalnızca bir tam pay daha
sığar. Dolayısıyla istek başına 512 MiB sınırında varsayılan yine eşzamanlılığı sınırlar.

`maxConcurrentInboundBodyBytes` değerini açıkça `2147483648` yapmak **2 GiB** seçer ve
ayrıştırma ile ölçüme dayalı azaltmalardan önce **her biri tam 512 MiB ayıran en fazla
4 yüklemeye** izin verir. Bu 2 GiB bütçesi ayrıştırma sonrasında sabit 4 istek sınırı değildir:
örneğin azalan rezervasyonlar sonraki kabullere yer açtığında, paylaşılan bütçe ve diğer
sınırlar izin verdiği sürece **8 çok küçük istek aynı anda yanıt akışı iletebilir**.

Azaltılan rezervasyon, asenkron çalışma ve sağlayıcı beklemeleri boyunca,
yanıt akışının sonuna (EOF), hataya veya iptal işleminin tamamlanmasına kadar
tutulur. Yalnızca ayrıştırmanın bitmesi onu serbest bırakmaz. İstemci
bağlantısı kesilirse üretici tarafındaki iptal tamamlanana kadar tutulur.
Hata, durdurma ve iptal aynı anda gerçekleşse bile tam olarak bir kez serbest
bırakılır.

Kapsanan POST uç noktaları `/v1/responses`, `/v1/responses/compact`,
`/v1/chat/completions`, `/v1/messages`, `/v1/messages/count_tokens`,
`/v1/images/generations`, `/v1/images/edits` ve `/v1/alpha/search` yollarıdır.
Görseller, arama ve belirteç sayımı mevcut yapılandırılabilir gövde başı
sınırlarını korur. xAI köprüsünden geçen görsel düzenleme istekleri için ayrıca 100 MiB sabit sınır vardır. İki sınırdan küçük olanı uygulanır. İç doğrudan çeviri ve kombo çağrıları ikinci bir HTTP alanı
ayırmaz. Yönetim, ses, bağlam geçmişi ve WebSocket sınırları değişmez.

Sıkıştırılmamış gövdelerde bu ek eşzamanlılık kapısı yalnızca etkin `maxInboundBodyBytes`
256 MiB'ı aştığında uygulanır. İstek başına ayarı atlamak veya `0` yapmak, 256 MiB varsayılanını
korur ve kapıyı kapalı tutar. `maxConcurrentInboundBodyBytes` ayarını atlamak veya sıfırlamak ise
1 GiB paylaşılan varsayılanını seçer; zaten etkin olan kapıyı devre dışı bırakmaz. Mevcut istek
sayısı ve diğer kaynak sınırları yine uygulanır.

## Sıkıştırılmış gövdeler

zstd gibi bir `Content-Encoding` taşıyan gövde, küçük bir yükleme büyük bir gövdeye açılabildiği
için istek başına sınır ne olursa olsun **her zaman** paylaşılan bütçeyi kullanır. Codex ve Remote
Link bu tür gövdeler gönderir. Sınır en fazla 256 MiB olduğunda istek, gövde okunmadan önce
**`Content-Length` değerinin dört katını**, en az 8 MiB olmak ve istek başına sınırı aşmamak üzere ayırır. `Content-Length` yoksa
istek başına sınırın tamamını ayırır. Ayrıştırmadan sonra rezervasyon ölçülen boyuta ayarlanır.
`1e20` gibi sayılar açık yazıldığında uzadığından bu boyut rezervasyonu aşabilir; rezervasyon o zaman
aşağıda açıklandığı gibi büyür.

Ayrılandan daha büyük açılan bir gövde, önce açılabileceği boyutun tamamını ayırmalıdır. Paylaşılan
bütçeyi aynı anda yalnızca bir böyle gövde aşabilir. Sonraki gövde, kuyruktaki yüklemelerin önünde yer
açılmasını bekler. 120 saniye içinde yer açılmazsa HTTP **503** ve `Retry-After: 5` ile reddedilir. Bir gövde en
fazla sıkıştırılmış boyutunun 200 katı ile 8 MiB'dan büyük olanına kadar açılabilir ve istek başına
sınırı hiçbir zaman aşamaz. Daha büyük bir gövde HTTP **413** ile, `/v1/chat/completions` üzerinde ise
**400** ile reddedilir.

## Geçici ret ile büyük gövde arasındaki fark

Payın tamamı geçici olarak ayrılamıyorsa istek, **en fazla 32 bekleyen istek
tutan FIFO kuyruğuna** girebilir; **bekleme sınırı 120 saniyedir**. Bekleme
sırasında uygulama istek gövdelerini okumaz. Ölçümle rezervasyon azalması veya son serbest
bırakma yer açtığında istekler kuyruk sırasıyla kabul edilir. Beklerken
durdurulan istek kuyruktan çıkarılır ve okunmamış gövdesi tüketilmeden iptal
edilir.

Kuyruk doluysa veya bekleme süresi dolarsa gövde ayrıştırılmadan ya da
sağlayıcıya gönderilmeden önce HTTP **503**, `Retry-After: 1` ve `server_busy`
hata kodu döner. Ret sırasında okunmamış gövdeler iptal edilir. Messages ve
belirteç sayan istemciler `overloaded_error` türünde Anthropic biçimli hata;
OpenAI uyumlu istemciler `server_error` alır. Kimlik doğrulaması ve kaynak
denetimleri kabulden ve kuyruğa girişten önce çalışır.

Yeniden deneme başlığına ve istemci geri çekilmesine uyun. Sınırlı bekleme ve
ölçülen rezervasyonlar önlenebilir kapasite retlerini azaltır, ancak tüm 503
yanıtlarını ortadan kaldırmaz. İstek başına sınırı daha da yükseltmek sürekli
kapasite tükenmesini çözmez.

İstek başına sınırından büyük gövde mevcut HTTP **413** işlemesini izler.
Bildirilen büyük boyut, meşgul ret yerine bu yolu korur.

## Nesne ve dizi sayısı sınırı

Bir JSON istek gövdesi en fazla **1.000.000 nesne ve dizi** içerebilir. Bu sınır sabittir ve `maxInboundBodyBytes` ayarından bağımsızdır. Proxy, gövdeyi ayrıştırmadan önce bunları sayar. Sınırı aşan gövdeyi HTTP **413** ile reddeder ve hiçbir sağlayıcıya bağlanmaz. `/v1/chat/completions`, okuyamadığı her gövdede olduğu gibi **400** döndürür. WebSocket istemcisi 413 durumlu bir hata mesajı alır. Zaten açık olan canlı ses bağlantısındaki mesajlar ayrı olarak işlenir.

Dizgelerin içindeki parantezler sayılmaz, bu yüzden uzun metinler ve görseller etkilenmez. Bu sınır için ölçülen en büyük gerçek oturumda yaklaşık 11.000 tane vardı. Bir istek sınıra ulaşırsa daha az veya daha basit araç tanımı gönderin ya da daha kısa bir konuşma başlatın.

## Aynı anda birden fazla çok büyük istek

**20.000'den fazla nesne ve dizi** içeren istekler, tüm süreç için geçerli olan **4.000.000** değerindeki sabit bir sınırı da paylaşır. Bir istek, gövdesi okunduğu andan yanıtı bitene kadar sayılır. Daha küçük istekler hiçbir zaman sayılmaz. Tek başına olan büyük bir istek ise her zaman kabul edilir.

Diğerlerinin yanına sığmayan büyük bir istek HTTP **503** ve `Retry-After: 5` ile reddedilir. Hiçbir sağlayıcıya bağlanılmaz ve bu ret sağlayıcı hatası sayılmaz. Belirtilen süreden sonra isteği yeniden gönderin. Hata gövdesi istemcinin kullandığı API'ye uyar. Çoğu istemci `server_busy` hata kodunu alır. Gemini istemcisi `error.code` 503 ile `error.status` `UNAVAILABLE` alır, Ollama istemcisi ise yalnızca `error` alanında bir metin alır. WebSocket istemcisi 503 durumlu ve `server_busy` kodlu bir hata mesajı alır. Reddedilen mesaj çalışan bir turu yönlendiriyor veya sürdürüyorsa o tur çalışmaya devam eder.

Aynı turu yönlendiren veya sürdüren büyük mesajlar, o tur bitene kadar toplanır. Bu yüzden başka hiçbir istek çalışmasa bile sonraki bir mesaj reddedilebilir. Proxy, diğer tüm istekler yüklerini bıraktığında mesajın sığıp sığmayacağını denetler. Sığıyorsa ret, yukarıdaki yeniden denenebilir 503 `server_busy` yanıtıdır; yalnızca mesaj reddedilir ve tur çalışmaya devam eder. Yalnızca çalışan tur sınırı yine de aşıyorsa proxy, **413** durumunu ve `inbound_body_too_large` kodunu içeren bir WebSocket hata çerçevesi gönderir. `headers` alanında `Retry-After` bulunmaz. İstemci mesajı küçültebilsin veya çalışan turu iptal edebilsin diye tur çalışmaya devam eder. Bu durumda beklemek işe yaramaz, çünkü turun kendi yeri ancak tur bittiğinde açılır.

`GET /api/system/memory`, `requestContainers` altında geçerli toplamı, en yüksek toplamı ve ret sayısını gösterir.

## Bütçe neyi ölçer?

Yapılandırılan bütçe kabul birimlerini sayar: ayrıştırma öncesinde tam payları,
sonrasında ölçülen rezervasyonları. **2 GiB veya ayarlanan miktar önceden ayrılmaz**;
bu bütçe **süreç RSS'sinin veya ayrıştırılmış nesne yığınının sınırı değildir**.
Çözümleme, dizeler, nesne grafikleri, istek kopyaları ve diğer uygulama durumu ek bellek
kullandığından gerçek bellek kullanımı bütçeyi aşabilir.

1 GiB paylaşılan varsayılanı yerine 2 GiB seçmek toplam rezervasyon payını iki katına
çıkarır. İstek başına 512 MiB sınırında bu açık tercih, ayrıştırma öncesinde iki yerine
en fazla dört tam yüklemeyi kabul eder ve olası en yüksek bellek kullanımını artırır.
Bütçeyi kurulumunuzun bellek payına göre seçin. İstek başına sınır 256 MiB veya altındaysa
paylaşılan bütçe ayarı ne olursa olsun bu ek kapı sıkıştırılmamış gövdeler için kapalı kalır.

Mümkünse istek başına varsayılan sınırı koruyun. Büyük geçmiş gerektiren bir
iş akışı için artırırken olası bellek tepe değerinin büyümesini ve sınırlı
beklemeyi hesaba katın.
