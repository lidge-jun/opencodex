---
title: "Kombolar: yük devretme ve yük dengeleme"
description: Yük devretme veya ağırlıklı yük dengeleme için tek bir sanal modeli birden çok sağlayıcıya yönlendirin.
---

Bir **kombo (combo)**, gerçek sağlayıcı/model hedeflerinin sıralı bir listesini
sunan tek bir sanal modeldir. İstemciniz `combo/<kimlik>` ister; opencodex bir
hedef seçer, isteği o somut `sağlayıcı/model`'e yeniden yazar ve ilk hedefte
yeniden denenebilir bir arıza olduğunda başka bir hedefi deneyebilir.

Bu, aşağıdakilerden birini istediğinizde yararlıdır:

- **Yük Devretme (Failover):** bir modeli tercih edin, ancak yedekleri hazır
  tutun.
- **Yük Dengeleme (Load Balancing):** başarılı istekleri ağırlıklı gruplar
  halinde modellere veya sağlayıcılara dağıtın.

Kombolar normal sağlayıcı yönlendirmesinin önünde yer alır. `sağlayıcı/model`
seçicileri sizin için yeniyse önce [Model
Yönlendirme](/tr/guides/model-routing/) sayfasını okuyun.

## Yanıt veren modeli görme

**Modeller → Kombolar** bölümünde **Yanıtı veren modeli göster** seçeneğini açın. Varsayılan olarak kapalıdır.
Kombolarda ve dinamik yönlendirmede etiket son başarılı denemenin modelini gösterir.
Yönlendirme düzeyi istenen değerdir. Gönderilen değer doğrulanmamış olarak gösterilir. Eksik bilgi ayrıca belirtilir.

Açarken kullanılan dil ve daha sonra panelde seçilen dil bu merkezdeki yeni etiketlere uygulanır.
Kopyalarda ve geçmişte etiketler korunur. Desteklenen geçmiş aktarımında elle yazılmış aynı son ek de kaldırılabilir.
Yalnızca yerel Responses HTTP üzerinden tamamlanan normal ve akışlı Codex yanıtları etiketlenir.
WebSocket, sabit model, araç çağrıları, yapılandırılmış çıktı, iptal veya belirsiz sonuçlarda etiket eklenmez.

## 60 saniyelik hızlı başlangıç

Bu örnek, birinci olarak Anthropic ve ikinci olarak OpenAI ile `combo/main`
oluşturur. Her iki sağlayıcı da zaten var olmalı ve etkinleştirilmelidir.

```bash
ocx combo set main --targets anthropic/claude-opus-4-8,openai/gpt-5.6-sol
```

Varsayılan strateji yük devretmedir, bu nedenle normal bir istek
`anthropic/claude-opus-4-8`'e gider. Bu denemede yeniden denenebilir bir hata
olursa opencodex `openai/gpt-5.6-sol`'a geçebilir.

Sanal modeli normalde bir model kimliği sağlayacağınız her yerde kullanın:

```json
{
  "model": "combo/main",
  "input": "Explain why the sky looks blue."
}
```

Kaydedilen tanımı onaylayın:

```bash
ocx combo show main
```

:::tip
Yük devretme ve eşit ağırlıklarla başlayın. Yalnızca kasıtlı olarak trafiği
dağıtmak istediğinizde round-robin'e geçin ve yalnızca eşit dağıtım uygun
olmadığında ağırlık ekleyin.
:::

## Kombo adları nasıl çalışır?

`ocx combo set <kimlik>` komutundaki kombo kimliği bir harf veya rakamla
başlamalıdır. Daha sonra toplamda 64 karaktere kadar harfler, rakamlar, `.`, `_`
veya `-` içerebilir. Kurallı model kimliği her zaman `combo/<kimlik>` olur;
örneğin `main` kimliği `combo/main` haline gelir.

`combo/` ad alanı, kombolar yapılandırıldığı sürece ayrılmıştır. `combo` adlı
bir sağlayıcı onu işgal edemez ve bir kombo kimliği yapılandırılmış bir
sağlayıcı adını yineleyemez.

İsteğe bağlı bir takma ad, komboya farklı bir genel model adı verir. Bir takma
ad:

- bir kimlikle aynı karakterleri kullanır;
- `daily-fast` gibi yalın olabilir veya `team/daily-fast` gibi bir `/`
  içerebilir;
- `combo` olamaz veya `combo/` ile başlayamaz;
- başka bir kombo takma adını yineleyemez; ve
- normalde `gpt-`, `o1-`, `o3-`, `o4-` veya `codex-` ile başlayan yalın bir
  yerel OpenAI ailesi adı olamaz. Aşağıdaki açık Desktop uyumluluk modu tek
  istisnadır.

Bir takma ad ayarlandığında bile kurallı `combo/<kimlik>` formu yine de
çözümlenir. Kurallı arama takma ad eşleştirmesinden önce çalışır, bu nedenle bir
takma ad başka bir kombonun kurallı kimliğini devralamaz.

