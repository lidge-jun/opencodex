---
title: Codex App model seçicisi
description: opencodex modellerinin paylaşılan Codex kataloğu aracılığıyla Codex App, Codex CLI ve Codex TUI içinde nasıl göründüğü.
---

Varsayılan `false`. `config.json` içinde `"omitDisabledNativeModels": true` ayarlayıp `ocx sync` çalıştırarak devre dışı native satırları katalogdan, önbellekten ve Codex biçimli HTTP model listesinden çıkarabilirsiniz. Çıkarmadan önce doğrulanan kalıtım şablonu routed satırların meta verilerini korur. Doğrudan isteklerin yönlendirmesi değişmez. Aşağıdaki gizleme açıklamaları varsayılan ayarlar içindir.

opencodex, Codex App'i yamalamaz. Codex CLI/TUI'nin kullandığı aynı Codex
yapılandırmasını ve model kataloğunu yazar. Uygulama sunucusu (app-server) bu
paylaşılan durumu okur, ancak bazı Codex Desktop sürümleri oluşturucuda
(renderer) ikinci bir uzak model izin listesi uygular ve yönlendirilen satırları
seçiciden kaldırabilir.

OpenAI girdileri iki kimlik bilgisi rotası kullanır: yerel Codex girişi ve ad
alanlı `openai-apikey/<model>` API anahtarı aktarımı. `codexAccountMode`'u Pool
ve Direct arasında değiştirmek tek başına seçici kimliklerini değiştirmez.
Bununla birlikte, hesap nitelikli seçici satırları `codexAccountPickerEnabled`
tarafından etkinleştirildiğinde ve `codexAccountNamespaces`, eşlenen hesapları
hala mevcut olan uygun seçicilere sahip olduğunda, opencodex eşlenen hesaplar
için ayrı `<seçici>/<yerel-openai-modeli>` satırları ekler ve yalın yerel
satırları Codex seçicisinden gizler. Seçici etiketleri, yerleşik bir hesap rolü
anlamı olmayan, kullanıcı tarafından seçilen genel adlardır. Nitelikli bir
satırı seçmek yalnızca eşlenen hesabını kullanır, aktif Havuz hesabını
değiştirmez ve hedef kullanılamadığında hesap değiştirmek yerine kapalı olarak
başarısız olur. Codex'in hesap kapsamlı kataloğu henüz opencodex'in statik
kümesinde olmayan görünür, API destekli bir OpenAI ailesi kimliği içeriyorsa,
tam kimlik uygun ana hesap seçicileri için seçici nitelikli bir satır olarak
korunur; ilgisiz bir hesaba kopyalanmaz ve yalın veya API anahtarı model
listesine eklenmez. Satır, gerçek bir katalog satırının sahip olduğu alan
şekliyle eşleştirilir, bu da hatalı biçimlendirilmiş girdileri filtreler —
önbellek kullanıcıya ait bir dosya olduğundan kimliğin bir yukarı akış
yanıtından geldiğini kanıtlamaz. Bkz. [Tam Codex hesap
seçicileri](/tr/reference/configuration/routing/#tam-codex-hesap-seçicileri).

`gpt-daybreak-blue-latest`, hesap nitelikli satırlar için bu yalnızca gözlem
kuralını takip eder ve yalın yerel izin listesine eklenmez. Ayrı, açık bir
`customModels` girdisi, kurallı Codex girişi iletme sağlayıcısı aracılığıyla
aynı modeli `openai/gpt-daybreak-blue-latest` olarak ortaya çıkarabilir:

```json
{
  "customModels": [
    {
      "id": "daybreak-codex-forward",
      "provider": "openai",
      "modelId": "gpt-daybreak-blue-latest"
    }
  ]
}
```

Yalnızca bu tam sağlayıcı, uç nokta ve model kimliği sabitlenmiş Sol yetenek
anlık görüntüsünü alır: varsayılan bağlam 272.000, otomatik sıkıştırma eşiği 244.800 tokendir. Bağlam 922.000 olarak ayarlandığında eşik 829.800 olur. Bu satır ayrıca yerel akıl
yürütme düzeylerini ve Codex araç meta verilerini devralır. OpenCodex önce hesabın `gpt-daybreak-blue-latest` erişimini doğrular,
ardından hesabın `daybreak_blue` için sunduğu en yeni modeli gönderir. OpenAI (Codex login) sağlayıcı ayarlarında belirli bir model seçilebilir. Kayıtlarda `wireModel` gönderilen modeli,
