---
title: Sağlayıcı Yapılandırması
description: Sağlayıcı girdileri, kimlik doğrulama, uç noktalar, model katalogları, kotalar, bağlam sınırları ve sağlayıcıya özgü seçenekler.
---

Bir sağlayıcı, opencodex'e bir modelin nerede yaşadığını, hangi hat adaptörünü
konuştuğunu ve isteklerin nasıl doğrulandığını söyler.

## Mistral isteği başına görüntü sayısı

Mistral görüntü sınırı ve `mistralMaxImages` ayarı için [İngilizce temel başvuruya](/reference/configuration/providers/#mistral-images-per-request) bakın. Sınırlayıcıya ulaşan `image_url` öğelerinde eksik, boş veya dize olmayan başvurular giden kopyada metinle değiştirilir ve sınırı tüketmez. Çevrilen Responses isteklerinde kullanılabilir URL veya dosya kimliği olmayan `input_image` blokları ayrıştırıcı tarafından atılır. Bir ileti ya da araç çıktısı bloğunda boş olmayan `file_id` bulunup boş olmayan `image_url` yoksa medya koruması isteği Mistral gönderiminden önce reddeder; korumanın incelemediği yeniden oynatılmış bir `agent_message` içinde ise ayrıştırıcı bunun yerine `[image: <file id>]` metin işareti üretir ve bu işaret normal metin olarak gönderilip görüntü sınırını tüketmez. Sınırlayıcı yalnızca `image_url` veya `image_url.url` içindeki boş olmayan dizeleri sayar; URL sözdizimi veya erişilebilirliği doğrulanmaz. Diğer Chat hedefleri, bir model `maxImagesPerRequest` bildirmedikçe tüm görüntüleri korur.

## Özel sağlayıcılarda bağlam penceresi

Model penceresi bildirilmemiş veya yapılandırılmamışsa sırasıyla Azure meta verisi, model kimliğiyle bulunan yerleşik üretici/toplayıcı meta verisi, etkin Context cap ve 128k kullanılır. Bildirilen ve yapılandırılan değerlerin küçüğü korunur; cap üst sınır olmaya devam eder. Yerleşik sağlayıcılar değişmez. Tam kimlik önceliklidir; büyük/küçük harf ve nokta/tire varyantları yalnızca belirsiz değilse kabul edilir. Tahmin, Codex sıkıştırmasını ve Claude dahil istemci kataloglarını etkiler ancak yönlendirme için doğrulanmış kapasite sayılmaz. Aynı model adı aracının gerçek kapasitesini garanti etmez; modelContextWindows veya Context cap ile gerçek sınırı belirtin. Cap otomatik açılmaz ve modele test isteği gönderilmez. OpenAI API sınırları Codex abonelik sınırları değildir.

Bu tahmin varsayılan olarak kapalıdır; sağlayıcı başına `inferContextWindow: true` ile açılır. Ayarlanmazsa penceresi olmayan model etkin Context cap'i, ardından 128k'yı kullanır.

## GPT-6.1 Terra

[GPT-6.1 Terra](https://openai.com/index/introducing-gpt-6-1-terra/), GPT-5.6 Terra’nın halefi olarak 26 Ekim 2026’da yayımlandı. `gpt-6.1-terra`, `gpt-5.6-terra` ile birlikte kullanılabilir; varsayılan model ve alt ajan listesi değişmez. GitHub Copilot, Responses kullanır. OpenRouter kimliği `openai/gpt-6.1-terra`, bağlamı 1,050,000 ve milyon token başına giriş / çıkış fiyatı $1.00 / $5.00’dır.

Yerel Codex: varsayılan bağlam 500,000, uzun bağlam tavanı 872,000, varsayılan effort `low`; düzeyler `low`, `medium`, `high`, `xhigh`, `max`, `ultra`. Yerel `ultra`, aktarımda `max` olarak gönderilir. Yerel satır yalnızca Fast sunar.

[OpenAI API](https://developers.openai.com/api/docs/models/gpt-6.1-terra): bağlam 1,050,000, en fazla çıktı 128,000; metin/görsel girişi ve metin çıktısı; bilgi kesim tarihi 2026-06-01. Effort düzeyleri: `none`, `low`, `medium` (varsayılan), `high`, `xhigh`, `max`. Uç noktalar: `v1/responses` ve `v1/chat/completions`; araç çağrıları Responses gerektirir.

Milyon token başına: giriş $1.00, önbellek okuma $0.05, önbellek yazma $1.25 (30 dakika), çıktı $5.00. Giriş 272,000 tokenı aşarsa tüm istekte giriş/önbellek 2×, çıktı 1.5× ücretlendirilir: sırasıyla $2.00 / $0.10 / $2.50 / $7.50. Fast modu 2× ücretlidir.

## İlk kayıtta model seçimi

Yeni OAuth dışı bağlantılar, modelleri göstermeden önce güvenilir bir model listesini bekler. Models sekmesinde en az 20 benzersiz model satırı varsa tüm model anahtarları başlangıçta OFF olur; sağlayıcının kendisi ACTIVE kalır. Gerçekte OAuth veya ChatGPT girişi kullanan bağlantılar varsayılanlarını korur.

Bu kural yalnızca yeni sağlayıcı kaydında uygulanır. Güncellemeler, yeniden giriş ve anahtar değişimi mevcut seçimleri sıfırlamaz. İlk ayardan sonra gerekli modelleri Models üzerinden veya aşağıdaki CLI komutlarıyla açın. Sonradan gelen yeni modellerin ayrı politikası değişmez. `<model-id>` yerine listedeki bir ID yazın.

```sh
ocx models live --provider openrouter
ocx models enable '<model-id>'
ocx models disable '<model-id>'
ocx models provider openrouter on
```

Arayüzde kayıt veya OAuth girişi tamamlanınca Models sayfasını açan bir bilgilendirme penceresi gösterilir. CLI model yönetimi komutlarını yazdırır; JSON sonraki adımları içerir. `--no-wait` tamamlanmış değil, bekleyen girişi bildirir. Canlı model komutlarından önce proxy’yi `ocx start` ile başlatın.

## Sağlayıcı ile ilgili üst düzey alanlar

| Alan | Tip | Varsayılan | Anlamı |
| --- | --- | --- | --- |
| `providers` | `Record<string, OcxProviderConfig>` | — | Sağlayıcı adından sağlayıcı yapılandırmasına eşleme haritası. |
| `openaiProviderTierVersion?` | `2` | geçiş tarafından ayarlanır | Tek seçenek duyarlı OpenAI projeksiyonunu tamamlandı olarak işaretler. |
| `disabledModels?` | `string[]` | — | Codex kataloğundan ve `/v1/models` listesinden gizlenen, ancak doğrudan proxy çağrılarından engellenmeyen modeller. Yönlendirilen bir kimlik listelerden kaldırılır. Hesap nitelikli bir yerel kimlik yalnızca o seçici satırını gizler; yalın bir yerel GPT kimliği, yalın satırı ve o model için her hesap seçici satırını gizler. Kontrol paneli Modeller sayfası yalnızca yönlendirilen ve yalın yerel satırları gösterir; seçici nitelikli bir satırı gizlemek için doğrudan bu yapılandırma alanını kullanın. |
| `omitDisabledNativeModels?` | `boolean` | `false` | Varsayılan `false`. `config.json` içinde `"omitDisabledNativeModels": true` ayarlayıp `ocx sync` çalıştırarak devre dışı native satırları katalogdan, önbellekten ve Codex biçimli HTTP model listesinden çıkarabilirsiniz. Çıkarmadan önce doğrulanan kalıtım şablonu routed satırların meta verilerini korur. Doğrudan isteklerin yönlendirmesi değişmez. |
| `providerContextCaps?` | `Record<string, number>` | `{}` | Sağlayıcı başına etkin bağlam sınırları. Normal pencereler küçültülür; uzun pencereyi destekleyen yerel modeller yalnızca kendi desteklenen üst sınırlarına kadar genişletilebilir. |
| `providerContextCapValues?` | `Record<string, number>` | `{}` | Sağlayıcı başına son seçilen sınırlar; devre dışı bırakıldığında da saklanır. Bu değerler tek başına sınırı etkinleştirmez. Etkin değer, saklanan değerden önceliklidir. |
| `contextCapValue?` | `number` | `350000` | İlk etkinleştirmede kullanılan varsayılan değer. Sonraki etkinleştirmelerde sağlayıcının seçimi geri yüklenir. Genel değeri `setAll: true` ile güncellemek yalnızca etkin sınırları değiştirir; değer olmadan `setAll: true`, yapılandırılmış tüm sağlayıcıların sınırlarını geçerli genel değerle etkinleştirir. |
| `codexAccounts?` | `CodexAccount[]` | `[]` | Codex Auth tarafından yönetilen ChatGPT/Codex havuz hesabı meta verileri. Sırlar ayrı olarak `codex-accounts.json` içinde yer alır. |
| `pausedCodexAccountIds?` | `string[]` | `[]` | Duraklatıldığında ana `__main__` hesabı da dahil olmak üzere, devam ettirilene kadar Havuz seçiminden hariç tutulan hesaplar. Elle duraklatma ve devam ettirme, aynı hesap ve çalışma alanının mevcut ana giriş ve havuz kayıtlarını da günceller. |
| `codexAccountNamespaces?` | `Record<string, string>` | — | İsteğe bağlı olarak rastgele bir genel model seçiciden saklanan bir Codex hesap hedefine eşleme. Hesap nitelikli seçici satırları etkinleştirildiğinde, hedefi mevcut olan her seçici, Codex seçicisine ayrı `<seçici>/<yerel-openai-modeli>` satırları ekler; her satır yalnızca o hesabı kullanır. Herhangi bir seçici etkinken, yalın yerel satırlar seçicide gizlenir, ancak açıkça devre dışı bırakılmadıkça kimlikleri yönlendirilebilir kalır ve ham `/v1/models` tarafından listelenir. |
| `codexAccountPickerEnabled?` | `boolean` | harita boşken kapalı | Uygun `codexAccountNamespaces` eşlemelerinin hesap nitelikli Codex seçici satırları oluşturup oluşturmayacağını denetler. `true`, eşlenen satırların görünmesine izin verir. Boş olmayan bir haritayla atlanırsa, geriye dönük uyumluluk için etkin olarak değerlendirilir; harita boşsa kapalıdır. `false`, eşlemeleri silmeden veya tam `<seçici>/<yerel-openai-modeli>` yönlendirmesini devre dışı bırakmadan oluşturulan satırları gizler ve yalın yerel seçici satırlarını geri yükler. |
| `activeCodexAccountId?` | `string` | — | Sonraki istek için manuel olarak seçilen Havuz hesabı. Seçim iş parçacığı bağlılığını temizler; devam eden istekler yakalanan kimlik bilgilerini korur. |
| `codexAccountPriorities?` | `Record<string, number>` | — | Codex havuzu için hesap başına seçim sırası: hesap kimliği → `-100` ile `100` arası tam sayı, **daha yüksek olan daha önce kullanılır**, yoksa `0` anlamına gelir. Bu bir öncelik sırası sınırıdır, bir uygunluk sınırı değildir: seçim, zaten uygun olan hesapları hala kota payı bulunan en yüksek katmana daraltır ve `accountPoolStrategy` daha sonra bu katman içinde seçim yapar. Bir katman, yalnızca her üye sıfırdan farklı kendi etkin eşiğine (hesaba özel değer veya genel varsayılan) ulaştığında, soğumada olduğunda, yumuşak kaçınıldığında, duraklatıldığında veya yeniden kimlik doğrulama gerektiğinde atlanır — bilinmeyen kota asla bir katmanı boşaltmaz. Sıralama asla uygun olmayan bir hesabı seçilebilir yapmaz ve zaten bir hesabı olan bir iş parçacığını asla yeniden bağlamaz. Ana `__main__` hesap eşit şartlarda katılır, bu sayede Codex Desktop girişi en son tükenecek şekilde ayarlanabilir. Hiçbir girdi olmadığında havuz tam olarak eskisi gibi davranır. Hatalı biçimlendirilmiş bir harita bir konsol uyarısıyla yok sayılır (sıralama kapalı, yapılandırma onarımı yok). `ocx account priority` ve Codex Auth sayfası tarafından yönetilir. |
| `activeCodexAccountPinned?` | `string` | — | Operatörün en son elle seçtiği hesap kimliği. Ayarlandığı sürece, pin tükenme, hariç tutma, silme veya açık bir yük devretme/yükseltme ile serbest bırakılana kadar daha yüksek bir `codexAccountPriorities` katmanı onu öncelikleyemez. Sınırlı katman içindeki sıradan round-robin hareketi onu serbest bırakmaz. Herhangi bir `codexAccountPriorities` girdisi yazmak da pini serbest bırakır, böylece bir sıra var olmadan önce yapılan bir pin daha sonra ayarlanan bir pinin önüne geçemez. `GET /api/codex-auth/active`, hem geçerli hesabın sabitlenip sabitlenmediğini (`pinned`) hem de tavanı taşıyan hesabı (`pinnedAccountId`) bildirir. |
| `autoSwitchThreshold?` | `number` | `80` | Proaktif geçiş için kullanım eşiği. `quota`, bağımsız görevlerin bir sonraki isteğini yeniden değerlendirebilir. Bağlı görevler varsayılan olarak (`pool.cacheAffinity`) eşiğin ötesinde hesabını korur; hesap tükenene veya hizmet veremez hale gelene kadar kalır ve o zaman yalnızca kullanımı kesin olarak daha düşük ve gerçek kota payı olan bir hesaba geçer. `pool.cacheAffinity: false` ile bağlı görevler de bu eşikte yeniden değerlendirilir. `fill-first` bunu yalnızca bağımsız atama için tükenme noktası olarak kullanır; `round-robin` bunu yalnızca yeni/bağımsız atamalarda kullanır: etkin eşiğinin altında uygun bir hesap kaldıkça eşiğine ulaşmış veya aşmış hesapları atlar ve bağlı bir görevi bu nedenle taşımaz. Puan, bilinen en sıcak 5 saatlik, haftalık veya 30 günlük kota penceresini kullanır. `0`, yalnızca kullanıma dayalı proaktif geçişi devre dışı bırakır, bağımsız atamayı veya arıza kurtarmayı devre dışı bırakmaz. |
| `codexAccountAutoSwitchThresholds?` | `Record<string, number>` | — | Hesap başına `autoSwitchThreshold` geçersiz kılmaları: hesap kimliği → `0`–`100` tam sayısı. Kayıt yoksa genel değer devralınır; `0` yalnızca bu hesaptan kullanıma dayalı geçişi kapatır. Ana `__main__` hesabı desteklenir. Codex Auth hesap kartından yönetilir. Hesaba özel değeri etkinleştirmek, mevcut genel eşiği sabit bir hesap değerine kopyalar. `0` dahil bu değer, genel eşik daha sonra değişse de önceliğini korur. Devre dışı bırakmak `threshold: null` gönderir, kaydı siler ve mevcut genel eşikle gelecekteki değişikliklerini devralmayı yeniden etkinleştirir. |
| `accountPoolStrategy?` | `"quota" \| "round-robin" \| "fill-first" \| "reset-first" \| "preserve-long-quota"` | `"quota"` | Yeni/bağımsız Codex istekleri için atama stratejisi. Bir istek, canlı (üst iş parçacığı kimliği, kota kapsamı) bağlılığı olmadığında bağımsızdır. Oturum kimliği taşıyan isteklerin (normal Codex CLI ve App turları ile alt ajanlar dahil) veya doğrudan üst öğesine bağlanan oturumsuz isteklerin bağları, kapatma sırasında son bağlılık kaydı başarılı olursa proxy düzgün yeniden başlatıldığında 24 saate kadar boşta kalma süresiyle korunabilir. Daha derin oturumsuz zincirler ve Codex App ana girişine ait bağlar yalnızca bellekte kalır ve yeniden başlatmadan sonra yeniden atanır; çıkarma, hesap silme, yeniden giriş, çökme veya bağlılık sıfırlaması bir görevi bağımsız bırakabilir. `quota`, aktif bir hesap olmadığında en düşük kullanımlı uygun hesabı seçer, `autoSwitchThreshold` altında uygun bir aktif hesabı tutar ve eşikten sonra bağımsız bir isteği taşıyabilir. Bağlı görevler `pool.cacheAffinity`'yi izler (varsayılan açık): hesap tükenene (bilinen kullanım %100) veya hizmet veremez hale gelene kadar kalır ve o zaman yalnızca kullanımı kesin olarak daha düşük ve gerçek kota payı olan bir hesaba geçer. Bayrağı `false` yapınca bağlı bir görev eşiğinde proaktif olarak daha düşük kullanımlı uygun bir hesaba yeniden bağlanabilir; hedef kısıtı yine geçerlidir. `round-robin`, bağımsız istekleri etkin `autoSwitchThreshold` altında kalan uygun hesaplara eşit dağıtır; hepsi eşiğe ulaşmış veya aşmışsa tüm uygun hesaplara dağıtır; `fill-first`, soğuma, kullanılamama veya yapılandırılmış tükenme eşiğine kadar bağımsız istekleri aktif hesaba atamaya devam eder.  `reset-first`: Eşiğin altındaki hesaplar arasından sonraki 5 saatlik veya haftalık sıfırlaması en yakın olanı seçer. Bağlı görevler yapılandırılmış bağlılık politikasını izler. Bağımsız model kotaları kullanıma göre sıralanır. Aylık sıfırlamalar bu sıralamayı belirlemez. `preserve-long-quota`, yalnızca kısa dönem kotası olduğu kanıtlanmış hesapları, ardından haftalık, aylık ve son olarak kota yapısı bilinmeyen hesapları tercih eder. Aynı kategoride en uzun pencerenin en yakın gelecekteki sıfırlaması, eşit hesapların tümü bildiriyorsa kısa pencerenin sıfırlaması, ardından düşük kullanım tercih edilir. Önce kota payı olan hesaplara daraltır; hiçbiri yoksa en düşük kullanım seçimine döner. Uygunluk, öncelik, eşik ve bağlılığı serbest bırakma kuralları korunur; bağımsız model kota kapsamları kullanıma göre sıralanır. |
| `pool.cacheAffinity?` | `boolean` | `true` | Bağlı Codex iş parçacıkları için önbellek bağlılığı sıralaması; `pool.kernel`'dan bağımsızdır. Varsayılan olarak açıktır; anahtarı atlamak veya `true` vermek bağlamayı korur ve `false` dışındaki bir değer açık okunur. Canlı bağlama kota payından öndedir: `quota`, kullanımın `autoSwitchThreshold`'u geçmesi nedeniyle iş parçacığını taşımaz, çünkü canlı bir konuşmayı taşımak hesaba özel istem önbelleğini atar. Hesap duraklatılmış, kullanılamaz, plandan dışlanmış, kimlik bilgisi geçersiz, generation değişmiş, TTL dolmuş, 429/402 kota reddi almış veya gerçekten tükenmişse (bilinen kullanım %100) iş parçacığı yine ayrılır ve yalnızca kullanımı kesin olarak daha düşük ve gerçek kota payı olan bir hesaba geçer. Kullanımı bilinmeyen bir hesap bağlı bir görev için hedef olarak asla seçilmez. Tüm hesaplar eşiğin üzerindeyse bağlı görev yerinde kalır; daha iyi bir hedef yoktur. `false` eşiğe göre yeniden bağlamayı geri getirir; hedef kısıtı yine geçerlidir. Bağlılık bir sabitleme değil yeniden sıralamadır. |
| `accountPoolStickyLimit?` | `number` | `1` | İlerlemeden önce bir round-robin seçiminde tutulan yeni/bağımsız görev atamaları; sayaç yukarı akış başarısından sonra değil, bir görev bağlandığında ilerler. Aralık 1–100. |
| `upstreamFailoverThreshold?` | `number` | `3` | Gelecekteki yeni oturumların yük devretmesinden önceki ardışık geçici arızalar. Devre dışı bırakmak için `0` ayarlayın. Düzenli Responses ve yerel sıkıştırma gönderimleri için kanıtlanmış bağlantı öncesi DNS/TCP erişilebilirlik arızaları sağlayıcı-ana bilgisayar düzeyinde izlenir: hesap sağlığını, hesap soğuma sürelerini, iş parçacığı/oturum bağlılığını, aktif hesap seçimini veya Havuz yönlendirmesini asla etkilemez ve bu eşiğe asla sayılmaz. |
| `codexFailureWindow?` | `boolean` | `true` | 60 saniyelik geçici hata oranı, ardışık hata sayacıyla birlikte kullanılır. En az 20 örnekte oran %25 veya üzerindeyse hesap sorunlu olarak işaretlenir. En az 20 örnek varken oran 30 saniye boyunca %10 veya altında kalırsa ya da 20’den az örnek kalır ve bunların hiçbirinde hata yoksa işaret kaldırılır. Bu sinyal yalnızca yeni konuşmaları etkiler. Elle sabitleme politikası ve diğer seçim koşulları geçerliliğini korur. `false` yalnızca ardışık hata sayacını kullanır. |
| `codexPinnedTransientPolicy?` | `"hold" \| "detour-new-threads"` | `"hold"` | Elle sabitlenmiş hesap düştüğünde `hold` uyarı yazar ve kullanmaya devam eder; `detour-new-threads` yalnızca yeni iş parçacıklarını başka hesaba alır. Gönderilmiş bir tur yeniden gönderilmez. |
| `codexWsReuseAcrossTurns?` | `boolean` | `false` | Aynı hesap ve iş parçacığında Codex WebSocket'ini turlar arasında yeniden kullanır. Varsayılan kapalıdır. Açıkken meşgul soket en fazla 750 ms beklenir; model veya katman değişince en fazla 2 soket tutulur. |
| `upstreamHostCircuitThreshold?` | `number` | `0` | Yerel OpenAI iletme Responses ve sıkıştırma gönderimlerinde kanıtlanmış bağlantı öncesi DNS/TCP arızaları için isteğe bağlı devre eşiği. `0` devre dışı bırakır; `1`–`20`, bu kadar terminal mantıksal istekten sonra 30 saniyelik bir sağlayıcı-kaynak soğuma süresi açar. Açıkken istekler, hesap seçiminden veya yukarı akış gönderiminden önce `Retry-After` ile `503` alır; soğuma süresinden sonra bir yarı açık isteğe izin verilir. Zaman aşımları ve HTTP yanıtları asla sayılmaz ve herhangi bir HTTP yanıtı devreyi kapatır. Yalnızca sabitlenmiş hesabı olmayan Codex Havuz yönlendirmesi için geçerlidir; `codexAccountMode: "direct"` ve hesap nitelikli seçiciler için etkisizdir. |
| `maxInboundBodyBytes?` | `number` | `0` | Tek gelen JSON gövdesinin çözülmüş boyutunu bayt cinsinden sınırlayan istek başına ayar. Atlanırsa veya `0` ise 256 MiB varsayılanı korunur; yapılandırılan değer 1–512 MiB ile sınırlıdır. Yeniden başlatma gerekir. Aşımda `inbound_body_too_large` koduyla yerel HTTP 413 döner. Etkin sınır 256 MiB'ı aşarsa `maxConcurrentInboundBodyBytes` paylaşılan kapısı da uygulanır; yalnızca istek başına sınırı artırmak paylaşılan bütçeyi artırmaz. Kapsanan yollar ve ayrıntılar: [gelen gövde kabulü](/tr/reference/inbound-body-admission/). |
| `maxConcurrentInboundBodyBytes?` | `number` | `1073741824` (1 GiB) | Bayt cinsinden isteğe bağlı üst düzey paylaşılan kabul bütçesi; sıkıştırılmış gövdelerde her zaman, diğerlerinde yalnızca etkin `maxInboundBodyBytes` 256 MiB'ı aştığında uygulanır. Atlanan, `0` veya geçersiz değer, 1 GiB varsayılanını kullanır. Geçerli pozitif tam sayılar kullanılırken 512 MiB–2 GiB (`536870912`–`2147483648`) aralığına sınırlandırılır. Yeniden başlatma gerekir; bir sürecin tüm dinleyicileri tek bütçeyi paylaşır. Bu bir kabul hesabıdır; önceden ayrılan bellek, RSS sınırı veya RAM'e göre otomatik boyutlandırma değildir. 2 GiB için operatörün açık seçimi gerekir. Yapılandırma örneği, kuyruk ve yanıt yaşam döngüsü ödünleşimleri ve varsayılanın ayrıştırmadan önce neden yalnızca iki tam 512 MiB yüklemeye izin verdiği için [gelen gövde kabulüne](/tr/reference/inbound-body-admission/) bakın. |
| `modelCacheTtlMs?` | `number` | `300000` | Sağlayıcı başına `/models` önbelleği için tazelik penceresi. |
| `cacheRetention?` | `"none" \| "short" \| "long"` | Birinci taraf Anthropic: `"long"`; diğer Anthropic uyumlu uç noktalar: `"short"` | Anthropic istem önbelleği politikası: devre dışı, 5 dakikalık kısa ömürlü veya 1 saatlik uzatılmış. Ayarlanmadığında `api.anthropic.com` (API anahtarı veya OAuth hesap havuzları) istekleri 1 saatlik TTL kullanır; uyumlu ağ geçitleri ve sağlayıcı uç noktaları 5 dakikada kalır. Açıkça verilen değer her zaman önceliklidir. |
| `tokenGuardian?` | `OcxTokenGuardianConfig` | kapalı | İsteğe bağlı proaktif OAuth yenileme ve Codex hesabı ısınma politikası. |

Bu stratejilerde her hesabın etkin eşiği, varsa `codexAccountAutoSwitchThresholds` girdisi, yoksa genel `autoSwitchThreshold` değeridir. Sıfır yalnızca kullanıma dayalı proaktif geçişi kapatır; başlangıç bağlaması, kesin kilit, bekleme süresi, model erişim denetimleri ve hata kurtarma uygulanmaya devam eder.

Seçici adları kullanıcı tarafından seçilen genel etiketlerdir; opencodex bunlara
hiçbir hesap rolü anlambilimi atamaz. `codexAccountNamespaces` anahtarları 1–64
karakterdir, başında ve sonunda bir ASCII harf veya rakam bulunur, içinde
harfler, rakamlar, `.`, `_` veya `-` yer alır. Ayrılmış JavaScript nesne adları
reddedilir. Her değer geçerli bir havuz hesabı kimliği (asla dahili `__main__`
değil) veya Codex Desktop hesabı için `"@main"` değeridir. Sağlayıcı ve ayrılmış
`openai` / `combo` / `policy` çakışmaları büyük/küçük harfe duyarsız olarak
denetlenir; ad alanlı bir kombo veya yönlendirme profili takma adı, bir seçiciyi
ad alanı öneki olarak yeniden kullanamaz ve yapılandırılmış havuz kimlikleri
veya seçici hedefleri de bir seçiciyi yeniden kullanamaz. Ham hesap kimliklerini
ve e-postalarını gizli tutun; seçici genel addır. Tam seçim davranışı ve
önceliği için [Yönlendirme Yapılandırması](/tr/reference/configuration/routing/)
sayfasına bakın.

Codex Auth kontrol paneli kontrolü, açık bir `codexAccountPickerEnabled` alanına
sahip haritalara sahiptir. Boş bir yönetilen haritayı etkinleştirmek gizlilik
açısından güvenli seçiciler oluşturur; daha sonraki hesap eklemeleri, seçici
satırları gizliyken bile mevcut seçicileri yeniden adlandırmadan bu haritayı
genişletir. Bayrağı atlayan elle yazılmış bir harita manuel kalır ve asla
otomatik olarak genişletilmez. Bir hesabı silmek eşlemesini korur, böylece
eksikken tam rotalar kapalı olarak başarısız olur; aynı hesap kimliğini tekrar
eklemek yeni bir tane ayırmak yerine mevcut genel seçiciyi geri yükler.

## Ayrılmış OpenAI sağlayıcıları

`openai` ve `openai-apikey` sabit ayrılmış kimliklerdir.
`openai.codexAccountMode` varsayılan olarak `"pool"` değerindedir ve ana hesap
artı eklenen hesaplar arasında seçim yapar; `"direct"` yalnızca geçerli
arayan/ana girişi kullanır. API yalnızca yapılandırılmış API anahtarını veya
anahtar havuzunu kullanır. Yalın bir model veya `openai-apikey/<model>`
kullanın; rotalar arası kimlik bilgisi geri dönüşü yoktur. API GPT-5.6 satırları
1.050.000 bağlam / 922.000 maksimum girdi meta verisi taşır ve Pro sanal
kimlikleri `reasoning.mode: "pro"` ile temel hat modeline yeniden yazılır.

`openaiProviderTierVersion: 2`, geçerli tek sağlayıcılı projeksiyonu işaretler.
opencodex, sevk edilen bir v1 yapılandırmasını geçirmeden önce farklı bir yedeği
değiştirmeden `config.json.pre-openai-tiers-v2.bak` oluşturur ve bilinen eski ad
alanlı seçilmiş kimlikleri yalın kimliklere yeniden yazar.

## Sağlayıcı girdileri (`OcxProviderConfig`)

| Alan | Tip | Anlamı |
| --- | --- | --- |
| `adapter` | `string` | `openai-chat`, `openai-responses`, `anthropic`, `google`, `kiro`, `cursor`, `ollama-native`, `azure-openai` (veya takma ad `azure`) seçeneklerinden biri. |
| `cacheAffinity?` | `"auto" \| "session" \| "turn" \| "off"` | En az iki anahtarlı havuzlarda son başarılı turu sunan anahtarı tercih eder; OAuth/forward kapsam dışıdır. Varsayılan `auto`. Yerel retler bağı korur; upstream reddi yalnızca hizmet veren sağlayıcı ve kayıtla eşleşen bağı kaldırır. [İngilizce tam sözleşmeye](/reference/configuration/providers/#provider-entries-ocxproviderconfig) bakın. |
| `baseUrl` | `string` | Yukarı akış API temel URL'si. Çoğu yerleşik sabit uç nokta uyumsuzluğu yok sayar; çakışma güvenli anahtar önayarları aynı adlı daha eski özel bir hedefi korur. |
| `responsesPath?` | `string` | Anahtar kimlik doğrulamalı `openai-responses` istekleri için göreli kaynak yolu. `/` ile başlamalı ve şema, sorgu veya parça içermemelidir. |
| `chatCompletionsPath?` | `string` | `openai-chat` istekleri için göreli kaynak yolu; `responsesPath`'in aynasıdır ve aynı şekil kurallarına tabidir. Bir upstream Chat Completions ve Responses'u farklı öneklerde sunduğunda gereklidir: model başına wire override adaptörü değiştirir ve `baseUrl`'e dokunmaz, bu yüzden bu ayar olmadan etkin bir Chat isteği Responses base'e gönderilir. Gönderilen örnek Z.AI'dir. |
| `upstreamWebsocket?` | `boolean` | `openai-responses` istekleri için isteğe bağlı upstream Responses WebSocket aktarımıdır (varsayılan `false`). Yalnızca first-party `https://api.openai.com/v1` upstream'i için geçerlidir; özel sağlayıcı uç noktaları her zaman sınırlı HTTP/SSE kullanır, çünkü Bun gelen WebSocket iletisinin tamamı ayrılmadan önce boyut sınırını uygulayamaz. Kanonik ChatGPT `openai` sağlayıcısında bu alanı atlamak uygun turlarda upstream WebSocket'i kullanır, `false` akışlı turları HTTP/SSE üzerinden gönderir ve `true` reddedilir; `false` iken yerel tur ortası yönlendirme ve enjeksiyon kullanılamaz. Bu alan istemci tarafı `websockets` ayarından bağımsızdır ve ne uç noktayı ne de kimlik bilgisini değiştirir. Düz HTTP SSE olarak kalır; Responses dışı yollar ve `openai-chat` istekleri HTTP'de kalır. |
| `upstreamWebsocketCooldown?` | `boolean` | Varsayılan olarak kapalı. Kanonik havuz Codex (`openai` forward sağlayıcısı, havuz modu) WebSocket hattı için süreç-yerel isteğe bağlı aktarım ilkesi. Normal WebSocket uygunluğundan sonra ve bir soket alınmadan önce, 300 saniyelik kayan pencere içindeki iki farklı nitelikli bağlantı kopması (gönderimden sonra, herhangi bir upstream uygulama olayından önce soket kapanması veya hatası), sınırlı bir `x-codex-window-id` varsa o konuşma penceresine, yoksa nihai havuz hesabına göre 120 saniyelik HTTP/SSE tercihi açar. Kanonik hedef ve etkin çıkış rotası da anahtara dahildir. Çevirme hataları, çağıran iptalleri, yerel son tarihler, protokol retleri, kota hataları ve olay sonrası kopmalar sayılmaz; ilk upstream uygulama yanıtı (`error` dahil; meta veri veya kota kontrol çerçeveleri sayılmaz) terminal tamamlanmayı beklemeden başarı olarak sonuçlanır ve durumu temizler, HTTP sonuçları WS kanıtı sağlamaz ve tercih süresi dolduğunda nesil etiketli tek bir yoklama izin verilirken eşzamanlı turlar HTTP'de kalır. Yalnızca eksiksiz ve yeniden oynatılabilir HTTP gövdeleri yönlendirilir; açık HTTP, yalnızca WS'ye özel devamlar ve etkin yerel tur ortası yönlendirme veya enjeksiyon asla yönlendirilmez. HTTP tercihi sırasında olağan turlar, yalnızca WebSocket'e özel olduğu için yerel tur ortası yönlendirme veya enjeksiyonu kullanamaz. Gelecekteki soğumaları kapatmak için bayrağı `false` olarak kaydedin; yeniden başlatma yalnızca mevcut sürecin geçmişini temizler. Durum yalnızca bellekte tutulur, 512 anahtarla sınırlıdır, zamanlayıcı ve kalıcılık yoktur. Bu seçeneği olmayan bir sürümde sonraki tam sağlayıcı üzerine yazması kayıtlı değeri kaybedebilir. Her API anahtarının kendi durumu vardır ve anahtarsız yerel istekler tek bir durumu paylaşır. Günlükler sayfası bu turları "son bağlantı kopmaları" nedeniyle HTTPS/SSE olarak gösterir. Yalnızca WebSocket isteklerini yeniden yazan bir upstream eklentisi bu turları görmez. |
| `supportsServiceTier?` | `boolean` | Üç durumlu `service_tier` yeteneği. `true`: hızlı mod enjekte edebilir ve arayan değerleri korunur. `false`: alan kaldırılır ve asla enjekte edilmez (desteklemediği belgelenen yukarı akış bunu almamalıdır). Yok: sağlayıcı sınıflandırılmamıştır — arayan tarafından sağlanan değerler dokunulmadan korunur ve hızlı mod asla enjekte etmez. Kayıt defteri kurallı OpenAI'yi (`true`), DeepSeek'i ve Volcengine Ark'ı (`false`) sınıflandırır; bunu yalnızca katmanları gerçekten destekleyen özel ağ geçitleri için açıkça ayarlayın. |
| `preserveResponsesReasoningContent?` | `boolean` | Düz metin akıl yürütme içeriğini boşaltmak yerine (boşaltma ChatGPT arka ucunun kuralıdır) tekrarlanan Responses akıl yürütme öğelerinde tutun. DeepSeek gibi sözleşmesi akıl yürütme tekrarını kabul eden yukarı akışlar için etkinleştirin. Proxy tarafından basılan `ocxr1` zarfları her zaman kaldırılır. |
| `messagePhaseInference?` | `boolean` | Varsayılan olarak kapalıdır. Doğrudan iletilen Responses akışlarında eksik `commentary`/`final_answer` mesaj fazlarını çıkarır. `omlx` önayarı alan atlandığında `true` atar, açık bir `false` bunu kapatır. Başka bir adla kaydedilen sağlayıcı (örneğin ikinci bir oMLX sunucusu) `true` değerini açıkça ayarlamalıdır. |
| `disabled?` | `boolean` | Sağlayıcıyı diskte tutun ancak yönlendirmeden ve model/katalog listelerinden hariç tutun. |
| `apiKey?` | `string` | API anahtarı veya istek zamanında çözümlenen bir `${ENV_VAR}` / `$ENV_VAR` başvurusu. |
| `apiKeyTransport?` | `"x-api-key" \| "bearer"` | Anthropic anahtar başlığı stili. Varsayılan olarak yerel `x-api-key`; yalnızca anahtar kimlik doğrulamalı `anthropic` sağlayıcıları için geçerlidir. |
| `apiKeyPool?` | `ApiKeyPoolEntry[]` | Çoklu anahtar havuzu. `apiKey` aktif girdiyi yansıtır; her öğe `id`, `key`, isteğe bağlı `label` ve isteğe bağlı sayısal `addedAt` değerine sahiptir. |
| `defaultModel?` | `string` | Bu sağlayıcı açık bir model olmadan seçildiğinde kullanılan model. |
| `models?` | `string[]` | Başlangıç/geri dönüş model listesi. `liveModels: false` iken boş olmayan `models` listesini `retainModels` izler; `models` boşsa veya atlanmışsa önce yapılandırılmış `defaultModel`, sonra `retainModels` kullanılır. Yinelenen kimliklerin yalnızca ilk geçtiği konum korunur. |
| `liveModels?` | `boolean` | Başlatmada/senkronizasyonda canlı kataloğu getirin (varsayılan `true`). Özel sağlayıcılar `${baseUrl}/models` kullanır; yerleşikler bir kayıt defteri URL'si ve filtresi kullanabilir. |
| `modelDiscovery?` | `{ profile?: "codex-catalog", skipInvalidRows?: boolean }` | Özel HTTP sağlayıcılarında `codex-catalog`, isteğe `client_version` ekler ve `models[]` içindeki `slug` ile `context_window` alanlarını okur. Standart biçim için `profile` alanını atlayın. `/models` listesi hatalı satırlar içeren bir ağ geçidi için canlı keşif uyumluluğu. Varsayılan olarak tek bir geçersiz satır tüm listeyi reddeder ve uyarı ilk geçersiz satırı ve geçersiz satır sayısını belirtir. `skipInvalidRows: true` ile nesne olmayan ya da id'si eksik, metin olmayan, boş veya başka biçimde geçersiz satırlar atlanır; tek seferlik bir uyarı yalnızca atlanan sayıyı bildirir, satır içeriğini asla. Boyut ve satır sayısı sınırları alınan tüm satırları sayar; tekilleştirme, sağlayıcı filtreleri ve id öneki kaldırma kalan satırlara uygulanır. Satırlar atlanıp hiç satır kalmazsa liste boş katalog sayılmaz, yine reddedilir. Aynı hedefe yapılan ve alanı atlayan bir kayıt onu korur; başka bir hedefe taşıma onu düşürür. Yeni model politikası durumunu tutan üst düzey `modelDiscovery` bloğuyla ilgisi yoktur. |
| `selectedModels?` | `string[]` | Keşiften sonra katalog izin listesi. Boş olmaması yalnızca bu kimlikleri gösterir; boş veya atlanmış olması keşfedilen tüm modelleri gösterir. |
| `contextWindow?` | `number` | Yukarı akış meta verileri olmadığında sağlayıcı genelinde bağlam geri dönüşü; aksi takdirde daha küçük canlı meta verileri koruyan bir sınır. Modeller kontrol paneli bunu `providerContextCaps` alanından ayrı olarak gösterir. |
| `modelContextWindows?` | `Record<string, number>` | Model başına bağlam geri dönüşleri/sınırları. Bunlar `contextWindow`'u geçersiz kılar: bilinmeyen bir pencere yapılandırılmış değeri kullanırken, daha küçük canlı meta veriler yetkili kalır. |
| `inferContextWindow?` | `boolean` | Yalnızca özel sağlayıcılar, varsayılan kapalı. `true`, eksik pencereyi yerleşik model meta verisinden doldurur; bu bir tahmindir, aracının doğrulanmış kapasitesi değildir. |
| `modelInputModalities?` | `Record<string, string[]>` | Model başına girdi ipuçları, örn. `["text"]` veya `["text", "image"]`. |
| `modelMaxInputTokens?` | `Record<string, number>` | Katalog otomatik sıkıştırma ipuçları için kullanılan pozitif model başına maksimum girdi sınırları. |
| `modelAutoCompactTokenLimits?` | `Record<string, number>` | Model başına pozitif güvenli tamsayı biçiminde yumuşak otomatik sıkıştırma bütçeleri. Değerler yalnızca bağlamın veya maksimum girdinin etkin %90 zarfını düşürebilir ve etkin bir bağlam penceresi çözümlenemiyorsa yayımlanmaz. Canonical `openai` için anahtarlar, sağlayıcı veya hesap seçici öneki olmadan desteklenen tam yerel model kimlikleri olmalıdır. Sağlayıcı PATCH girdileri birleştirir; bir anahtarı `null` yapmak o anahtarı siler, alanın tamamını `null` yapmak haritayı temizler. Bu `null` silme işaretleri yalnızca PATCH içindir. Katalogda kalan yerel OpenAI modellerinde sınırı yükselttiğinizde veya kaldırdığınızda opencodex, yalnızca model, bağlam penceresi ve düşürülmüş eşik kayıtla eşleşiyorsa eşiği yeniden hesaplar. Başlangıçta daha düşük olan, dışarıdan değiştirilen veya düşürüldüğüne dair kayıt bulunmayan düşük eşikleri korur. Bağlam penceresinin boyutu değişmez. |
| `defaultMaxOutputTokens?` | `number` | İstemci `max_output_tokens` değerini atladığında sağlayıcı genelinde `openai-chat` geri dönüşü. Çıktı sınırı bilinmiyorsa DSH `maxTokens` alanını atlar. Sınır gerektiren istemciler için `min(context, max(32000, min(defaultMaxOutputTokens, floor(context / 2))))` kullanılır. |
| `modelMaxOutputTokens?` | `Record<string, number>` | Pozitif model başına `openai-chat` geri dönüş bütçeleri; tam/kalıp eşleşmeleri sağlayıcı varsayılanını yener. |
| `modelCosts?` | `Record<string, ProviderCostOverlay>` | Sağlayıcının tam yukarı akış model kimliğine göre anahtarlanan model başına görüntüleme fiyatları (1M token başına USD) — bir sağlayıcı tanımlayıcısı veya yönlendirilen `provider/model` etiketi değil, örn. `{ "deepseek-v4-flash": { "input": 0.14, "output": 0.28, "cacheRead": 0.0028, "cacheWrite": 0 } }`. Herhangi bir model kimliği geçerli bir anahtardır — özel sağlayıcılar `openai-chat` adaptörü aracılığıyla herhangi bir OpenAI uyumlu uç noktayı hedefleyebilir ve yerel veya dahili sağlayıcı kimlikleri yerleşik kataloglarda bulunmasalar bile çalışır. Kullanıcı tarafından yapılandırılan fiyatlar Günlükler `~$` ve Kullanım tahminlerinde yerleşik katalogları yener; geçmiş girdiler geçerli katmandan yeniden fiyatlandırılır, bu nedenle bir fiyatı düzenlemek geçmiş toplamları değiştirebilir. Geri dönüş sırası: kullanıcı `modelCosts` → jawcode kataloğu → beklenen fiyat katmanı → model düzeyinde satıcı geri dönüşü ve kullanıcının açıkça sıfır olarak belirlediği oranlar bilinen sıfır maliyetli bir tahmin üretir; otomatik fiyatlandırmaya dönmek için model girdisini silin. Tamamen sıfır katalog fiyatları bir sonraki kaynağa geçmeye devam eder. Her oran en fazla 1.000.000 (1M token başına USD) olan negatif olmayan sonlu bir sayı olmalıdır; aralık dışı satırlar yönetim sınırı tarafından reddedilir ve yükleme sırasında bırakılır. Yalnızca görüntüleme zamanı tahmini: katmanlar yönlendirmeyi, hesap seçimini, kotaları veya faturalandırmayı asla etkilemez. |
| `headers?` | `Record<string, string>` | Ek yukarı akış başlıkları. Yetkilendirme, çerezler, API anahtarı başlıkları, gömülü yeni satırlar ve geçersiz adlar reddedilir. Bağlantı testleri dâhil `jev-decision` hizmetine yapılan istekler bu başlıkları ve `requestPacing` ayarını yok sayar, `User-Agent: opencodex` kullanır. |
| `openRouterRouting?` | `OpenRouterProviderRouting` | Varsayılan OpenRouter `order`, `only` ve `allowFallbacks` tercihleri; yalnızca `openai-chat` ile kurallı OpenRouter için geçerlidir. |
| `modelOpenRouterRouting?` | `Record<string, OpenRouterProviderRouting>` | Sağlayıcı genelindeki OpenRouter tercihinin yerini alan tam model kimliği geçersiz kılmaları. |
| `vercelGatewayRouting?` | `VercelGatewayRouting` | Varsayılan Vercel AI Gateway `order`, `only` ve `sort` (`"cost"` \| `"ttft"` \| `"tps"`) tercihleri; yalnızca `openai-chat` ile kurallı Vercel AI Gateway için geçerlidir. |
| `authMode?` | `"key" \| "forward" \| "oauth" \| "local"` | Kimlik doğrulama modu (varsayılan `key`). OAuth/abonelik kimlik bilgileri `config.json` dışında saklanır; `local`, kayıt defteri girdisi izin veren sağlayıcılarla sınırlıdır. |
| `connectTimeoutMs?` | `number` | Bu sağlayıcının yanıt başlıkları için bekleme sınırı (milisaniye). 0 ile 2147483647 arasındaki tam sayıları kabul eder. Desteklenen yollarda `0` zamanlayıcıyı kapatır. Alan ayarlanmazsa genel değer kullanılır. Sağlayıcıya özel değeri kaldırmak için `PATCH /api/providers?name=<provider>` isteğinde `null` gönderin. |
| `stallTimeoutSec?` | `number` | Sağlayıcıya özgü hareketsizlik sınırı (saniye). Adaptör üzerinden yönlendirilen akışlarda zamanlayıcı, adaptörün ayrıştırdığı sağlayıcı olayları arasındaki süreyi ölçer. Değeri, olaylar arasında beklenen en uzun süreden daha yüksek ayarlayın. 0 ile 2147483 arasındaki tam sayıları kabul eder. Desteklenen yollarda `0` zamanlayıcıyı kapatır. Alan ayarlanmazsa genel değer kullanılır. Sağlayıcıya özel değeri kaldırmak için aynı PATCH isteğinde `null` gönderin. Responses passthrough istekleri genel zaman aşımı ayarlarını kullanır. |
| `codexAccountMode?` | `"pool" \| "direct"` | Yalnızca kurallı `openai`; varsayılan olarak Pool. Direct havuz durumunu atlar. |
| `codexDaybreakModel?` | `string` | Bu ayar yalnızca yerleşik Codex oturum açma sağlayıcısında (`providers.openai.codexDaybreakModel`) kullanılabilir. API bu alanı diğer sağlayıcılarda reddeder. OpenCodex, dosyada başka bir sağlayıcının ayarlarına eklenen bu alanı uyarıyla yok sayar. Codex oturumunda Daybreak Blue için kullanılacak model. Belirtilmezse seçilen hesabın Blue için doğruladığı en yeni model kullanılır. Sabitlenen model kullanılamıyorsa üretim başlamaz. Elle düzenlenen dosyada model kimliği hatalıysa uyarı verilir ve otomatik seçim kullanılır. Yeni geçersiz değerler kaydedilemez. Vekil `access_programs.cyber=daybreak_blue` isteğinde bulunur. |
| `refreshPolicy?` | `"proactive" \| "lazy-only" \| "disabled"` | Bu OAuth sağlayıcısının Token Guardian politikasını geçersiz kılın. |
| `reasoningEfforts?` | `string[]` | Bildirilecek ve gönderilecek sağlayıcı genelinde Codex akıl yürütme etiketleri. `google` adaptör sağlayıcıları için yapılandırılmış bir merdiven `thinkingLevel` yeteneğini de iddia eder: doğrudan ve Vertex görsel olmayan istekleri seçilen çabayı `generationConfig.thinkingConfig.thinkingLevel` olarak gönderirken, Cloud Code Assist zarfa özgü yolunu kullanır. |
| `modelReasoningEfforts?` | `Record<string, string[]>` | Model başına etiketler. Boş bir liste çaba denetimini gizler. `reasoningEfforts`'ta olduğu gibi, yapılandırılmış her `google` adaptör merdiveni `thinkingLevel` yeteneğini iddia eder; doğrudan ve Vertex görsel olmayan istekleri düz Gemini yolunu kullanırken, Cloud Code Assist bunu istek zarfı altında gönderir. |
| `modelSupportsReasoningSummaries?` | `Record<string, boolean>` | Özetlerin bildirilmesini durdurmak ve özet teslim alanlarını kaldırmak için bir modeli `false` olarak ayarlayın. |
| `modelReasoningSummaryDelivery?` | `Record<string, "sequential" \| "sequential_cutoff" \| "concurrent" \| "concurrent_cutoff">` | Model başına Responses teslim enum'ı; mevcut bir teslim alanını yeniden yazar. |
| `modelAdapters?` | `Record<string, string>` | Karışık hatlı ağ geçitleri için model başına `openai-chat` veya `openai-responses` hat geçersiz kılma. Açık girdiler kayıt defteri varsayılanlarını yener. OpenCode Go önayarı, kardeş modelleri belgelenmiş hatlarında bırakırken `gpt-5.6-luna` için Responses'ı seçer; DeepSeek, `deepseek-v4-flash` için yerel Responses seçebilir; ve GitHub Copilot, modeller (`gpt-5.3-codex`, `gpt-5.4`, `gpt-5.4-mini`, `gpt-5.5`, `gpt-5.6-luna`, `gpt-5.6-sol`, `gpt-5.6-terra`, `gpt-6.1-sol`, `gpt-6.1-terra`, `gpt-6-astra`, `grok-4.5`, `grok-4.6`, `mai-code-1.1-flash`, `mai-code-1-flash-picker`) için yalnızca Responses varsayılanlarını bildirir çünkü bu modeller ajan trafiği için `/chat/completions`'ı reddeder. `gpt-6-sol`, `gpt-6-luna`, `gpt-6.2-sol`, `gpt-6.2-astra`, `gpt-6.3-astra` da önleyici yerleşik varsayılan olarak Responses kullanır; bunlar için ret gözlemlenmedi ve GPT-6.2/6.3 modellerinin Copilot'ta listelenmesi doğrulanmadı. Yerleşik varsayılanı olmayan modeller (örneğin `gpt-5.4-nano`) burada dahil edilebilir. Tek hatlı yukarı akış pinleri ve kurallı ChatGPT iletme geçersiz kılmaları reddeder. |
| xAI Responses katılımı (panel) | anahtar | Yalnızca `xai` için `grok-4.5` ve `grok-4.6` `modelAdapters` girdilerini atomik olarak ayarlar veya temizler. Tek girdi, sonraki anahtar yazımı ikisini eşitleyene kadar karma durum olarak görünür. Diğer geçersiz kılmalar ve katman davranışı değişmez. Grok 4.7, OAuth üzerinde kayıt defteri hat varsayılanıyla Responses kullanır ve açık `modelAdapters["grok-4.7"] = "openai-chat"` girdisiyle Chat’e geçirilebilir. |
| `xaiResponsesXSearch?` | `boolean` | Varsayılan olarak devre dışıdır. Bir xAI Responses hedefinde, yalnızca canlı bir `web_search` aracı son istek normalleştirmesinden sağ çıktığında sağlayıcı tarafından barındırılan `x_search` bildirimini ekler. Mevcut bildirimler yinelenmez, çağıranın `tool_choice`/`allowed_tools` seçicileri hiçbir zaman genişletilmez ve bu, web araması yardımcı hizmetinin `search.xSearch` seçeneklerinden ayrıdır. |
| `modelPreferHostedTools?` | `Record<string,string[]>` | Barındırılan bir araç ad alanı ayıran iletme harici Responses ağ geçitleri için tam model dahil etme. Şu anda yalnızca `["image_generation"]` kabul eder; eşleşen bir model `openai-responses` hattını kullanmalı ve bu barındırılan aracı desteklemelidir. Çakışan istemci `image_gen` bildirimlerini kaldırır ve arayan araç seçimini korumak için seçicilerini yeniden yazar. OpenAI API sanal `-pro` modelleri için önce seçilen genel kimlik eşleştirilir ve çözümlenen temel hat model kimliği bir geri dönüştür. `modelAdapters` önce genel kimliği, ardından temel kimliği çözer; ikinci çözümleme son hattı belirler. Diğer modeller normal takma ad davranışını korur. |
| `annotateEmptyToolOutputs?` | `boolean` | Mevcut fakat boş bir araç sonucunu modele ulaşmadan önce kısa bir işaretle değiştirir; böylece boş sonuç eksik sonuç olarak yorumlanmaz. Boş dizelere ve yalnızca metin parçalarından oluşan dizilere uygulanır; görsel, dosya ve şifrelenmiş parçalara hiçbir zaman dokunulmaz. Yerleşik kayıt defterindeki DeepSeek için varsayılan değer `true`dur; diğer durumlarda ayarlanmamıştır. Bir sağlayıcıyı kapsam dışında bırakmak için `false` olarak ayarlayın — açık bir `false` değeri, alanı içermeyen sonraki düzenlemelerde korunur. `PATCH /api/providers?name=<provider>`, geçersiz kılmayı temizleyip kayıt defteri varsayılanı davranışına dönmek üzere `true`, `false` veya `null` kabul eder. |
| `reasoningEffortMap?` | `Record<string, string>` | Akıl yürütme etiketleri için sağlayıcı genelinde hat takma adları. Bir etiketi `"__omit__"` olarak eşlemek, akıl yürütme alanını yukarı akış isteğinden tamamen çıkarır (örneğin derin mod için `reasoning_effort` alanının atlanmasını gerektiren Ollama modelleri için). |
| `modelReasoningEffortMap?` | `Record<string, Record<string, string>>` | Akıl yürütme etiketleri için model başına hat takma adları. Bir etiketi `"__omit__"` olarak eşlemek, akıl yürütme alanını yukarı akış isteğinden tamamen çıkarır. |
| `reasoningWireFormat?` | `"gateway-object"` | `reasoning_effort` yerine `reasoning: { enabled, effort }` kabul eden OpenAI uyumlu ağ geçitleri için. ClinePass önayarı bunu otomatik olarak ayarlar. |
| `noReasoningModels?` | `string[]` | Akıl yürütme/düşünme parametrelerini reddeden modeller. |
| `noTemperatureModels?` | `string[]` | Arayan tarafından belirtilen `temperature` değerini reddeden modeller. |
| `noTopPModels?` | `string[]` | Arayan tarafından belirtilen `top_p` değerini reddeden modeller. |
| `noStopModels?` | `string[]` | Arayan tarafından belirtilen `stop` değerini reddeden modeller. `openai-chat` bağdaştırıcısı, Chat geçişi ve Responses geçişi bu kimlikler için alanı göndermez. Yerleşik `xai` ön ayarı, xAI belgelerine göre bunu reddeden akıl yürütme modellerini (`grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-4.20-multi-agent-0309`, `grok-4.20-0309-reasoning`, `grok-build-0.1`) burada listeler; `grok-4.20-0309-non-reasoning`, `grok-composer-2.5-fast` çağıranın `stop` değerini korur. |
| `noPenaltyModels?` | `string[]` | Varlık/frekans cezalarını reddeden modeller. Yerleşik `xai` ön ayarı, xAI belgelerine göre bu değerleri reddeden akıl yürütme modellerini (`grok-4.7`, `grok-4.6`, `grok-4.5`, `grok-4.3`, `grok-4.20-multi-agent-0309`, `grok-4.20-0309-reasoning`, `grok-build-0.1`) burada listeler; akıl yürütmesiz modeller çağıranın cezalarını korur. |
| `noStructuredOutputModels?` | `string[]` | `openai-chat` uç noktası `response_format`'ı reddeden tam model kimlikleri. Yalnızca tam bir istenen model eşleşmesi alanı atlar; yapılandırılmış çıktı çevirisi diğer her `openai-chat` modeli için etkin kalır. |
| `noJsonSchemaModels?` | `string[]` | `openai-chat` uç noktası `json_schema` biçimini reddeden ama `json_object` kabul eden tam model kimlikleri. Böyle bir istek atılmak yerine `json_object` seviyesine düşürülür, böylece JSON isteyen çağıran yine JSON alır. Bir model her iki listede de varsa `noStructuredOutputModels` kazanır. `opencode go` ve `opencode zen` hazır ayarları bunu DeepSeek rotaları için getirir. |
| `foldDeveloperRoleToSystem?` | `boolean` | Bir `openai-chat` hedefinin `developer` rolünü kabul edip etmediğini kaydeder. `foldDeveloperRoleToSystem` ayarlanmamışsa `system`, `true` ise `system`, `false` ise `developer` olarak gönderilir. Ayarlanmamış olması bu hedef için hiçbir şey kaydedilmediği anlamına gelir; `true` rolü reddeden bir üst hizmeti, `false` ise kabul edeni kaydeder. `singleLeadingSystemMessage` etkin değilse mesaj konuşmadaki konumunu korur; yalnızca rol değişir. Rolü reddeden bir hedef `400 role 'developer' is not allowed` yanıtı verir ve tur hiç başlamaz; kaydedilmemiş durumun katlanmış olmasının nedeni budur. |
| `parallelToolCalls?` | `boolean` | Paralel araç çağrılarını açıp kapatın. OpenAI Chat varsayılan olarak açıktır; sohbet harici adaptörler yalnızca açık `true` durumunda bildirir. |
| `responsesItemIdRepair?` | `{ message?: string[]; reasoning?: string[]; repairMissingTerminalIds?: boolean; repairInvalidIds?: boolean }` | Tam yer tutucu kimlikleri, eksik terminal kimlikleri ve (`repairInvalidIds` ile) kurallı `msg_`/`rs_` öneki eksik olan mesaj/akıl yürütme kimlikleri için varsayılan olarak devre dışı bırakılmış aşağı akış SSE onarımı. Fonksiyon çağrısı kimlikleri asla yeniden yazılmaz. Yerleşik DeepSeek son ikisini varsayılan olarak etkinleştirir. |
| `responsesSnapshotRepair?` | `boolean` | SSE ve JSON'daki seyrek Responses yaşam döngüsü anlık görüntüleri için varsayılan olarak devre dışı bırakılmış istemciye yönelik onarım. Ham inceleme ve kalıcılık değişmeden kalırken eksik kurallı durumu, çıktıyı ve araç meta verilerini doldurur. |
| `promptCacheKey?` | `boolean` | `openai-chat` sağlayıcısı genelinde `prompt_cache_key` iletimini etkinleştirir. Adaptör aldığı anahtarı iletir, üretmez; ancak Claude Messages çevirisi `metadata.user_id` veya metadata yoksa model/sistem/araç grubundan anahtar türetebilir. Ön ayar belirtmedikçe varsayılan kapalıdır; Mistral [istem önbelleği sözleşmesine](https://docs.mistral.ai/studio/conversations/advanced/prompt-caching) göre açar, açık `false` kapatır. Yalnızca üst akış desteği belgeliyse açın; katı ağ geçitleri bilinmeyen alanı HTTP 400 ile reddedebilir. |
| `retryOn429?` | `{ enabled?: boolean; attempts?: number; intervalMs?: number; maxIntervalMs?: number; respectRetryAfter?: boolean }` | Yalnızca API anahtarlı sağlayıcılar (`authMode: "key"`). Ayar yoksa kapalıdır; kanonik OpenCode Go ve Command Code ile kanonik Mistral `openai-chat` istisnadır: 6 tekrar, 10 sn aralık, 60 sn tavan. Nesne verilmesi etkinleştirir; `enabled: false` bu varsayılanları da kapatır. Akış öncesi HTTP 429 durumunda `Retry-After` veya sabit aralık beklenir ve anahtar değişiminden önce aynı istek aynı anahtarla yeniden gönderilir. Metin turu kurtarma, Responses passthrough, görüntü/video köprüsü, web-search yan hizmeti ve terminal devamlarını kapsar; özel `runTurn` taşıması kapsam dışıdır. `attempts`, ilk 429 sonrasındaki aynı anahtar tekrarlarıdır (toplam gönderim = `attempts` + 1) ve istek genelinde paylaşılır. Tükenmesi yalnızca aynı anahtar tekrarını durdurur; normal anahtar değişimi veya son hata işleme sürer. Anahtarlı passthrough yolunda geçiş yoktur, 429 aynen döner. Kanonik Mistral Chat için açık üst akış gecikmesi izin verilen beklemeyi aşarsa aynı anahtar tekrarı durur ve özgün `Retry-After` korunur; havuzdaki başka anahtar yine hizmet verebilir. Vertex için `respectRetryAfter: true` iken `maxIntervalMs` değerini aşan 429 gecikmesi adaptörde ve dış döngülerde tekrarları durdurur. Barındırılan aramanın ilk HTTP 429 yanıtı da geçerli `Retry-After` bilgisini iletir. Kalan sağlayıcılarda gecikme tavana kırpılır. Mistral, kimlik bilgisi/model başına son tarihleri paylaşır; `requestPacing.enabled: false` veya `retryOn429.respectRetryAfter: false` bunu kapatır. Tekrar zamanı olmayan 429 ve doğrulanmış dakika bütçesi baskısı, temkinli 60 sn bekleme ve ardından tek kurtarma denemesi başlatır; başarı olağan trafiği geri getirir. Sağlıklı trafik sonraki token maliyetini tahmin etmez. Bildirilen kotalar kullanılır; tükendiği bilinen aylık kotalar hariçtir, kesin sıfırlama zamanı vaat edilmez ve geçmiş sıkıştırılmaz. Codex 429’u kendisi yeniden denemez. Nesne varsayılanları: `enabled: true`, `attempts: 3`, `intervalMs: 5000`, `maxIntervalMs: 60000` (bekleme tavanı, ayar en fazla 600000), `respectRetryAfter: true`. |
| `transientRetryOn5xx?` | `{ enabled?: boolean; attempts?: number; holdMaxMs?: number; overloadBackoff?: "extended" }` | Akış başlamadan önce alınan geçici üst sunucu durumlarında (500, 502, 503, 504, 520, 521, 522) yeniden dener. Anahtarla kimlik doğrulayan `openai-chat` ve `openai-responses` için ayar yoksa ilke kapalıdır. Boş nesne varsayılan toplam üç gönderimi etkinleştirir. Standart ChatGPT için açıkça bir `attempts` değeri gerekir. `enabled: false` her iki kimlik doğrulama türünde de bu ayarı devre dışı bırakır. Sağlayıcılar → OpenAI → Ayarlar bölümünde ilk gönderimden sonraki yeniden deneme sayısı 0–9 arasında seçilir. Etkin ayar yoksa ChatGPT ana hesabı bir kez gönderir ve çıktı öncesi WebSocket kapasite reddini akışı bekletmeden iletir. Pool ve yerel sıkıştırma mevcut kurtarma davranışını korur. `attempts`, ilk gönderim, bağlantı sıfırlama ve Pool kurtarması dahil toplam gönderim sayısıdır (1–10). Yerel `/responses/compact` için de geçerlidir. Bağımsız ChatGPT istekleri, istek, iş akışı ve harcama sınırları içinde yapılandırılan toplamı kullanabilir. Varsayılan olarak yeniden denemeler 400 ms tabanlı, üst sınırı 5 saniye olan üstel bekleme kullanır ve `Retry-After` değerine uyar. Hız sınırı beklemelerini `retryOn429` yönetir. İletilmeye başlanmış bir akış yeniden oynatılamaz. Her Combo hedefinde önceden ayrılmış ilk gönderim, o hedefin yapılandırılmış toplamına dahildir: `attempts: 1` tek gönderim yapar; rezervasyonu geri vererek ek hak yaratmaz ve ortak tavanı artırmaz. Gönderim öncesi yerel ret veya iptal, kullanılmamış rezervasyonu serbest bırakır. ChatGPT oturumu kullanan bağımsız isteklerde `overloadBackoff: "extended"`, sunucu aşırı yük bildirdiğinde yeniden denemeler arasında yaklaşık 2, 5, 10, 20, ardından her seferinde 40 saniye bekler (±%20). Yeniden deneme sayısı ayrı seçilir. Desteklenen bir `Retry-After` değeri asgari bekleme süresini belirler.  `holdMaxMs`: 1000–120000 ms (default: 10000 ms). |
| `retryOnReset?` | `{ enabled?: boolean; replacements?: number }` | Yerel `openai-responses` sağlayıcıları (`authMode: "forward"` dahil) ve upstream başlıkları gelmeden önceki genel Responses çeviri gönderim yolu için geçerlidir. Çağıranın hiçbir şey gözlemlemediği bir anda başarısız olan gönderimin isteğe bağlı olarak değiştirilmesi: seçenek belirtilmezse kapalıdır; nesnenin varlığı, `enabled: false` olmadığı sürece özelliği etkinleştirir. İki belirsiz aşamayı da kapsar: yanıt başlığı gelmeden kopan bağlantı ve başlıktan sonra yalnızca denetim olayları taşırken kopan SSE gövdesi. Kanonik ChatGPT upstream WebSocket'i create çerçevesi gönderildikten sonra, herhangi bir Responses olayından önce kapanır veya hata verirse aynı şekilde kapsanır ve değiştirme gönderimi HTTP üzerinden yapılır. Yalnızca kendi kendine yeten bir istek değiştirilir: `store: false`, eksiksiz `input`, `previous_response_id`, `conversation` veya `stream_id` bulunmaması ve yalnızca istemcinin yürüttüğü araçlar. Bu proxy'nin kendi yeniden oynatma durumundan zaten genişlettiği bir `previous_response_id` taşıyan zincirleme tur uygundur, çünkü bu kimlik gönderimden önce kaldırılır. Bir sıfırlama değiştirilmediğinde hizmet günlüğü nedenini kaydeder: `ambiguous-no-policy`, `ambiguous-request-not-replayable` veya `ambiguous-allowance-spent`. `replacements`, BİR mantıksal isteğin tüm bacaklar ve tüm combo alt istekleri boyunca yapabileceği değiştirme gönderimi sayısıdır (1..2, varsayılan 1). Bacak başına yeniden deneme sayısı da gönderim bütçesi de değildir; bu yüzden bir değiştirme gönderimi, ilgili bacağın hâlihazırda sahip olduğu gönderim payına sığmak zorundadır. Halihazırda çıktı veya araç çağrısı üretmiş bir istek, bu değer ne olursa olsun asla değiştirilmez. Kaynak ilk çıkarımı zaten başlatmışsa değiştirilen çıkarım yine ücretlendirilebilir; bu nedenle varsayılan olarak kapalıdır. Genel çeviri gönderim yolu, ilk ve yeniden oluşturulan gönderimlerde başlık öncesi bağlantı sıfırlamasından sonra aynı izin ve gönderim bütçesiyle değiştirme destekler. Adaptörlerin kendi yönettiği taşıma yolları ve upstream başlıklarından sonraki çevrilmiş akış hataları kapsam dışıdır. |
| `autoToolChoiceOnlyModels?` | `string[]` | `tool_choice`'u yalnızca `auto` veya `none` kabul eden modeller; zorunlu seçimlerin derecesi düşürülür. |
| `preserveReasoningContentModels?` | `string[]` | Sohbet geçmişinde önceki asistan `reasoning_content`'ini gerektiren modeller. Dashboard üzerinden yapılan kayıtlar, `[]` dahil saklanan listeyi korur. `PATCH /api/providers?name=<provider>`, bir dizi veya temizlemek için `null` kabul eder. Sağlayıcıyı başka bir bağdaştırıcıya, temel URL'ye veya kimlik doğrulama moduna taşıyan bir kayıt listeyi korumaz (aşağıdaki bölüme bakın). |
| `reasoningDetailsModels?` | `string[]` | Thinking'i yapılandırılmış bir `reasoning_details` dizisi olarak döndüren modeller (`reasoning_split` ile MiniMax M-serisi); akış deltaları önek farkıyla işlenen kümülatif anlık görüntülerdir ve korunan reasoning, `reasoning_content` dizesi yerine `reasoning_details` dizisi olarak yeniden oynatılır. |
| `requiresReasoningPlaceholderModels?` | `string[]` | Yukarı akışı `reasoning_content` eksik olan bir tool_call devamını reddeden modeller (DeepSeek düşünme modu); yeniden oynatma önbelleği kaçırdığında minimum bir yer tutucu enjekte edilir. Varsayılan olarak `preserveReasoningContentModels`; devre dışı bırakmak için `[]` ayarlayın. Dashboard üzerinden yapılan kayıtlar, `[]` dahil saklanan listeyi korur. `PATCH /api/providers?name=<provider>`, bir dizi veya temizlemek için `null` kabul eder. Sağlayıcıyı başka bir bağdaştırıcıya, temel URL'ye veya kimlik doğrulama moduna taşıyan bir kayıt listeyi korumaz (aşağıdaki bölüme bakın). |
| `thinkingToggleModels?` | `string[]` | Bir çaba merdiveni yerine `thinking.enabled` kullanan sohbet modelleri. |
| `thinkingBudgetModels?` | `string[]` | Tamsayı `thinking_budget` kullanan sohbet modelleri; çaba bir bütçe kesirine eşlenir. |
| `noVisionModels?` | `string[]` | Vizyon sidecar'ı üzerinden gönderilen salt metin modeller; eşleştirme bir Ollama `:size` etiketini tolere eder. |
| `escapeBuiltinToolNames?` | `boolean` | Anthropic uyumlu ağ geçitleri için yerleşik araç adlarından kaçış yapın ve döndürülen çağrılarda bunları geri yükleyin. |
| `anthropicEofTolerance?` | `boolean` | Yalnızca görünür metin veya eksiksiz bir JSON nesnesi araç girdisi alındığında, Anthropic uyumlu bir ağ geçidinin `message_stop` öncesinde biten bir akışı tamamlamasına izin verin. Varsayılan olarak kapalıdır. |
| `googleMode?` | `"ai-studio" \| "vertex" \| "cloud-code-assist"` | Google aktarım/kimlik doğrulama modu. Varsayılan `ai-studio`. |
| `googleToolSchemaPolicy?` | `"compatible" \| "reject-lossy"` | Yalnızca Google. Alanın atlanması veya `compatible`, uyumlu şemayı ve mevcut doğrudan olmayan 400 onarımını korur. `reject-lossy`, ilk kaybı veya sonucu belirsiz sınırlı bir karşılaştırmayı gönderimden önce reddeder ve kısıtları açacak Vertex ya da Cloud Code Assist onarımını engeller. Doğrudan AI Studio bu onarımı yapmaz. |
| `project?` | `string` | Vertex veya Antigravity Cloud Code Assist proje kimliği. Ayarlandığında Vertex API anahtarları proje uç noktasını kullanır; ayarlanmadığında `GOOGLE_CLOUD_PROJECT` tanımlı olsa bile express modunu kullanır. ADC, `GOOGLE_CLOUD_PROJECT` / `GCLOUD_PROJECT` değerine geri döner. `"auto"` değeri her Vertex API anahtarının kendi projesini çözmesini sağlar (başarılı bir çözümleme anahtar başına önbelleğe alınır; çözümlemesi başarısız olan anahtar sonraki bir istekte yeniden yoklanır); böylece tek bir anahtar havuzu birden çok projeyi kapsayabilir. ADC `"auto"` değerini reddeder. |
| `location?` | `string` | Vertex konumu. API anahtarlı proje uç noktaları varsayılan olarak `global` kullanır ve `GOOGLE_CLOUD_LOCATION` değerini yok sayar; ADC bu alanı veya `GOOGLE_CLOUD_LOCATION` geri dönüşünü gerektirir. |
| `mcpServers?` | `Record<string, CursorMcpServerConfig>` | Yalnızca Cursor: stdio veya Akışlanabilir HTTP MCP sunucuları. |
| `desktopExecutor?` | `DesktopExecutorConfig` | Yalnızca Cursor: harici bilgisayar kullanımı ve ekran kaydetme komutları. |
| `unsafeAllowNativeLocalExec?` | `boolean` | Cursor eski boolean değeri, yalnızca daha yeni alan ayarlanmadığında `nativeLocalExec: "on"` değerine eşdeğerdir. |
| `nativeLocalExec?` | `"off" \| "codex-sandbox" \| "on"` | Cursor yerel yürütme politikası. `off` varsayılandır; `codex-sandbox` şu anda `off` gibi kapalı olarak başarısız olur. |

Yerel Responses için aynı tercih, yalnızca yaşam döngüsü olaylarından sonra gelen normal EOF durumunu da kapsar. Kendi kendine yeterli istek ve değiştirme sınırları geçerlidir. Bu sınırların dışındaki istekler denetlenmez, bu yüzden akışları bekletilmez. Doğrudan akış, üst sunucu henüz sessiz olsa bile orijinal yanıt başlığını 200 milisaniye içinde alır. Yedek yanıt kendi durumunu ve başlıklarını yalnızca bu başlık döndürülmeden önce seçilirse getirir: doğrudan akışta sıfırlama veya EOF bu 200 milisaniye içinde olmalı, yedek yanıtın başlığı da orijinal yanıttan sonra en fazla 15 saniye ya da daha kısaysa takılma zaman aşımı içinde gelmelidir. JSON olarak toplanan akışsız istekler ve combo hedefleri 200 milisaniyelik pencereye tabi değildir ve, istemcileri yanıt toplanana veya seçilene kadar başlık almadığı için başlık seçmeden önce aynı süre bekleyebilir. Başlık döndürüldükten sonra yedeğin neyle eşleşmesi gerektiği akışın nasıl bittiğine bağlıdır: okuma hatası sıfırlama yolunun mevcut davranışını korur ve yedek gövde her zamanki gibi orijinal başlığın arkasında yayımlanır; yalnızca yaşam döngüsü olaylarından sonra gelen temiz EOF daha katıdır, çünkü aynı turu yanıtlayan farklı bir denemedir ve yedek, taahhüt edilmiş başlıkla durum, durum metni, content-type ortam türü, `openai-model` ve `x-codex-turn-state` üzerinde anlaşmalıdır. Değişken ve atlama bazlı başlıkların (`date`, istek kimlikleri, `cf-ray`, `server-timing`, `x-ratelimit-*`, `openai-processing-ms`, `content-length`, `transfer-encoding`, `connection`, `keep-alive`) eşleşmesi gerekmez; istemci orijinal başlığın değerlerini zaten taşır ve gerçek bir kaynak bunları her denemede değiştirir. Uyuşmazlıkta orijinal akış ve hatası korunur. Bundan sonra hâlâ denetlenen doğrudan akışlar başlıkla birlikte ve ardından her 15 saniyede bir SSE keepalive yorumu alır; combo ön denetimi bir yanıt seçene kadar bu yorumları tutar.

LM Studio instruction compatibility: `singleLeadingSystemMessage: true` overrides chronological Chat instruction placement by merging text-only system/developer messages into one leading system message. The LM Studio preset enables it by default; set it to `false` to disable merging.


Sağlayıcı kaydı ve değiştirme (`POST /api/providers`), bellekteki veya diskteki yapılandırmayı değiştirmeden önce `responsesPath` ve `chatCompletionsPath` değerlerini doğrular. `PATCH /api/providers?name=<provider>`, istek gövdesini kayıtlı sağlayıcıyla birleştirir; `disabled` dışındaki alanlara dokunan güncellemeler (yalnızca `requestPacing` içeren güncellemeler hariç), kaydetmeden önce birleştirilmiş sağlayıcının yollarını aynı şekilde doğrular ve geçersiz bir korunmuş yol `400` döndürüp yapılandırmayı değiştirmez. Aynı yol kuralları yapılandırma dosyası yüklenirken de uygulanır.

API anahtarı sağlayıcıları değişmez bir anahtar veya bir ortam referansı
tutabilir. OAuth sağlayıcıları `ocx login` tarafından doldurulan kimlik bilgisi
deposunu kullanır; abonelik destekli Claude Code başlatma davranışı
[`claudeCode.authMode`](/tr/reference/configuration/server/#claude-code-claudecode) altında
yapılandırılır.

### Bir sağlayıcı kaydı neleri korur

Var olan bir sağlayıcının adıyla gönderilen `POST /api/providers`, saklanan satırı istekten oluşturulan bir satırla değiştirir. Panodaki ekleme/düzenleme formu her alanı gönderemez; bu yüzden kayıt, isteğin atladığı bazı saklanan alanları korur. Bunlardan on dokuzu belirli bir üst kaynağın nasıl davrandığını kaydeder: `preserveReasoningContentModels`, `preserveResponsesReasoningContent`, `requiresReasoningPlaceholderModels`, `foldDeveloperRoleToSystem`, `singleLeadingSystemMessage`, `omitImageDetail`, `terminalContinuationGuard`, `messagePhaseInference`, `reasoningWireFormat`, `omitReasoningEffortWithToolsModels`, `promoteAdditionalTools`, `retryOn429`, `transientRetryOn5xx`, `retryOnReset`, `unsupportedHostedTools`, `unsupportedHostedToolsWithClientTools`, `forwardAdvisorTool`, `videoApi`, `embeddingModels`.

| Kayıt | On dokuz ayar | Saklanan `apiKeyPool` |
| --- | --- | --- |
| Aynı hedef, alan atlanmış | Saklanan değer korunur, açık bir `[]` veya `false` dahil | Korunur |
| Yeni hedef, alan atlanmış | Korunmaz; yeni hedef için kayıt defteri varsayılanları uygulanabilir | Korunmaz |
| Alan istekte gönderilmiş | İsteğin değeri | İsteğin değeri |

Hedef; bağdaştırıcı, temel URL (şema ve ana makine büyük/küçük harf gözetmeden karşılaştırılır, sondaki eğik çizgiler yok sayılır) ve istek bir tane belirtiyorsa kimlik doğrulama modudur. Bir sağlayıcıyı başka bir hedefe taşımak, önceki üst kaynağı tanımlayan on altı ayarı ve o kaynak için verilmiş anahtar havuzunu bırakır. Bir kayıt, eski satırın geri kalanını yenisiyle asla birleştirmez.

`PATCH /api/providers?name=<provider>` yalnızca adını verdiği alanları değiştirir ve hedef ne olursa olsun diğer tüm saklanan alanları korur. On altı ayarın hepsini kabul eder; `null` birini temizler. İki akıl yürütme listesinde boş dizi silinmez, açık bir vazgeçme olarak saklanır.

## Sağlayıcı teşhis giden güvenliği

Kontrol paneli bağlantı testleri ve canlı model keşfi sınırlı bir yalnızca GET
aktarımı kullanır. Giden bir proxy olmadan opencodex ana bilgisayar adını bir
kez çözer ve yalnızca bu doğrulanmış adrese bağlanır. HTTPS orijinal Host, SNI
ve sertifika doğrulamasını korur; sağlayıcı yapılandırması sertifika
denetimlerini devre dışı bırakamaz.

Bu işlemler [sunucunun yapılandırılmış giden fetch yolunu](/tr/reference/configuration/server/)
kullanır. `config.proxy` ile ayarlanan veya SOCKS5 `ALL_PROXY`'den devralınan sunucu SOCKS5 proxy'si,
hedef `NO_PROXY` ile eşleşmediğinde OpenCodex'in yerleşik tünelini kullanır. `HTTP_PROXY` ve `HTTPS_PROXY`, Bun'ın yerel HTTP(S) işlemesini korur; SOCKS olmayan bir
`ALL_PROXY` ise yerel HTTP fetch rotası değildir. URL ve değişmez adres denetimleri hâlâ çalışır,
ancak seçilen proxy son rotayı, DNS yanıtını ve eşi belirler; bu nedenle opencodex bu eşi
sabitleyemez veya doğrulayamaz. Bu açık bir güvenlik sınırlamasıdır.

Özel/yerel hedefler `allowPrivateNetwork: true` ve giden bir proxy etkin
olduğunda eşleşen bir `NO_PROXY` girdisi gerektirir. Geri döngü otomatik olarak
eklenir; her LAN ana bilgisayarını açıkça listeleyin çünkü CIDR girdileri
yorumlanmaz. Eşleştirici tam ana bilgisayarları, etki alanı soneklerini, isteğe
bağlı bağlantı noktalarını, köşeli ayraçlı IPv6'yı ve `*` işaretini destekler;
örneğin `192.168.1.50`'yi açıkça listeleyin. Meta veriler ve bağlantı yerel
hedefleri engellenmiş olarak kalır. Teşhis istekleri yönlendirmeleri reddeder ve
kimlik bilgisi kaldırılmış bir hedef bildirir. Sıradan sağlayıcı isteği yeniden
yönlendirme incelemesi bu teşhis korumasından ayrı kalır.

Clash / Surge / Mihomo kullanıcıları için iki fake-IP DNS istisnası vardır ve ikisi de yalnızca DNS *yanıtlarına* uygulanır; URL'deki literal adres yine reddedilir. IANA benchmark aralığı `198.18.0.0/15` (IPv4-mapped IPv6 yazımları dahil), ana bilgisayara bir giden proxy uygulandığında kabul edilir. Mihomo'nun varsayılan IPv6 fake-IP aralığı `fdfe:dcba:9876::/48` daha sıkı bir koşulla kabul edilir: URL şemasıyla eşleşen proxy değişkeni (`https:` için `HTTPS_PROXY`, `http:` için `HTTP_PROXY`) veya bir SOCKS5 `ALL_PROXY` ayarlı olmalı (SOCKS olmayan `ALL_PROXY` sayılmaz), ana bilgisayar `NO_PROXY` ile eşleşmemeli ve istek daha sonra açıkça o proxy'ye bağlanır. Diğer tüm ULA'lar, komşu önekler veya gerçek bir özel yanıtla karışık fake-IP yanıtları hâlâ `allowPrivateNetwork: true` gerektirir. Sağlayıcı kaydetme zamanı doğrulaması IPv6 istisnasını hiçbir zaman uygulamaz.

## Codex hesap havuzu

Havuz hesapları eklemek ve kotaları yenilemek için kontrol panelinde **Codex
Auth** kullanın. `config.json` gizli olmayan meta verileri saklar; erişim ve
yenileme belirteçleri güçlendirilmiş kimlik bilgisi deposunu kullanır. Havuz
yönlendirmesi yeni/bağımsız atamayı, kullanıma dayalı proaktif geçişi ve arıza
kurtarmayı ayırır. Bağlı bir görev normalde bağlılığı korur. Varsayılan olarak
(`pool.cacheAffinity`) bu yeniden bağlama, bağlı hesap tükenene veya
hizmet veremez hale gelene kadar bekler ve o zaman yalnızca kullanımı kesin olarak daha düşük ve gerçek kota payı olan bir hesaba geçer. `pool.cacheAffinity: false` ile `quota`, kullanım eşiği aşıldıktan sonraki isteğinde onu yeniden bağlayabilir; hedef kısıtı yine geçerlidir. 429/402 kota reddi, duraklatma, kimlik bilgisi geçersizliği ve TTL dolması bağlamayı hemen serbest bırakır; geçici arıza serisi (5xx ve diğer kota dışı arızalar) isteği başka bir hesapta sunar ama canlı bağlamayı silmez. Bağımsız bir
isteğin canlı hesap bağlaması yoktur. Oturum kimliği taşıyan isteklerin (normal Codex CLI ve App turları ile alt ajanlar dahil) veya doğrudan üst öğesine bağlanan oturumsuz isteklerin bağları, kapatma sırasında son bağlılık kaydı başarılı olursa proxy düzgün yeniden başlatıldığında 24 saate kadar boşta kalma süresiyle korunabilir. Daha derin oturumsuz zincirler ve Codex App ana girişine ait bağlar yalnızca bellekte kalır ve yeniden başlatmadan sonra yeniden atanır; çıkarma, hesap silme, yeniden giriş, çökme veya bağlılık sıfırlaması bir görevi bağımsız bırakabilir. Akış öncesi
bir 429 veya 402, kullanıma dayalı proaktif geçiş kapalı olsa bile aynı istekte
uygun alternatif bir hesapta bir kez yeniden dener. Hesap değişiklikleri görüşme
bağlamını korur ve yeniden oynatır, ancak hesaplar arasında sağlayıcı tarafı
istem önbelleği yeniden kullanımı garanti edilmez ve önbelleğin tekrar ısınması
gerekebilir.

Bir **401/403** durumunda App girişi bu hesabın işleme özel bağlılığını temizler
ve yeniden kimlik doğrulama gerektirir. Bir **429** durumunda opencodex
`Retry-After`'ı dikkate alır, hesap soğuma süresini başlatır, bağlılığı temizler
ve isteği başka bir uygun Havuz hesabına döndürebilir. Bu arıza geçişleri
`autoSwitchThreshold: 0` ile etkin kalır; bu ayar yalnızca kullanıma dayalı
proaktif geçişi devre dışı bırakır.

Bir hesabı duraklatmak kota meta verilerini korur ancak onu geçişten, yük
devretmeden, kurtarma problarından ve manuel etkinleştirmeden hariç tutar.
Ayrıca o hesabın iş parçacığı bağlılıklarını da temizler. Devam eden istekler
yakalanan kimlik bilgilerini korur; daha sonraki turlar yeniden yönlendirilir.
Her hesap duraklatılırsa, Havuz yönlendirmesi sessizce birini seçmek yerine
başarısız olur. **Tükenenleri duraklat (Pause exhausted)**, kullanılabilir
kimlik bilgilerine sahip uygun hesapları yeniler ve yalnızca %100 olduğu yeni
onaylanan hesapları duraklatır; bilinmeyen veya başarısız yenilemeler değişmeden
kalır.

| Strateji | Davranış |
| --- | --- |
| `quota` (varsayılan) | Aktif bir hesap yoksa 5 saatlik, haftalık ve 30 günlük pencerelerde en düşük kullanımlı uygun hesabı seçin. Aksi takdirde `autoSwitchThreshold` altında uygun bir aktif hesabı tutun; eşiği aştıktan sonra bağımsız bir istek daha düşük kullanımlı uygun bir hesaba geçebilir. Bağlı görevler varsayılan olarak önbellek bağlılığını korur ve hesap tükenene (bilinen kullanım %100) veya hizmet veremez hale gelene (duraklatılmış, kullanılamaz) kadar kalır; bir geçiş o zaman hedefte gerçek kota payı ve kesin olarak daha düşük kullanım ister. `pool.cacheAffinity: false` ile bağlı bir görevin bir sonraki isteği eşikte hareket edebilir, yine yalnızca gerçek kota payı olan daha düşük kullanımlı uygun bir hesaba. `0`, bu kullanım odaklı yeniden değerlendirmeyi devre dışı bırakır, arıza kurtarmayı devre dışı bırakmaz. |
| `round-robin` | Dönüş sayaç tabanlıdır. Yeni atama, etkin `autoSwitchThreshold` altında uygun hesap kaldıkça eşiğe ulaşmış veya aşmış hesapları atlar (hesaba özel değer veya genel varsayılan; puanlama `quota` ile aynı). Bilinmeyen kullanım ve `0` eşiği eşik altı sayılır; tüm uygun hesaplar eşiğe ulaşmışsa dönüş hepsini kapsar. Bağlı görev eşiği aşınca hesabını korur ve yalnızca hesap hizmet veremediğinde (soğuma, kota reddi, yük devretme, duraklatma) taşınır. Canlı konuşmanın alt görevi ebeveyninin kullandığı hesapta başlar. Ortak öncelik katmanı filtresi kota payını aynı şekilde değerlendirir. Operatörün elle yaptığı seçim, kullanımından bağımsız olarak her kota kapsamındaki bir sonraki atamayı alır; o kapsamda bu hesaptaki başarılı bir istek seçimi tüketir ve oradaki sonraki atamalar eşiği yeniden uygular. `accountPoolStickyLimit` (1–100), başarılı yukarı akış yanıtlarını değil, bir seçimdeki atamaları sayar. |
| `fill-first` | Bağımsız istekleri soğuma, yeniden kimlik doğrulama veya bu hesabın etkin tükenme eşiğine (hesaba özel değer veya genel varsayılan) kadar aktif hesaba atayın; bilinmeyen kullanım geçişe zorlamaz. Sağlıklı bağlı görevler bağlılığı korur. |

### `preserve-long-quota`

Yeni atamalarda kota payı olan uygun hesaplar şu sırayla tercih edilir: yalnızca kısa dönem kotası olduğu kanıtlanmış hesaplar, haftalık, aylık, ardından kota yapısı bilinmeyen hesaplar. Her kategoride en uzun pencerenin en yakın gelecekteki sıfırlaması önceliklidir; eşit hesapların tümü kısa pencere sıfırlamasını bildiriyorsa bu zaman, ardından düşük kullanım eşitliği bozar. Kota payı olan hesap yoksa en düşük kullanım seçimine dönülür.

Yalnızca kısa dönem kotası kanıtı, açıkça kısa ve ölçülmüş birincil pencere, null ikincil/üçüncül pencereler ve ek hız sınırı içermeyen, isteklere izin veren tam bir WHAM yanıtı gerektirir; kısmi başlıklar yeterli değildir. Kimlik bilgisi kimliğine bağlı bu kanıt yalnızca mevcut süreçte tutulur, altı saat sonra sona erer ve yeniden başlatmadan sonra yeni bir tam gözlem gerektirir. Çelişen WHAM yapısı veya uzun/özel pencere gözlemi kanıtı geri çeker; aynı kimlik için token yenileme korur.

Uygunluk, öncelik, eşik ve önbellek bağlılığını serbest bırakma kuralları korunur: bu sıralama tek başına sağlıklı bağlı bir görevi taşımaz. Bağımsız model kota kapsamları kullanıma göre sıralanır. Bu bir sezgisel yöntemdir, mutlak kapasite optimizasyonu değildir.

Rotasyon, sağlayıcı yaptırımlarına karşı koruma sağlamaz; çoklu hesap kullanımı
sağlayıcı şartlarını ihlal edebilir.

### `anthropicAccountPool` (deneysel)

Bu isteğe bağlı özellik, `auth.json` içinde zaten saklanan birden fazla
Anthropic OAuth hesabını havuzlar. Varsayılan olarak kapalıdır ve sahada
kapsamlı olarak test edilmemiştir. Aynı kuruluştaki hesaplar kotayı paylaşabilir
ve otomatik rotasyon sağlayıcı kısıtlamalarını tetikleyebilir.

| Anahtar | Tip | Varsayılan | Açıklama |
| --- | --- | --- | --- |
| `anthropicAccountPool.enabled?` | `boolean` | `false` | Yapışkan oturum bağlılığını ve kullanıma dayalı yeni oturum seçimini etkinleştirir. **429 yük devretmesi buradan kontrol edilmez**: iki veya daha fazla kullanılabilir hesap saklandığında, diğer çok kimlikli sağlayıcılarda olduğu gibi devreye girer ve kapatılamaz. |
| `anthropicAccountPool.autoSwitchThreshold?` | `number` | `80` | `quotaWindow` içinde değerlendirilen etkin kullanım eşiği (hesap bazında geçersiz kılınabilir). `quota` modunda etkin hesap yeni bir oturumda eşiğine ulaştığında kendi eşiğinin altındaki hesaplar tercih edilerek bilinen en düşük kullanımlı hesap seçilir. `round-robin` modunda bağlı olmayan yeni oturum yerleştirmesi aday kümesini kademeli oluşturur — önce hem `weekly` 5 saatlik pencere hem de model tükenme filtresini geçenleri tercih eder, model filtresi aday bırakmazsa pencere filtresinden kalanları korur, yalnızca pencere filtresi de boş kalırsa tüm uygun hesaplara genişler — ardından bu kümede payı olan aday kaldığı sürece etkin eşiğinde veya üzerindeki hesapları atlar (bilinmeyen kullanım ve etkin `0` eşiği pay var sayılır) ve hiçbiri kalmazsa bu kümeyi korur; bağlı oturumlar, anahtarsız turlar, elle seçimler ve 429 yedekleri etkilenmez. `autoSwitchThreshold: 0`, etkin eşiği `0` olan hesaplar için proaktif geçişi ve `round-robin` eşik filtrelemesini kapatır (pozitif hesap bazlı geçersiz kılma uygulanmaya devam eder; `weekly` penceresinde etkin `0` 5 saatlik tükenme dışlamasını da atlar, model tükenme filtrelemesi ise her durumda sürer ve `quota` yedek seçimi ile uygun 429 sonrası yönlendirme kurtarması yine `quotaWindow` kullanır). |
| `anthropicAccountPool.strategy?` | `"quota" \| "round-robin" \| "fill-first"` | `"quota"` | Yeni oturum stratejisi. `quota`, etkin hesabı `quotaWindow` kullanımının etkin `autoSwitchThreshold` değerine (varsayılan 80) ulaşmasına veya hesabın hizmet verememesine kadar korur; sonra kendi eşiğinin altındaki hesapları tercih ederek en az kullanılan hesaba geçer. Kullanım bilinmiyorsa etkin hesap korunur. `round-robin` bağlı olmayan yeni oturumları kademeli bir aday kümesinde döndürür — önce hem `weekly` 5 saatlik pencere hem de model tükenme filtresini geçenleri tercih eder, model filtresi boş kalırsa pencere filtresinden kalanları korur, yalnızca pencere filtresi de boş kalırsa tüm uygun hesaplara genişler — sonra bu kümede `quotaWindow` içinde etkin `autoSwitchThreshold` altındaki adayları tercih eder (bilinmeyen kullanım ve etkin `0` pay var sayılır) ve hiçbiri kalmazsa bu kümeyi korur; bağlı oturumlar, anahtarsız turlar, tek seferlik elle seçimler ve 429 yedekleri mevcut davranışını korur. `fill-first` tükenme eşiğini `quotaWindow` içinde değerlendirir. |
| `anthropicAccountPool.quotaWindow?` | `"five-hour" \| "weekly" \| "max-utilization"` | `"five-hour"` | Kullanıma dayalı hesap seçiminde kullanılan, sağlayıcının bildirdiği önbelleğe alınmış kullanım çubuğu. `five-hour` mevcut davranışı korur. `weekly` haftalık çubuğu kullanır ve başka uygun hesap kaldığı sürece 5 saatlik çubuğu tükenmiş hesapları atlar; hiçbiri kalmazsa bu hesaplara geri döner. `max-utilization` bilinen en yüksek değeri kullanır; haftalık değer henüz yokken 5 saatlik değeri kullanabilir, ikisi de bilinmiyorsa hesap unknown kullanım sırasını izler. Bilinen kullanım unknown değerlerden önce gelir; tüm uygun hesaplar unknown olsa bile uygun sıradaki bir hesap seçilir. Belgelenen daha düşük 5 saatlik kullanım eşitlik bozmasından sonra tam eşitlikte de uygun sıra korunur. Sağlıklı affinity oturumları önceden yeniden dengelenmez. `quota` bir yedek seçtiğinde (etkin hesabı eşiğe ulaşmış veya hizmet veremeyen yeni oturum ya da uygun bir 429 sonrası kurtarma), kendi eşiğinin altındaki adayları tercih eder ve bu pencereye göre sıralar; `fill-first`, bu pencerenin eşik ve tükenme kurallarıyla kararlı sırada ilerler; `round-robin` bağlı olmayan yeni oturumları yerleştirirken her adayın etkin `autoSwitchThreshold` payını bu pencerede (ve `weekly` modunun 5 saatlik tükenme kuralını) değerlendirir, 429 yük devretme yedeklerinde ise düz halka sırasını korur. Cooldown, yük devretme sınırları ve yeniden kimlik doğrulama uygunluğu ayrı yerel durum olarak kalır. Hesap başına haftalık çubuklar kullanım yoklamalarından veya gözlemlenen yanıt başlıklarından gelir. |
| `anthropicAccountPool.stickyLimit?` | `number` | `1` | Bir round-robin seçiminde tutulan başarılı yeni oturum bağlamaları. Aralık 1–100. |

Yalnızca ortak 5 saatlik veya haftalık kotanın reddini doğrulayan 429 hesabı soğutur ve değiştirir. Geçici hız sınırı bağlılığı koruyarak hesap kabulünü duraklatır; istek başına aynı hesapta bir kısa yeniden deneme ve uygun başka hesaba bir geçiş yapılabilir. Kanıt başlığı olmayan 429 yalnızca aynı hesapta bir kısa yeniden denemeye izin verir, hesabı soğutmaz ve Retry-After üretmez. Varsayılan tek hesap davranışı değişmez. Fable reddi Sonnet erişimini engellemez; elle seçim ve bağlılık da istenen modelin ortak ve aile kotalarını denetler. Pasif aile bilgisi otuz dakika veya bilinen sıfırlama anında eskir ve tek bir hizmet isteğiyle yeniden doğrulanır. Eşikler esnek tercihlerdir; tüm adaylar tükenince mevcut geri dönüş korunur. Bunlar katı kullanım veya faturalama tavanları değildir. Bağlılık işleme özeldir ve
boyut sınırlıdır. Token yenileme hataları mevcut yeniden kimlik doğrulama kurallarını korur. Doğrulanmış abonelik veya hesap ödeme 403 hatası çıktı başlamadan hesap değiştirebilir ve `Retry-After` veya varsayılan on dakika soğuma uygular. Genel izin reddi hesap değiştirmez. Uygun tüm hesaplar soğuyorsa istemciler bir
kimlik doğrulama hatası değil, bilindiğinde `Retry-After` ile 429 alır.

İsteğin kullanabileceği her hesap tükenmiş kotada tutuluyorsa (ortak 5 saatlik veya haftalık pencere ya da istenen model ailesinin haftalık penceresi), bu 429 hız sınırı değil kullanım sınırıdır: Responses gövdesi `error.type` ve `error.code` olarak `usage_limit_reached` taşır ve tutulan her hesabın upstream sıfırlama zamanı biliniyorsa `resets_at` (en erken sıfırlamanın epoch saniyesi) ekler. Codex "exceeded retry limit" olana kadar yeniden denemek yerine durur ve ne zaman tekrar deneneceğini gösterir. Son hesabın tükenmiş kota reddi, yedek kalmadığında aynı yanıtı alır. Tutulan hesaplardan biri yalnızca geçici olarak hız sınırına takılmışsa, bir model ailesini yeniden doğruluyorsa veya yetki nedeniyle reddedilmişse yanıt yeniden denenebilir `rate_limit_exceeded` olarak kalır. Combo hedefleri, combo'nun sonraki hedefe geçebilmesi için hız sınırı biçimini korur. Yerel `/v1/messages` Anthropic'in `rate_limit_error` türünü korur; mesajı kullanım sınırını belirtir.

Taze bir kullanım okuması (dashboard Sağlayıcılar sayfası veya `ocx account list anthropic --quota --refresh`) reddedilen her pencerenin %100'ün altında olduğunu gösterdiğinde kota soğuması, `Retry-After`'dan da pencere sıfırlamasından da gelse erken kalkar. Plan yükseltmesi veya erken yeniden açılan bir pencere buna örnektir. Retten önce başlayan bir okuma onu asla kaldırmaz; yetki 403 soğumaları sürelerini bekler.

:::caution[Deneysel]
Anthropic hesap politikası riskini anlamadığınız sürece bunu devre dışı bırakın.
Emin olmadığınızda manuel `ocx account use anthropic <id>` geçişini tercih edin.
:::

### Anthropic · Pool 2 (`anthropic2`)

`anthropic2` ("Anthropic · Pool 2"), kendi hesap havuzuna sahip ikinci yerleşik Anthropic OAuth sağlayıcısıdır. `anthropic` ile aynı Anthropic uygulamasını çalıştırır: aynı giriş akışı, istek biçimi, yerel Messages ve Responses köprüsü ile aynı model meta verileri. Yalnızca hesaplar ve onları çevreleyen havuz ayrıdır. Havuzu model önekiyle seçersiniz: `anthropic/claude-sonnet-5` birincil havuzu, `anthropic2/claude-sonnet-5` ise Pool 2'yi kullanır.

Pool 2 siz ekleyene kadar etkin değildir. `ocx login anthropic2` ile giriş yapın veya dashboard Sağlayıcılar sayfasında **Anthropic · Havuz 2** ekleyin. İlk başarılı giriş, `"anthropicOAuthInstance": "anthropic2"` işaretiyle `providers.anthropic2` oluşturur. Pool 2 hiçbir zaman varsayılan sağlayıcı olmaz: öneksiz `claude-*` model adları, varsayılan model ve Claude Code çağıran yönlendirmesi `anthropic` olarak çözümlenmeye devam eder. Daha önce kendiniz oluşturduğunuz işaretsiz bir `anthropic2` girdisi özel anlamını korur; giriş ad çakışmasını reddeder ve ne girdiyi ne de kimlik bilgilerinizi yeniden yazar.

Pool 2 havuz ayarlarını kendi sağlayıcı girdisinden okur. Anahtarlar, varsayılanlar ve davranış yukarıdaki üst düzey `anthropicAccountPool` ile aynıdır ve birincil havuzdan hiçbir şey devralınmaz. `providers.anthropic.anthropicAccountPool` veya bu alanın başka herhangi bir sağlayıcıdaki karşılığı reddedilir.

```json
{
  "anthropicAccountPool": { "enabled": true, "strategy": "quota" },
  "providers": {
    "anthropic2": {
      "adapter": "anthropic",
      "authMode": "oauth",
      "baseUrl": "https://api.anthropic.com",
      "anthropicOAuthInstance": "anthropic2",
      "anthropicAccountPool": { "enabled": true, "strategy": "round-robin" }
    }
  }
}
```

İki havuz opencodex içinde yalıtılmıştır:

- **Kimlik bilgileri:** Pool 2 hesapları korumalı kimlik bilgisi deposunda kendi `anthropic2` anahtarı altında saklanır. Belirteci veya doğrulanmış Anthropic hesabı diğer havuzda zaten saklı olan bir giriş reddedilir.
- **Havuz ayarları ve çalışma durumu:** seçim, oturum bağlılığı, soğuma süreleri, duraklatmalar, model rotaları ve hesap başına eşikler tek bir havuza aittir. Rotadaki `fallback: true` yalnızca aynı havuz içinde genişletir.
- **Kota ve kullanım:** kullanım yoklamaları, kota önbellekleri ve kullanım atfı havuz başına kaydedilir; bu yüzden iki havuzda da bulunan bir hesap kimliğinin iki ayrı kaydı olur.
- **Sıfırlama hakları:** Pool 2, birincil havuzun değişmeyen günlüğünün yanında kendi günlüğünü (`anthropic2-reset-grant-ledger.json`) tutar.
- **Kurtarma:** doğrudan bir `anthropic2/<model>` isteği hiçbir zaman birincil havuza düşmez ve Pool 2'deki bir hız sınırı veya ret birincil havuzdaki bir hesabı soğumaya almaz. İki havuzu da adlandıran açık bir combo, bildirdiğiniz hedefleri korur.

Bu ayrım opencodex içindeki bir yönlendirme sınırıdır. Anthropic'in hesaplarınıza nasıl davrandığını ve yukarıda açıklanan hesap politikası riskini değiştirmez.

Pool 2 hesapları yalnızca tarayıcı OAuth ile eklenir. `anthropic` sağlayıcısından farklı olarak Pool 2, Claude Code CLI belirtecini hiçbir zaman içe aktarmaz, benimsemez veya geri yazmaz; bu fark kasıtlıdır. Pool 2 boş başlar ve kullanılabilir Pool 2 hesabı olmayan bir Pool 2 isteği, birincil havuzdan veya Claude Code'dan kimlik bilgisi ödünç almak yerine kimlik doğrulama hatasıyla başarısız olur.

Hesap komutları ve yönetim API'leri havuzu adıyla belirtir: `ocx account pool anthropic2 …`, `ocx account auto-switch anthropic2 …`, `ocx account routes anthropic2 …` ve `ocx account anthropic-reset-grants --provider anthropic2`. Havuz ayarları ve sıfırlama hakları uç noktaları `provider: "anthropic2"` kabul eder; belirtilmezse birincil havuz kullanılmaya devam eder.

#### Yardımcı havuz seçimi (`anthropicInstance`)

Web arama ve görsel yardımcıları, genel `webSearchSidecar` ve `visionSidecar` ayarlarında ve Claude Code geçersiz kılmaları `claudeCode.webSearchSidecar` ile `claudeCode.visionSidecar` içinde isteğe bağlı bir `anthropicInstance` alanı kabul eder. Yardımcının arka ucu Anthropic olduğunda dashboard bunu **Hesap havuzu** seçimi olarak gösterir.

| Değer | Davranış |
| --- | --- |
| ayarlanmamış (varsayılan) | Geçerli isteğin havuzunu izler: bir `anthropic2/<model>` isteği Pool 2'yi, bir `anthropic/<model>` isteği birincil havuzu kullanır. Başka bir sağlayıcıdan gelen istek mevcut yardımcı keşfini korur ve bu keşif Pool 2'yi hiçbir zaman seçmez. |
| `"anthropic"` | Her zaman birincil havuzu kullanır. |
| `"anthropic2"` | Her zaman Pool 2'yi kullanır. |

Alan yalnızca yardımcının arka ucu Anthropic olarak çözümlendiğinde uygulanır. Başka bir arka uçla ayarlamak doğrulama hatasıdır; web arama varsayılan olarak OpenAI kullandığından `"backend": "anthropic"` da ayarlayın. Diğer havuzla nitelenmiş bir yardımcı model, örneğin `"anthropicInstance": "anthropic2"` ile birlikte `anthropic/claude-sonnet-5`, de reddedilir. Seçilen havuzda kullanılabilir hesap yoksa yardımcı hiçbir şey göndermeden başarısız olur; diğer havuza geçmez. Ana istek bu durumda o yardımcı olmadan devam eder. Ayarlanmamış bir seçim `"anthropic"` olarak değil, yok olarak kaydedilir.

```json
{
  "webSearchSidecar": { "backend": "anthropic", "anthropicInstance": "anthropic2" }
}
```

:::caution[Sürüm düşürme]
Pool 2 içermeyen sürümler `anthropic2` girdisini anlamaz. Daha eski bir sürümü kurmadan önce proxy'yi durdurun, `config.json` ve `auth.json` dosyalarını yedekleyin ve `providers.anthropic2` girdisini `config.json` dosyasından kaldırın. Pool 2, birincil havuzun kimlik bilgilerini hiçbir zaman taşımaz veya yeniden yazmaz. Pool 2 etkinken yerinde sürüm düşürme desteklenmez.
:::

### `oauthAccountFailover`

Genel OAuth havuzunda `providers.<name>.oauthAccountFailover.enabled`, genel `oauthAccountFailover.enabled` ayarından (varsayılan olarak kapalı) önceliklidir. Proaktif seçim için duraklatılmamış ve yeniden oturum açılması gerekmeyen en az iki hesap gerekir. `pool.kernel` açıkça `false` olarak ayarlanmadıkça açıktır.

`providers.<name>.oauthAccountFailover.autoSwitchThreshold` (0–100 arasında bir tam sayı, varsayılan %80) yalnızca çekirdek ve proaktif seçim açıkken `strategy: "fill-first"` ile kullanılır. Etkin hesabın ölçülen kullanımı eşiğe ulaştığında havuz başka bir uygun hesap seçebilir. Eşik kullanımı sınırlamaz. Açıkça `0` verilirse kullanıma bağlı geçiş kapanır. Kullanımın bilinmemesi tek başına geçişi tetiklemez. 429 sonrası geçiş proaktif tercihten ve eşikten bağımsızdır.

### Yönetilen kayıt biçimleri

`apiKeys[]` girdileri `id`, `name`, oluşturulan `key` ve ISO `createdAt`
dizelerini içerir. `codexAccounts[]` girdileri isteğe bağlı `plan`,
`chatgptAccountId` ve gizlilik açısından güvenli `logLabel` ile birlikte `id`,
`email` ve `isMain` gerektirir. Bu kayıtlar normalde kontrol paneli tarafından
yönetilir.

### `tokenGuardian` (`OcxTokenGuardianConfig`)

| Alan | Tip | Varsayılan | Anlamı |
| --- | --- | --- | --- |
| `enabled?` | `boolean` | `false` | Genel proaktif yenileme anahtarı. |
| `tickSeconds?` | `number` | `21600` | Tarama aralığı (6 saat, minimum 60 saniye). |
| `jitterSeconds?` | `number` | `300` | Bir taramadan önceki rastgele gecikme. |
| `concurrency?` | `number` | `3` | Maksimum eşzamanlı yenileme. |
| `leadSeconds?` | `number` | `900` | Bir tıkın ötesinde ekstra yenileme ön süresi. |
| `failureBackoffBaseSeconds?` | `number` | `300` | İlk geçici arıza geri çekilmesi. |
| `failureBackoffMaxSeconds?` | `number` | `3600` | Geri çekilme tavanı ve kalıcı arıza gecikmesi. |
| `codexWarmupEnabled?` | `boolean` | `false` | Sentetik Codex havuz hesabı doğrulamasına dahil olun. |
| `codexWarmupMaxAgeSeconds?` | `number` | `691200` | 8 gün sonra bir hesabı yeniden doğrulayın. |
| `codexWarmupModel?` | `string` | `gpt-6-luna` | İsteğe bağlı ısınma için kullanılan yerel model. |

## Sabit sağlayıcı uç noktaları

Yönlendirme, adaptörden önce bir sağlayıcı uç noktasını çözer. Çoğu yerleşik
için kayıt defteri uç noktası yapılandırılmış `baseUrl`'i yener. Dört girdi türü
yapılandırılmış URL'yi korur:

- geçersiz kılma etkin sağlayıcılar: `ollama`, `vllm`, `lm-studio`, `omlx`, `rapid-mlx`, `litellm`,
  `qwen-cloud` ve `alibaba-token-plan-intl`;
- `azure-openai` ve `cloudflare-ai-gateway` gibi kullanıcı tarafından doldurulan
  kayıt defteri şablonları;
- aynı adlı daha eski bir özel hedefi koruyan yükseltilmiş sabit API anahtarı
  önayarları; ve
- kayıt defterinde bulunmayan sağlayıcılar.

Adaptörler çözümlenen URL'yi daha sonra ayarlayabilir. Örneğin Kiro, kurallı
`runtime.{region}.kiro.dev` için içe aktarılan kimlik bilgisinin API bölgesini
takip eder. Bkz. [Adaptörler](/tr/reference/adapters/).

Yönlendirme `baseUrl`'i attığında opencodex kayıt defteri uç noktasını ve
yalnızca yapılandırılmış kaynağı günlüğe kaydeder; yapılandırılmış bir yolun
kendisi bir kimlik bilgisi içerebilir. Kullanılmayan URL'yi kaldırın veya
hedeflenen bölgeyle eşleşen sağlayıcı girdisini seçin. `alibaba-token-plan`
Pekin'e sabitlenirken, `alibaba-token-plan-intl` uluslararası uç noktaları
kapsar.

Bozuk bir `openai-responses` ağ geçidi için onarım sağlayıcı nesnesine aittir:

```json
{
  "providers": {
    "custom-gateway": {
      "adapter": "openai-responses",
      "baseUrl": "https://gateway.example/v1",
      "apiKey": "${GATEWAY_KEY}",
      "responsesItemIdRepair": {
        "reasoning": ["rs_0"],
        "message": ["msg_0"],
        "repairMissingTerminalIds": true
      }
    }
  }
}
```


Yer tutucu listeleri tam eşleşmelerdir. Normal/durum bilgili Responses
sağlayıcıları için alanı ayarlanmamış bırakın, böylece doğrudan geçiş bayt bayt
aynı kalır.

## Cursor sağlayıcısı (`adapter: "cursor"`)

Cursor köprüsü deneyseldir. `ocx login cursor` komutundan sonra
`providers.cursor`'ı ekleyin veya düzenleyin. Cursor Router'ın optimizasyon
merdiveni ayrı Codex kimlikleri olarak sunulur çünkü seçici Cursor'a özgü model
parametrelerini işleyemez:

| Codex modeli | Cursor Router modu |
| --- | --- |
| `cursor/auto` | Takım/hesap varsayılanı |
| `cursor/auto-cost` | Maliyet |
| `cursor/auto-balance` | Denge |
| `cursor/auto-intelligence` | Zeka |

Açık varyantlar, Cursor'ın `default` modelini `optimization` parametresiyle
göndererek her istekte seçimi korur. Canlı keşif `default`'u atladığında
kullanılabilir kalırlar.

Cursor sunucu güdümlü yerel araçlar varsayılan olarak devre dışıdır. Codex kendi
onayı ve sanal alan politikasıyla `apply_patch` ve `exec_command` gibi kendi
araçlarını kullanmaya devam eder:

- `"off"` (varsayılan), Cursor yerel `read`, `write`, `delete`, `ls`, `grep`,
  `shell` ve `fetch` yürütmesini reddeder.
- `"on"`, güvenilen yerel yürütmeyi seçer ve Codex onay/sanal alan anlambilimini
  atlar.
- `"codex-sandbox"` uyumluluk için tutulur ancak `"off"` gibi kapalı olarak
  başarısız olur; istek düzyazısı güvenilir sanal alan kanıtı değildir.

```json
{
  "providers": {
    "cursor": {
      "adapter": "cursor",
      "baseUrl": "https://api2.cursor.sh",
      "authMode": "oauth",
      "defaultModel": "auto",
      "nativeLocalExec": "off"
    }
  }
}
```

Alanı üst düzeyde değil `providers.cursor` üzerinde ayarlayın. Kontrol panelinde
**Sağlayıcılar → Cursor → JSON Düzenle**'yi kullanın, kaydedin ve yeniden
başlatın. Eski `unsafeAllowNativeLocalExec: true`, yalnızca `nativeLocalExec`
ayarlanmadığında `nativeLocalExec: "on"` değerine eşittir. MCP, ekran kaydı ve
bilgisayar kullanımı `mcpServers` ve `desktopExecutor` tarafından ayrı ayrı
denetlenir.

Her `mcpServers.<ad>`, `command` (stdio) veya `url` (Akışlanabilir HTTP) kabul
eder. Stdio ayrıca `args`, `env` ve `cwd` kabul eder; HTTP `headers` kabul eder.
Her ikisi de `enabled` (varsayılan true) ve `toolPrefix` destekler.
`desktopExecutor`, `computerUseCommand`, `recordScreenCommand`, `cwd`, `env` ve
`timeoutMs` (varsayılan `30000`) kabul eder. Komutlar `sh -c` aracılığıyla
çalışır, stdin'den bir JSON isteği okur ve stdout'a bir JSON sonucu yazmalıdır.

:::caution[Güvenlik]
Varsayılan geri döngü bağlantısı, çok kullanıcılı bir ana bilgisayardaki diğer
kullanıcılar da dahil olmak üzere herhangi bir yerel süreci kimlik doğrulama
olmadan kabul eder. Tüm veri düzlemi arayanlarına güvenilmedikçe ve Codex onay
ve sanal alan anlambilimini kasıtlı olarak atlamayı kabul etmedikçe yerel
yürütmeyi kapalı bırakın.
:::

## xAI Grok 4.7

Grok 4.7, OAuth üzerinde Fast ile `low` / `medium` / `high` / `xhigh` düzeylerini ve 500.000 tokenlık bağlam penceresini destekler. [xAI standart fiyatı](https://docs.x.ai/developers/models/grok-4.7) milyon token başına giriş için $2,00, önbellekli giriş için $0,50 ve çıkış için $6,00; 200.000 token ve üzeri bağlamda sırasıyla $4,00 / $1,00 / $12,00’dır.

Sağlayıcı için açık bir `fastWire` yapılandırılmadığında, `allowedModels` ile sınırlandırılmış bir opencodex API anahtarının OAuth Fast istekleri için `xai/grok-4.7-build-fast` (veya sağlayıcı öneki olmayan model kimliği) iznine sahip olması gerekir. Yalnızca `xai/grok-4.7` izni bu Fast modeline erişim sağlamaz. Yalnızca Fast modeline izin veren anahtar bu modeli kullanabilir; normal istekler veya Fast kapalıyken yapılan istekler yine `xai/grok-4.7` izni gerektirir. Açık bir `fastWire` yapılandırılmışsa gerçekten gönderilen modele izin verin: örneğin, `service-tier` türü `xai/grok-4.7` modelini korur ve bu modelin iznini gerektirir. Sağlayıcı kısıtlamaları geçerliliğini korur.

## xAI Responses konuşmasını sürdürme

Normalleştirmeden sonra xAI’a gönderilecek istek hâlâ hem önceki yanıt kimliğini hem de talimatları içeriyorsa OpenCodex isteği göndermeden durdurur. İstemci `previous_response_not_found` (HTTP 400 veya WebSocket hatası) alır. Devam etmek için konuşmanın tamamını güncel talimatlarla ve `previous_response_id` olmadan yeniden gönderin. Yalnızca kimliği kullanan devam istekleri değişmez.

## OpenRouter sağlayıcı yönlendirmesi

OpenRouter bir modeli birkaç çıkarım sağlayıcısı aracılığıyla sunabilir.
`openRouterRouting` istekleri tercih edilen sağlayıcılarda tutar;
`modelOpenRouterRouting` tam model kimlikleri için onun yerini alır. Bu, istem
önbelleği bağlılığı için yararlıdır çünkü önbellek desteği, saklama, isabet
oranları ve fiyatlandırma çıkarım sağlayıcısına göre değişir.

Sağlayıcı adları OpenRouter slug'larıdır. `allowFallbacks: false` kapalı olarak
başarısız olur; `true`, sıralı listeden sonra başka bir uygun sağlayıcıya izin
verir. `only` her zaman bir izin listesidir.

```json
{
  "providers": {
    "openrouter": {
      "adapter": "openai-chat",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "${OPENROUTER_API_KEY}",
      "openRouterRouting": {
        "order": ["deepseek"],
        "allowFallbacks": false
      },
      "modelOpenRouterRouting": {
        "anthropic/claude-sonnet-5": {
          "only": ["anthropic"],
          "allowFallbacks": false
        }
      }
    }
  }
}
```

Model anahtarları, dış opencodex sağlayıcı öneki olmadan tam yerel OpenRouter
kimlikleridir. `openrouter/anthropic-claude-sonnet-5` seçimi model kuralını
uygulamadan önce yerel `anthropic/claude-sonnet-5`'i geri yükler.

## Vercel AI Gateway sağlayıcı yönlendirmesi

Vercel AI Gateway bir modeli birden çok temel çıkarım sağlayıcısı arasında
yönlendirebilir. `vercelGatewayRouting` sağlayıcı genelindeki tercihleri
yapılandırır; `modelVercelGatewayRouting` tam model kimlikleri için onun yerini
alır. İkisi de ayarlanmazsa `resolveVercelGatewayRouting()` `undefined` döndürür;
böylece Chat istek oluşturucuları `provider` alanını atlar ve Vercel AI Gateway
varsayılan dinamik yönlendirme davranışını korur.

- `order`: Öncelik sırasına göre Vercel AI Gateway yukarı akış sağlayıcı slug'ları.
- `only`: Uygun Vercel AI Gateway yukarı akış sağlayıcılarını sınırlayan açık izin listesi.
- `sort`: Uygun sağlayıcıları `"cost"` (en düşük maliyet), `"ttft"` (ilk belirtece kadar geçen süre) veya `"tps"` (saniye başına belirteç) ölçütüne göre otomatik sıralar.

```json
{
  "providers": {
    "vercel-ai-gateway": {
      "adapter": "openai-chat",
      "baseUrl": "https://ai-gateway.vercel.sh/v1",
      "apiKey": "${VERCEL_AI_GATEWAY_KEY}",
      "vercelGatewayRouting": {
        "sort": "ttft"
      },
      "modelVercelGatewayRouting": {
        "zai/glm-5.2": {
          "only": ["novita", "deepinfra"],
          "order": ["novita", "deepinfra"]
        }
      }
    }
  }
}
```

Model anahtarları, dış OpenCodex sağlayıcı öneki olmadan herkese açık Vercel
model seçicileridir. `vercel-ai-gateway/zai-glm-5.2` seçimi, model kuralını
uygulamadan önce yerel `zai/glm-5.2` kimliğini geri yükler. Aynı eşleme yerel bir
`vercel/<model-id>` seçicisi için de geçerlidir: OpenCodex'te kodlanmış
`vercel-ai-gateway/vercel-<model-id>` seçicisini kullanın ve model anahtarı olarak
`vercel/<model-id>` değerini koruyun.

## Statik model izin listeleri

`liveModels: false` iken `models` boşsa veya atlanmışsa başlangıç listesine önce yapılandırılmış
`defaultModel`, ardından `retainModels` eklenir. Yinelenen kimliklerde ilk geçen korunur.
Açıkça belirtilmiş, boş olmayan `models` listesini ise `retainModels` izler; farklı bir `defaultModel`
kendiliğinden eklenmez. Bu model yine de `models` veya `retainModels` içinde açıkça belirtilebilir.
Bu alanların hiçbiri kimlik sağlamıyorsa başlangıç listesi boştur. Bu sıra, son seçici sırasını
garanti etmez. `selectedModels`, `disabledModels` ve sağlayıcının devre dışı bırakılması kuralları
geçerliliğini korur. `authMode: "forward"` ayrı dalında kalır ve bu yönlendirilmiş statik listeyi
kullanmaz. Bu kurallar canlı keşif başarısızlığındaki geri dönüş davranışını değiştirmez.

Canlı keşif,
önbelleğe almadan önce 16 MiB'den veya 2.000 ham model satırından fazlasını
reddeder; yerleşik önayarlar daha düşük sınırlar kullanabilir ve sohbete uygun
satırlara filtre uygulayabilir. Büyük boyutlu veya hatalı biçimlendirilmiş
sonuçlar eski/yapılandırılmış geri dönüşü takip eder. Geçerli bir sıfır uygun
sonuç yetkili kalır ve sessizce değiştirilmez veya kesilmez.

Keşfin hala çalışması gerektiğinde ancak Codex ve `/v1/models` içinde yalnızca
seçilen kimliklerin görünmesi gerektiğinde `selectedModels` kullanın. Kontrol
paneli daha sonraki izin listesi değişiklikleri için keşfedilen tam listeyi
korur.

Önizleme GPT-5.6 geri dönüş girdileri aynı mekanizmayı kullanır. OpenAI API
anahtarı önayarı temel ve Pro kimliklerini `1050000` bağlam ve `922000` maksimum
girdi ile tohumlar; OpenRouter `openai/gpt-5.6-sol`, `openai/gpt-5.6-terra` ve
`openai/gpt-5.6-luna`'yı `1050000` bağlam ile tohumlar. Yerel Pool/Direct pencereleri
[ayrılmış OpenAI sağlayıcı politikasını](/reference/configuration/providers/#reserved-openai-providers) izler; senkronize edilen katalog `xhigh`'ı ayrı tutarken `max` bildirir.

```json
{
  "providers": {
    "openrouter": {
      "adapter": "openai-chat",
      "baseUrl": "https://openrouter.ai/api/v1",
      "apiKey": "${OPENROUTER_API_KEY}",
      "liveModels": false,
      "models": ["deepseek/deepseek-v4-flash", "qwen/qwen3-coder-plus"]
    }
  }
}
```

## Model görünen adı düzenleyicisi

Kontrol panelindeki **Models**, keşfedilen modeller için okunabilir adları kalıcı olarak kaydetmenizi sağlar. Sağlayıcıyı genişletin, keşfedilen
bir modeli bulun ve **Name** seçeneğini seçin. Okunabilir bir etiket kaydederken iletişim kutusu
tam `provider/model` seçicisini görünür tutar. Sağlayıcı meta verilerine veya varsayılan seçici
gösterimine dönmek için **Reset name** seçeneğini seçin. **Name** yalnızca görünümü değiştirir;
ayrı takma ad kalemi kısa yönlendirme takma adını değiştirir ve bir görünen ad düzenleyicisi
değildir. Yerel OpenAI ve özel model satırları mevcut kontrollerini korur.

Değişiklik kaydedildiği halde yenileme başarısız olursa iletişim kutusu kaydedilen geçersiz kılma
değerini yansıtır ve **Retry** kullanılabilir kalır. Sunucu katalog yakınsamasının başarısız
olduğunu bildirdiyse Retry bu işlemi tekrarlar; yalnızca liste isteği başarısız olduysa listeyi
yeniden yükler. Sıfırlama sonrası kurtarma, sıfırlama işlemini korur ve eski adı geri getirmez.
İsteklerin, yazma işlemini ve ardından gelen liste yenilemesini kapsayan 60 saniyelik bir süresi
vardır. Zaman aşımı yazma işlemini geri almaz: başka bir değişiklik yapmadan önce **Retry** ile
geçerli adı kontrol edin.

## Tam örnek

```json
{
  "port": 10100,
  "defaultProvider": "openai",
  "providers": {
    "openai": {
      "adapter": "openai-responses",
      "baseUrl": "https://chatgpt.com/backend-api/codex",
      "authMode": "forward"
    },
    "anthropic": {
      "adapter": "anthropic",
      "baseUrl": "https://api.anthropic.com",
      "authMode": "oauth",
      "defaultModel": "claude-sonnet-4-6"
    },
    "ollama-cloud": {
      "baseUrl": "https://ollama.com/v1",
      "apiKey": "${OLLAMA_API_KEY}",
      "defaultModel": "glm-5.2",
      "noVisionModels": ["glm-5.2", "gpt-oss", "qwen3-coder", "deepseek-v4-flash"]
    }
  },
  "subagentModels": ["anthropic/claude-opus-5", "ollama-cloud/glm-5.2"],
  "disabledModels": [],
  "websockets": false,
  "webSearchSidecar": {
    "maxSearchesPerTurn": 3,
    "routedModelStallTimeoutMs": 200000,
    "timeoutMs": 60000
  },
  "visionSidecar": { "enabled": true }
}
```

### `anthropicAccountPool.routes`

`anthropicAccountPool.routes`, modeli kayıtlı Anthropic OAuth hesap kimliklerine bağlar. Havuz açıkken büyük/küçük harfe duyarlı `match` kalıbıyla ilk eşleşen kural ilk seçimi ve 429 yeniden denemesini sınırlar. `fallback: true` yalnızca kuralda uygun hesap kalmadığında normal havuza döner.


### `promptLengthPricing`

İsteğe bağlı `promptLengthPricing` alanı dört temel ücreti genişletir. `mode: "automatic"` (veya alanın olmaması) katalog bağlam kurallarını korur; `mode: "flat"` bunları devre dışı bırakır. `mode: "custom"` için pozitif güvenli tamsayı `thresholdTokens`, `"gt"` (>) veya `"gte"` (≥) değerli `comparison` ve dört mutlak alternatif ücret içeren `rates` kullanılır. Eşik, önbellek okuma ve yazma dahil tüm istem tokenlarını sayar; çıktıyı saymaz. Seçilen ücretler çıktı dahil isteğin tamamına uygulanır ve eşiğin her iki tarafında katalog kuralının yerini alır. Fast/Priority ayarlamaları ücretler seçildikten sonra bir kez uygulanır ve katalogda bu model için yayımlanan Priority ilişkisini izler; tahmin yalnızca katalog bu ilişkiyi `lower-bound` olarak bildirdiğinde (şu anda xAI Grok) alt sınır olarak işaretlenir; katalog kuralı olmayan bir modelde Priority çarpanı bir kez uygulanır. **Models → Price** üzerinden yapılandırın. **Reset to automatic**, temel ücretler ve kural dahil tüm geçersiz kılmayı siler. Eski yapılandırmalar uyumludur; bu ayarlar gösterilen tahminleri ilgilendirir.


Ana hesap korumasında kısa ve uzun pencerenin her biri varsayılan olarak %98 eşiğine sahiptir; değerler 80–100 arası tam sayı ve `short <= long` olmalıdır. Her pencere bağımsız engeller. Bilinen sıfırlama zamanı geçince o pencere engeli bırakır ve yeni kullanım okuması ister; sıfırlama bilinmiyorsa gözlenen engel yeni kanıta kadar sürer. `__main__` için `use-remaining` ve limit sonrası harcama izni olan kullanılabilir krediler kilidi aşar. Ana kartta bir pencere geçici olarak %100'e kadar kullanıma açılabilir; `PUT /api/settings` içindeki `codexMainAccountHardLockUnlock` veya `codexMainAccountHardLockResume` ya da `ocx system settings --main-account-hard-lock-unlock short` / `--main-account-hard-lock-resume short` da kullanılabilir (`short`, `long`, `both` değerleri tek başına gönderilir). Eşikler karttan veya `--main-account-hard-lock-short N` ve `--main-account-hard-lock-long N` ile değiştirilir. Geçici izin pencerenin sıfırlanmasında, ana giriş değiştiğinde, farklı bir sıfırlama görüldüğünde veya OpenCodex yeniden başladığında biter; sıfırlama bilinmiyorsa en fazla bir pencere sürer. %100'de Codex Desktop tüm modeller için Gönder düğmesini kapatır. Geçersiz ayarlar başlangıç tanılarında ve `mainAccountHardLock.configIssues` içinde görünür.