:::note
Takma adlar istemcilerin talep ettiği genel adı değiştirir; kombonun saklanan
kimliğini veya arkasındaki somut sağlayıcı/model seçicilerini değiştirmez.
:::

## Codex Desktop yerel izin listesi uyumluluğu

Bazı Codex Desktop sürümleri, uygulama sunucusu `model_catalog_json`'ı zaten
yükledikten sonra uzak bir yalnızca yerel `available_models` izin listesi
uygular. `Nova1/codex-gpt-5.6-sol` gibi normal yönlendirilen kimlikler daha
sonra CLI tarafından kullanılabilir ancak Desktop seçicisinde bulunmaz. Bu,
[opencodex #241](https://github.com/lidge-jun/opencodex/issues/241) tarafından
izlenen yukarı akış [Codex Desktop
hatasıdır](https://github.com/openai/codex/issues/19694).

Eşdeğer bir yönlendirilmiş hedefi denetlediğinizde, bir kombo açıkça bir yerel
slug'ı devralabilir:

```bash
ocx combo set nova-sol \
  --targets Nova1/codex/gpt-5.6-sol \
  --alias gpt-5.6-sol \
  --native-alias \
  --display-name 'Nova1 - codex-gpt-5.6-sol'
```

Bu mod kasıtlı olarak isteğe bağlıdır ve hem `--native-alias` hem de boş olmayan
bir görüntüleme etiketi gerektirir. Takma ad, bu opencodex sürümü tarafından
desteklenen yerel model kimliklerinden biri olmalıdır; yalnızca yerel aile öneki
kabul edilmez çünkü kaldırma işlemi yetkili meta verileri geri
yükleyebilmelidir. Yönlendirilen hedefin keşif yanıtı yalnızca bir model kimliği
sağladığında, uyumluluk satırı eksik bağlam, modalite ve akıl yürütme meta
verilerini değiştirdiği yerel kimlikten doldurur. Açık hedef sınırları yine de
kazanır, bu nedenle bu geri dönüş asla bir bağlam sınırını yükseltmez veya
bildirilen yetenekleri geçersiz kılmaz. Tam yönlendirme önceliğini değiştirir:
`gpt-5.6-sol` istekleri, kurallı OpenAI yerel aile rotasından önce
`combo/nova-sol`'a çözümlenir. Katalog, yinelenen yerel ve kombo satırları
değil, yapılandırılmış görüntüleme etiketine sahip tek bir yalın satır içerir.
Yalnızca yalın `gpt-5.6-sol` slug'ı yakalanır. `main/gpt-5.6-sol` gibi hesap
nitelikli satırlar ve `openai-apikey/gpt-5.6-sol` gibi sağlayıcı nitelikli
satırlar ayrı OpenAI rotaları olarak kalır; sağlayıcı nitelikli API anahtarı
rotası asla yerel takma ada düşmez.

Görünürlük anahtarları belirsiz kalmaz:

- `combo/nova-sol`, uyumluluk kombosunu keşiften gizler.
- `disabledModels` içindeki yalın `gpt-5.6-sol` girdisi, uykudaki yerel OpenAI
  satırı anlamına gelmeye devam eder; şu anda bu genel slug'a sahip olan komboyu
  gizlemez.
- En az bir yerel takma ad yapılandırıldığında, devre dışı bırakılmış yalın
  yerel satırlar `visibility: "hide"` olarak tutulmak yerine geçerli Codex
  kataloğundan çıkarılır. Bu, Desktop'ın izin listesinin göstermemesi gereken
  satırları yeniden canlandırmasını önler. Modeller sayfası yine de
  gölgelenmemiş yerel anahtarları listeler ve birini yeniden etkinleştirmek
  korunmuş veya geçerli yerel meta verilerini geri yükler.

:::caution
Yerel bir takma ad kasıtlı olarak birinci taraf gibi görünen bir model kimliğini
devralır. Yalnızca hedef operasyonel olarak eşdeğer olduğunda kullanın ve seçici
satırını dürüstçe etiketleyin. Komboyu kaldırmak bir sonraki senkronizasyonda
normal yerel yönlendirmeyi ve katalog kimliğini geri yükler.
:::

## Codex hesap ad alanı hedefleri

Bir hedefin `provider` alanı fiziksel bir sağlayıcı anahtarı yerine `codexAccountNamespaces` içinde yapılandırılmış bir seçiciyi adlandırabilir. OpenCodex bunu doğrudan `<selector>/<model>` rotasıyla aynı hesap çözümleyicisi üzerinden çözer: hedef kanonik `openai` sağlayıcısını yalnızca eşlenen kayıtlı Codex hesabıyla kullanır ve yalın yerel model kimliğini yukarı akışa gönderir. Yalnızca yalın yerel OpenAI ailesi model kimlikleri geçerlidir ve kanonik `openai` sağlayıcısı yapılandırılmış ve etkin olmalıdır.

```json
{
  "combos": {
    "two-accounts": {
      "strategy": "failover",
      "targets": [
        { "provider": "team-a", "model": "gpt-5.6-sol" },
        { "provider": "team-b", "model": "gpt-5.6-sol" }
      ]
    }
  }
}
```

İki seçici aynı modeli farklı hesaplarda adresleyebilir; yinelenen doğrulama farklı bağlamaları ayırır, ancak normal tekrarlanan `provider/model` hedefleri yine yinelenen sayılır. Hesap eksik, kaldırılmış, duraklatılmış, tükenmiş, bekleme süresinde, yeniden kimlik doğrulama gerektiriyor veya kullanılamıyorsa hedef kullanılamaz sayılır ve yalnızca başka bir kombo hedefine yük devreder; varsayılan hesaba veya aynı hedef içindeki başka bir hesaba asla geçmez. Çözülen hesap gönderim boyunca sabit kalır; eşleme değişikliği sonraki istekte uygulanır; seçici kayıtlı yapılandırmadan kaldırılırsa kombo doğrulaması başarısız olur ve yükleyici, yapılandırılmamış herhangi bir hedef sağlayıcıda olduğu gibi bu komboyu düşürür. Fiziksel sağlayıcı hedefleri değişmez.

## Bir strateji seçin

### Yük Devretme (Failover): sıralı birincil ve yedekler

`failover`, yapılandırma sırasındaki ilk uygun hedefi seçer. Bir hedef,
sağlayıcısı mevcut olduğunda, etkinleştirildiğinde, soğumada olmadığında ve
herhangi bir özel istek kısıtlamasını işleyebildiğinde uygundur. Ağırlıklar ve
`stickyLimit` bu stratejiyi etkilemez.

Bu sıra verildiğinde:

1. `anthropic/claude-opus-4-8`
2. `openai/gpt-5.6-sol`
3. `google/gemini-3-pro`

her istek Anthropic ile başlar. Yeniden denenebilir bir Anthropic hatası bu
isteği OpenAI'ye taşır; yeniden denenebilir bir OpenAI hatası onu Google'a
taşıyabilir. Bir terminal hatası kalan hedefleri denemek yerine hemen durur.

Bir sağlayıcının HTTP 400 yanıtı yine de hedefe özgü olabilir. OpenRouter'ın opak sağlayıcı sarmalayıcısı (sayısal `code: 400`, `type` yok ve `metadata.raw: "ERROR"` içeren `Provider returned error`), hedefe yerel olarak değerlendirilir ve combo'nun başarısız hedefi beklemeye almadan sonraki hedefi denemesine izin verir. Türü belirtilmiş kodsuz 400'ler, bilinen bozuk `response_format` şema hataları ve kökünde kendi sonlandırıcı kodunu bildiren bir zarf sonlandırıcı kalır; kendi atlama sinyalini bildiren bir kök (`model_not_found`, `insufficient_quota`, `usage_limit_exceeded`, `free_rate_limited`, `input_admission_refused` veya `unsupported_input_modality`) yeni bir karar eklemez ve boş kod kod yok sayılır. Bu kılavuzun ilerleyen bölümlerinde açıklanan tanınan hedef uyumsuzlukları ilerlemeye devam eder.

### Round-robin: pürüzsüz ağırlıklı gruplar

`round-robin` pürüzsüz ağırlıklı round-robin kullanır. Daha büyük bir hedef
ağırlığı, payının tamamını tek bir uzun blok olarak göndermeden bu hedefe zaman
içinde daha büyük bir pay verir. `stickyLimit`, bir sonraki ağırlıklı seçimden
önce seçilen hedefte kaç başarılı isteğin kalacağını denetler.

İki başarılı istekten oluşan gruplarla 2:1 oranında bir kombo oluşturun:

```bash
ocx combo set balanced \
  --targets anthropic/claude-opus-4-8:2,openai/gpt-5.6-sol:1 \
  --strategy round-robin \
  --sticky 2
```

Hedefleri **A** (ağırlık 2) ve **B** (ağırlık 1) olarak adlandırırsak, ilk altı
ağırlıklı seçim `A, B, A, A, B, A` olur. `stickyLimit` 2 olduğu için her seçim
iki başarılı istek boyunca aktif kalır:

| Başarılı istek | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 | 12 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Hedef | A | A | B | B | A | A | A | A | B | B | A | A |

Uzun vadeli pay hala 2:1'dir. Yeniden denenebilir bir hata geçerli yapışkan
grubu sonlandırır, bu hedefi soğutur ve aynı istek için başka bir uygun hedef
seçer.

:::caution
Ağırlıklar görecelidir, yüzde değildir. `2,1` ve `200,100` ağırlıkları aynı
oranı ifade eder. Niyeti ileten küçük değerleri tercih edin.
:::

### `random`: istek başına ağırlıklı seçim

`random`, her istek için uygun hedeflerden birini `weight` ile orantılı
olasılıkla seçer. Her istek bağımsız bir seçimdir; bu nedenle trafik,
`round-robin` stratejisinin belirleyici düzeni veya yapışkanlığı olmadan
hedeflere dağılır. `stickyLimit` bu stratejiyi etkilemez.

### `least-used`: en az başarılı isteğe sahip hedefi tercih et

`least-used`, her isteği bu opencodex sürecinin kaydettiği en az başarılı istek
sayısına sahip uygun hedefe yönlendirir. Sayaçlar yeniden başlatmada sıfırdan
başlar ve eşitliklerde yapılandırma sırası korunur. `weight` değerleri ve
`stickyLimit` bu stratejiyi etkilemez.

### `reset-window`: en yakın kota sıfırlamasını izle

`reset-window`, her isteği önbelleğe alınmış sağlayıcı kota anlık görüntüsünde
yaklaşan en yakın pencere sıfırlaması (beş saatlik, haftalık, aylık veya özel)
görünen uygun hedefe yönlendirir. Böylece ilk yenilenecek sağlayıcının kotası
kullanılır. Güncel kota verisi bulunmayan hedeflerde ve eşitliklerde
yapılandırma sırası korunur. `weight` değerleri ve `stickyLimit` bu stratejiyi
etkilemez.

Bu sıralama ve gönderim öncesi sağlayıcı elemesi, mevcut tek API anahtarının model çıkarımı kullanımının tamamına uygulanan güncel sınırlara dayanır. OAuth veya geçerli hesap özetleri, çağıranın kimlik bilgilerini ileten rotalar, birden fazla anahtar ve kimlik bilgileri ya da hedefi değişmiş anlık görüntüler, bu ön kararda yalnızca görüntüleme amaçlıdır. `Authorization`, `x-api-key` veya `x-goog-api-key` başlıkları kimlik bilgilerini geçersiz kıldığında da aynı kural uygulanır; yalnızca arama veya MCP için olan pencereler hariç tutulur. Uygun hedeflerin hiçbirinde geçerli sıfırlama bilgisi yoksa yapılandırma sırası kullanılır. Hesap seçimi ve yeniden denemelerde normal sınırlar uygulanmaya devam eder.

## Bir hedef başarısız olduğunda ne olur?

Kombo hataları **atlama (hop)** hataları ve **uç (terminal)** hatalar olarak
ikiye ayrılır.

| Sonuç | Davranış |
| --- | --- |
| HTTP 401, 403, 404, 408, 429 veya herhangi bir 5xx | Hedefi soğutun ve bir sonraki uygun hedefe atlayın. |
| Sınıflandırılmış kimlik doğrulama, abonelik, kota, hız sınırı, aşırı yük veya yukarı akış sunucu hatası | Yalnızca durum yeterli olmadığında bile hedefi soğutun ve atlayın. |
| İstemci iptali (499), `origin_rejected`, siber politika reddi veya diğer geçersiz istek | Durun ve hatayı döndürün; başka bir hedef isteği geçerli kılmaz. |
| Çıktıdan önce doğrulanan bağlam aşımı (HTTP 400 dahil) | Soğutma olmadan denenmemiş uygun hedefe geçer; hedefler tükenirse ilk doğrulanan HTTP 400 bağlam hatasını döndürür (başka durum koduyla gelen bağlam reddi de sonraki hedefe geçirir ama saklanmaz). |
| `user` alanını açıkça reddeden, `reasoning.effort`/`reasoning_effort` için desteklenmeyen değer bildiren, modele özgü görüntü girdisini reddeden (`param: input`) veya rotanın okuyamadığı girdi medyasını reddeden (`unsupported_input_modality`) yapılandırılmış HTTP 400 | Bir efor reddi için, gönderim bütçesi izin verdiği sürece aynı hedefte bir sonraki daha düşük yayınlanmış basamağı deneyin; hiçbir basamak çalışmazsa, ret tanınan bir uyumluluk kalıbıyla eşleşiyorsa çıktı taahhüt edilmeden önce bekleme süresi kaydetmeden atlayın, aksi takdirde sonlandırıcı kalın. Listelenen diğer uyuşmazlıklar bekleme süresi olmadan atlar; aşağıdaki isteğe bağlı parametre uyumluluğuna bakın. |
| Süreç içi bir bağdaştırıcının (`runTurn`) yürüttüğü Responses turunda, geçerli isteğin bildirmediği ilk araç çağrısı (herhangi bir çıktıdan ve yeniden oynatılamaz yan etkiden önce) | Hedefi bekleme süresine alır ve aynı araç kataloğuyla sonraki hedefe atlar. Görünür çıktıdan veya yeniden oynatılamaz bir yan etkiden sonra ret kesindir. Chat Completions ve Anthropic Messages istekleri değişmez. |
| Diğer sınıflandırılmamış hatalar | Durun ve hatayı döndürün. |

Atlanan bir hedef, yapılandırılmış bir `cooldownMs` yoksa şu varsayılan soğuma sürelerine girer: istek hızı sınırı kodları `1302`/`1305` için 5 saniye, tükenmiş bir kullanım penceresi (HTTP durumu ne olursa olsun, 502 dahil) veya kimlik bilgisi/faturalandırma hatası için 10 dakika, diğer tüm durumlarda 60 saniye.
Yukarı akış yanıtı geçerli bir `Retry-After` değeri içeriyorsa opencodex bunun
yerine onu kullanır; Codex sıfırlama başlıkları ve yapılandırılmış `cooldownMs` bu geri dönüşlerden önce gelir. Sayısal saniyeler ve HTTP tarihi değerleri kabul edilir ve
açık `Retry-After` gecikmesi en fazla 24 saat, sıfırlama kaynaklı, yapılandırılmış ve varsayılan soğuma süreleri en fazla 10 dakika ile sınırlandırılır.

Geçerli istek denenen aynı hedefi asla yeniden denemez. Daha sonraki istekler
soğuma süresi dolana kadar onu atlar. Henüz hiçbir hedef denenmemişse ve uygun hedef yoksa proxy
`error.code = "combo_unavailable"` ile HTTP 503 döndürür.

Doğrulanmış bir HTTP 400 bağlam reddinden sonra hedefler veya gönderim bütçesi tükenirse ilk ret
`context_length_exceeded` olarak döner; kota hataları dahil sonraki yeniden denenebilir hatalardan önceliklidir.
Kalan hedeflerin akıl yürütmeyi yeniden oynatamaması veya ücretli kullanım onayının bulunmaması da buna dahildir.
İptal, sonraki ölümcül ret ve açık geri dönüş politikası reddi hemen durdurur; onaysız ücretli hedefe istek gönderilmez.

:::note
Yük devretme kasıtlı olarak sınırlandırılmıştır. Hedefe özgü kullanılabilirlik,
kimlik doğrulama, kota ve aşırı yük hatalarına yardımcı olur; arayan hatalarını
veya politika retlerini gizlemez.
Kombo olmayan bir Responses isteğinde, izin listesindeki bir xAI politika 403'ü Codex onu taşıma hatası olarak yeniden denemeden önce HTTP 200 `incomplete/content_filter` yanıtına dönüştürülür; bkz. [xAI policy refusals](/tr/reference/proxy-formats/#xai-policy-refusals). Kombo atlamaları özgün HTTP 403'ü yine bir atlama olarak sınıflandırır.
:::

## Varsayılan akıl yürütme çabası

`defaultEffort`, combo varsayılanı null değilse ve hedefin desteklenen seviye listesi bilinen ve boş olmayan bir listeyse eksik `reasoning.effort` değerini doldurur. Yapılandırılmış değer destekleniyorsa korunur; değilse bu değeri aşmayan en yüksek desteklenen seviye, böyle bir seviye yoksa en düşük desteklenen seviye kullanılır. Liste bilinmiyor veya boşsa varsayılan eklenmez.

Varsayılan ekleme mevcut effort ve diğer reasoning alanlarını korur. Aşağıdaki yetenek normalizasyonu desteklenmeyen effort/thinking denetimlerini ayrıca kaldırabilir. Desteklenen varsayılanlar: `low`, `medium`, `high`, `xhigh`, `max`, `ultra`; alanı atlamak veya `null` kullanmak eklemeyi kapatır.


## Farklı reasoning yetenekleri

`reasoningEffortMode` varsayılan olarak `"strict"` kullanır: açıkça boş listeler dahil tüm hedeflerin effort listelerinin kesişimi yayımlanır. `"adaptive"`, karma kombolarda seçiciyi korumak için boş listeleri kesişimden çıkarır. Bilinmeyen listeler her iki modda da katalog kesişimini sınırlamaz.

Gönderim sırasında açıkça boş liste her iki modda effort ve thinking denetimlerini kaldırır; bilinmeyen liste bunları yalnızca adaptive modunda kaldırır. `reasoning.summary` ve effort dışındaki alanlar korunur. Bilinen, boş olmayan hedeflerin effort çözümü değişmez. strict modundaki bilinmeyen hedefler ve normal native Chat bilinmeyen bildirimleri çağıranın denetimlerini korur. Varsayılan değer ekleme mevcut effort değerini değiştirmez; yetenek normalizasyonu desteklenmeyen denetimleri kaldırabilir.

## Şifrelenmiş v2 alt ajan görevleri

Codex v2 alt ajanları için önemli bir sınırlama vardır ([sorun
#92](https://github.com/lidge-jun/opencodex/issues/92)). Yerel bir üst ajan,
yeni oluşturulan bir çalışanın görevini yalnızca yerel ChatGPT arka ucu için
basılmış şifreli metin olarak gönderebilir. Harici bir sağlayıcı bu yükü
okuyamaz.

Böyle bir istek için bir kombo, yeniden denenebilir bir arızadan sonra da dahil
olmak üzere uygun hedeflerini kurallı yerel ChatGPT rotalarına filtreler.
Kombonun şifre çözme yeteneğine sahip hiçbir hedefi yoksa opencodex göndermeden
önce durur ve HTTP 400 döndürür:

```json
{
  "error": {
    "type": "invalid_request_error",
    "code": "unreadable_encrypted_agent_task"
  }
}
```

Bu, görevin okunabilir talimatlar alamayacak bir sağlayıcıya gönderilmesini
engeller. Okunabilir düz metin görevleri normal kombo stratejisini kullanır.

Dört kurtarma seçeneğiniz vardır:

1. Çocuk için yerel bir ChatGPT modeli seçin.
2. Komboya kurallı bir yerel ChatGPT hedefi ekleyin.
3. Farklı sağlayıcılar arasında yetkilendirme için v1 yüzeyini kullanın.
4. Arayanı denetliyorsanız, görevi düz metin v2 `agent_message` içeriği olarak
   yeniden gönderin.

v1/base/v2 modları ve tam şifrelenmiş görev iş akışı için [Alt Ajan
Arayüzü](/tr/guides/sub-agent-surface/) sayfasına bakın.

<a id="operator-model-profiles-and-cost-tiers-for-jev"></a>

## JEV için operatör model profilleri ve maliyet katmanları

Her JEV hedefi isteğe bağlı bir `modelProfile` notu (en fazla 512 karakter) ve isteğe bağlı göreli maliyet katmanı `costTier` (`"low"`, `"medium"` veya `"high"`) taşıyabilir. Varsayılan olarak yerleşik profili olmayan bir hedef yetenekleri belirtilmemiş olarak tanımlanır. TypeSafe, System One ve model kararları notu `state.operator_notes` kanıtı olarak alır; Decisions seçim açıklamaları ham notu ekler. JEV kombosunda `decisionTrustModelProfiles: true` ayarlandığında güvenilir profil sözleşmesi arka uca göre uygulanır:

- TypeSafe ve System One: yerleşik profil yoksa kırpılmış not hedefin `instructions.model_profiles` girdisini doldurur. Yerleşik profiller yetkili kalır; operatör notu onları değiştirmeden tamamlar.
- Decisions uç noktaları: ham not yerine çözümlenmiş profil (yerleşik profil veya yoksa operatör notu) her seçim açıklamasında kullanılır.
- opencodex modeli: çözümlenmiş profil yalnızca bu anahtar açıkken her seçenek açıklamasına eklenir. Genişletilmiş model yükü veya serileştirilmiş çağrı zarfı (isteğe bağlı reasoning alanı dahil) 64 KiB'yi aşarsa arka uç, özgün kota içeren satırlardan güvenilir profil genişletmesi olmadan yeniden dener. Yeniden oluşturulan istek yalnızca 64 KiB'ye sığarsa modele iletilir; aksi halde JEV modeli çağırmadan `invalid` yedek sonucunu döndürür.

Anahtar atlandığında veya `false` olduğunda güvenilir profil genişletmesi eklenmez; maliyet katmanları da atlanırsa karar yükü değişmez.

`costTier`, operatörün atadığı isteğe bağlı göreli kaynak maliyeti katmanıdır: `"low"`, `"medium"` veya `"high"`. Mevcut olduğunda yapılandırılmış ölçütlere `cost_tier` ve açıklama ölçütlerine, Decisions seçim açıklamalarına ve model arka ucu seçenek açıklamalarına göreli maliyet ifadesi ekler. Uygunluğu, yedekleme sırasını, effort izin listelerini veya sağlayıcı faturalandırma ve kota politikasını değiştirmez. `decisionTrustModelProfiles` atlanmış veya `false` iken `costTier` atlanırsa karar yükü değişmez; `null`, API veya `--targets-file` ile `costTier` değerini temizler. Her ikisi de yalnızca JEV içindir ve isteğe bağlıdır.

```bash
ocx combo set jev-auto --decision-trust-model-profiles on --json
```

Bu komutu mevcut bir JEV kombosunda çalıştırın.

## Komboları yönetme

### Kontrol Paneli

Yerel kontrol panelini açın ve **Modeller → Kombolar** seçeneğini belirleyin.
Çalışma alanı komboları oluşturur, düzenler, yeniden adlandırır ve kaldırır;
model seçicileri gizli modelleri de içerir. Görünürlük yalnızca dış model listelerini etkiler,
kombo içindeki seçimi etkilemez; gizli bir modeli seçmek onu dışarıda görünür yapmaz.
Hedef seçicisi devre dışı sağlayıcıları, iç içe komboları ve yalnızca karar hizmeti sunan JEV sağlayıcılarını hariç tutar.

Her hedef ayrıca canlı bir kota rozeti gösterir: **Kullanılabilir**, **Kota tükendi** veya **Kota bilinmiyor**.
Düzenleyici, kota nedeniyle Kaydet ve Oluştur işlemlerini yalnızca kullanılabilir hedeflerin tümü için yapılandırılmış kimlik bilgisine ait çıkarım sınırının tükendiğini doğrulayan geçerli sunucu bilgisi varsa engeller. Yalnızca görüntüleme amaçlı hesap, model, arama ve MCP kotaları ya da eksik veya süresi dolmuş yönlendirme kanıtları bu engellemeye neden olmaz. Engelleme, ilgili sıfırlama zamanında veya verinin güncellik süresi dolduğunda sona erer ve sayfa etkin ya da görünür olduğunda yeniden kontrol edilir; Yenile, hem kombo verilerini hem de kotaları yeniden yükler.

### CLI

Birincil komutlar şunlardır:

```bash
ocx combo list
ocx combo show <kimlik>
ocx combo set <kimlik> --targets saglayici/model[:agirlik],...
ocx combo remove <kimlik> --yes
```

`set` ayrıca `--strategy`, `--sticky`, `--effort`, `--alias`, `--native-alias`,
`--display-name`, `--description` ve `--rename-from` kabul eder. Bu alanı temizlemek için
`--effort`, `--alias`, `--display-name` veya `--description` değeri olarak `-` kullanın.
`--native-alias`, şu anda desteklenen yalın bir yerel model takma adı ve boş
olmayan bir görüntüleme adı gerektirir. `create` ve `update`, `set`'in takma
adlarıdır; `delete`, `remove`'un takma adıdır; ve aynı alt komutlar `ocx route
combo` altında mevcuttur.

### Yönetim API'si

Başsız istemciler `/api/combos` üzerinde `GET`, `PUT` ve `DELETE` kullanır.
`GET` normalleştirilmiş kombo tanımlarını listeler, `PUT` bir tane oluşturur
veya değiştirir (ve birini yeniden adlandırabilir) ve `DELETE` kimlik sorgu
parametresini alır. Kimlik doğrulama ve istek/yanıt ayrıntıları [Yönetim API'si
referansı](/tr/reference/management-api/) içindedir.

Kalıcı hale getirilmiş tam yapılandırma için bkz.
[Yapılandırma](/tr/reference/configuration/).

## Yapılandırma referansı

Kombolar, kombo kimliğine göre anahtarlanan üst düzey `combos` nesnesinde
saklanır:

```json
{
  "combos": {
    "balanced": {
      "targets": [
        { "provider": "anthropic", "model": "claude-opus-4-8", "weight": 2 },
        { "provider": "openai", "model": "gpt-5.6-sol", "weight": 1 }
      ],
      "strategy": "round-robin",
      "stickyLimit": 2,
      "defaultEffort": "high",
      "alias": "team/balanced"
    }
  }
}
```

| Alan | Gerekli | Varsayılan | Kurallar |
| --- | --- | --- | --- |
| `targets` | Evet | — | Yapılandırılmış `{ provider, model, weight? }` hedeflerinin boş olmayan sıralı dizisi. Yinelenen sağlayıcı/model çiftleri reddedilir. |
| `targets[].weight` | Hayır | `1` | 1 ile 10.000 arasında tam sayı. `round-robin` ve `random` tarafından kullanılır; `failover`, `least-used` ve `reset-window` tarafından yok sayılır. |
| `strategy` | Hayır | `"failover"` | İzin verilen değerler: `"failover"`, `"round-robin"`, `"random"`, `"least-used"`, `"reset-window"`, `"jev"`. JEV yalnızca ilk uygun hedefi ve effort değerini belirler; sonraki denemeleri normal Combo fallback'i yönetir. |
| `stickyLimit` | Hayır | `1` | Yalnızca `round-robin` için geçerlidir; seçim başına 1 ile 100 arasında başarılı istek tam sayısı. |
| `defaultEffort` | Hayır | `null` | `low`, `medium`, `high`, `xhigh`, `max` veya `ultra`; yalnızca arayan çabayı atladığında ve hedef desteği bildirdiğinde uygulanır. |
| `reasoningEffortMode` | Hayır | `"strict"` | `strict` veya `adaptive`; karma yetenek kesişimini ve hedefe özel normalizasyonu seçer. |
| `alias` | Hayır | yok | İsteğe bağlı kırpılmış genel model kimliği; yukarıdaki takma ad kurallarını kullanın. Boş bir değer takma ad yok olarak saklanır. |
| `nativeAlias` | Hayır | `false` | Şu anda desteklenen yalın bir yerel `alias`'ın yönlendirme ve katalog önceliği almasına açıkça izin verin. Asla takma addan çıkarılmaz. |
| `displayName` | Hayır | yok | Sınırlı salt görüntüleme katalog etiketi. `nativeAlias` true olduğunda gerekli ve boş değildir. |
| `description` | Hayır | yok | Salt görüntüleme katalog satırı açıklaması; `displayName` ile aynı sınırlar geçerlidir. Ayarlanmazsa üretilen `Routed via opencodex → combo (combo).` metni korunur. |

## Sorun Giderme

### `combo/<kimlik>` neden 404 döndürüyor?

Kombo kimliği bilinmiyor. Yanıt, `invalid_request_error` türünde HTTP 404'tür.
`ocx combo list` çalıştırın, yazımı ve büyük/küçük harf durumunu kontrol edin ve
yönetim komutunuzun model isteklerini alan çalışan aynı opencodex örneğine
yazdığını onaylayın.

### Neden `combo_unavailable` alıyorum?

Her hedef şu anda uygun değildir: örneğin sağlayıcısı devre dışıdır,
soğumaktadır, bu istek için zaten denenmiştir veya şifrelenmiş bir v2 görevi onu
hariç tutmaktadır. Hedef sağlayıcı durumunu ve son yukarı akış hatalarını
kontrol edin. Soğuma süreleri için önce gözlemlenen `Retry-After` değerini, sonra Codex sıfırlama başlıklarını, sonra yapılandırılmış `cooldownMs` değerini izleyin; hiçbiri yoksa yukarı akış geri dönüşü uygulanır (istek hızı kodları `1302`/`1305` için 5 saniye, tükenmiş kullanım penceresi — HTTP durumu ne olursa olsun — veya kimlik bilgisi/faturalandırma hatası için 10 dakika, diğer durumlarda 60 saniye). Açık `Retry-After` en fazla 24 saat, diğer soğuma süreleri en fazla 10 dakika ile sınırlıdır, ardından
yeniden deneyin.

### Takma adım neden reddedildi?

Önce takma ad dilbilgisini ve ayrılmış adları kontrol edin. Yinelenen bir takma
ad veya geçersiz şekil HTTP 400 olarak reddedilir. İlk bölümü yapılandırılmış
bir Codex hesap ad alanı olan eğik çizgili bir takma ad HTTP 409 olarak
reddedilir; farklı bir takma ad ad alanı seçin. CLI ve kontrol paneli sunucunun
tam doğrulama mesajını görüntüler.

### Yük devretme ilk hatadan sonra neden durdu?

Hata hedefe özgü olmaktan ziyade uç (terminal) bir hataydı. Geçersiz girdiyi
düzeltin, bir politika reddini işleyin veya
reddedilen istek kaynağını düzeltin. Kombolar bu durumlar için atlama yapmaz.


## İsteğe bağlı parametre uyumluluğu

Sonlandırıcı 400 hatalarının dar bir istisnası vardır: OpenRouter'ın opak sağlayıcı sarmalayıcısı (`code: 400` içeren, `type` içermeyen ve `metadata.raw: "ERROR"` taşıyan `Provider returned error`), veya `user` alanını açıkça reddeden, `reasoning.effort`/`reasoning_effort` için desteklenmeyen değer bildiren, modele özgü görüntü girdisini reddeden (`param: input`) veya rotanın okuyamadığı girdi medyasını reddeden (`unsupported_input_modality`) yapılandırılmış hata ile tam satıcı zarfı `{"code":"invalid-argument","error":"Invalid reasoning effort."}` , çıktı başlamadan önce sonraki uygun hedefe geçebilir. Bir combo hedefi istenen akıl yürütme eforunu reddettiğinde, combo önce paylaşılan gönderim bütçesi dahilinde her ret için bir basamak olmak üzere bu hedefi bir sonraki daha düşük yayınlanmış efor basamağında yeniden dener; bu tanınan tüm efor retleri için geçerlidir. Daha düşük hiçbir basamak başarılı olmazsa, yukarıdaki şekillerden birindeki ret, reddedilen hedefi soğutmadan başka bir hedefe ilerler ve bir sonraki basamağın gönderim hakkı kalmadığında hedefin orijinal 400 hatasını korur; diğer efor retleri sonlandırıcı kalır. Medyayı `unsupported_input_modality` ile reddeden bir rota da aynı şekilde ilerler. Bunlar bu istek için uyuşmazlıklardır, hedefin sağlıksız olduğuna dair kanıt değildir. Doğrudan istekler tek efor düşürme onarımlarını korur. Uyumluluk kurtarması sessizce `none` değerini farklı bir efora dönüştürmez veya combo atlamasını rastgele geçersiz isteklere genişletmez. Güvenlik politikası reddi, iptal ve başlamış çıktı yeniden yürütülmez. Tek hedefli bir istek yine de çözülmemiş bir yukarı akış reddi döndürür.

[Canonical compatibility details](/guides/combos/#request-local-target-compatibility).

## Soğuma kurtarma rezervasyonu

`cooldownReprobe: { enabled: true }` ile etkinleştirilen kurtarma denemesi yalnızca onu ayıran isteğe aittir; diğer istekler kayıtlı soğuma sürelerine uymaya devam eder. Rezervasyon, soğuma beklemesi ve JEV seçimi boyunca korunur. Bekleme sırasında yeniden kullanılabilir olan hedef, soğuma kaydı değişmediyse tekrar denenebilir. Yeni bir soğuma kaydı o hedefin rezervasyonunu geçersiz kılar. Başarı yalnızca yanıt veren hedefin değişmemiş soğuma kaydını kaldırır; denenmeyen hedefler ve yeni hatalar soğuma kayıtlarını korur. Sağlayıcının devre dışı olması, kota, istek uygunluğu ve iptal kontrolleri geçerliliğini korur. [Ayarlar ve sınırlar](/guides/combos/#retry-all-cooled-targets-opt-in) bölümüne bakın.

## Önerilen kombolar

Kombolar çalışma alanında, birden çok sağlayıcının sunduğu model için yük devretme taslağı oluşturabilir veya mevcut komboya eksik hedef ekleyebilirsiniz. Kapatılan kartlar bu tarayıcıda gizli kalır. Hariç tutulan sağlayıcılar `config.json` dosyasındaki `comboSuggestionExcludedProviders` alanına kaydedilir. Mevcut üyeler korunur ve kullanıma göre ücretlendirilen hedeflere onay kuralları uygulanır.
