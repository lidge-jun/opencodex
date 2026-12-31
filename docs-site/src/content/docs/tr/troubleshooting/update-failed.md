---
title: Windows'ta güncelleme başarısız
description: npm kurulum adımında başarısız olan ocx update sonrasında kurulumun durumu, güncellemeyi güvenle tamamlama ve kalan klasörleri temizleme.
---

Bu sayfa, çoğunlukla Windows'ta `ocx update` veya pano güncellemesinin
[#5624](https://github.com/lidge-jun/opencodex/issues/5624) örneğindeki gibi yarıda
kalması içindir:

```text
update command failed (1)
exit 1 · code: ENOTDIR · syscall: mkdir
```

Ardından paketin yanında, `bunx.exe` kullanımda olduğu için silinemeyen (`EPERM`)
bir klasör kalabilir.

## Kurulumun durumu

npm kurulumunda güncelleyici, yeni sürümü proxy çalışırken ayrı bir hazırlık
klasörüne indirir ve kontrol eder. Bu adım başarısız olursa proxy durdurulmaz. Yalnızca
kontrolden geçen sürüm, proxy durdurulduktan sonra eskisinin yerine geçer. Bu sırada
kayıt defterindeki sürüm veya kurulu paket değişirse güncelleyici en fazla iki kez
yeniden hazırlık yapar.

Bun ve pnpm kurulumları, kurulumdan önce proxy'yi durdurur. Durdurduktan sonraki bir
adım başarısız olursa önceki sürüm kurulu kalır veya mümkünse geri konur. Güncelleyici
çıkmadan önce eski arka plan servisini veya proxy'yi yeniden başlatır. Çalışan
proxy'ye dönmek için yeniden kurmanız gerekmez.

Terminal, güncellemeden önceki ayarlarınızın geri yüklenmediğini söylüyorsa henüz yeniden denemeyin ve
yeniden kurmayın. Önce
[Güncelleme ayarlarınızı geri yükleyemediyse](#if-an-update-could-not-put-your-settings-back) bölümünü izleyin.

Kontrol edin:

```bash
ocx --version
ocx status
```

Windows'ta npm veya pnpm ile kurulum yapıldıysa pano, paket değiştirilmeden önce güncellemenin neden durduğunu gösterebilir. Hizmet durdurulurken erişim reddedilmiş, hizmet veya işlem durumu okunamamış, sarmalayıcı işlemin sahipliği doğrulanamamış ya da durdurmayı doğrulamak için yeterli süre kalmamış olabilir. Aynı Windows hesabında `ocx stop` çalıştırın. Hizmetin durduğu doğrulandıktan sonra `ocx update` çalıştırın.
Diğer hatalarda ayrıntıları görmek için terminalde `ocx update` çalıştırın. Kurulum çıktısı yerel yollar içerebildiğinden pano ham çıktıyı göstermez.

npm veya pnpm güncellemesi, Windows Görev Zamanlayıcı'da kayıtlı bir görev için güncel işlem listesine ihtiyaç duyduğunda listeyi bir kez okur. Görevi durdurmak ve sonucu doğrulamak için yeterli süre kalıyorsa bu okumanın normalde beş saniye olan sınırı on saniyeye kadar çıkabilir. `ocx stop` doğrudan çalıştırıldığında sınır beş saniyedir.

## Güncellemeyi tamamlama

OpenCodex ayarlarınızın geri yüklenmesinin tamamlanmadığını bildiriyorsa bu adımları atlayın. Bkz.
[Güncelleme ayarlarınızı geri yükleyemediyse](#if-an-update-could-not-put-your-settings-back).

1. OpenCodex dosyalarını çalıştırabilecek uygulamaları kapatın: Codex uygulaması,
   `ocx` veya `bunx` başlatan terminaller ve OpenCodex sistem tepsisi uygulaması.
   Çalışan `bun.exe` veya `bunx.exe`, Windows'ta dosyalarını kilitli tutar.
2. Terminalden yeniden `ocx update` çalıştırın.
3. Aynı hata sürerse `ocx status` çalıştırıp devam eden kurtarmanın bitmesini bekleyin.
   Güncelleyici proxy'yi yeniden başlattıysa onu yöneten uygulama veya servis üzerinden
   (`ocx stop`, servisi veya masaüstü uygulaması) durdurup durduğunu doğrulayın.
   Kurulumu yöneten aynı paket yöneticisiyle yeniden kurun. OpenCodex servisinin
   yönettiği npm kurulumu için:

   ```bash
   ocx stop
   npm install -g --allow-scripts=bun @bitkyc08/opencodex@latest
   ocx service restart
   ```

   Kurulumdan sonra yöneten servis veya masaüstü uygulamasıyla başlatın; bağımsız
   çalıştırıyorsanız `ocx start` kullanın. Önizleme kanalındaysanız `latest` yerine `preview` yazın.

<a id="if-ocx-is-missing-after-an-interrupted-update"></a>

## Yarıda kesilen bir güncellemeden sonra ocx yoksa

Bir npm güncellemesi önce kurulu sürümü kenara, ardından yeni sürümü onun yerine taşır. Bilgisayar bu iki adım
arasında kapanırsa `ocx` komutu ortadan kalkar.

Güvenliyse arka plan hizmeti bunu bir sonraki başlangıcında onarır. Eski bir sürümle kurulan hizmet bunu bir sonraki
`ocx service install` veya `ocx service repair` ile öğrenir. İsteğe bağlı yerel Windows hizmeti
(`ocx service install --native`) bunu onarmaz.

Diğer tüm durumlarda, güncellemenin paketi değiştirmeden önce yazdırdığı komutu çalıştırın. Varsayılan OpenCodex
klasörüyle komut şudur:

```bash
node ~/.opencodex/update/selector.mjs repair
```

Windows'ta PowerShell içinde:

```powershell
node "$HOME\.opencodex\update\selector.mjs" repair
```

Güvenliyse komut önceki sürümü geri koyar. Herhangi bir şey taşımadan önce işlemi reddederse paketleri değiştirmeden
bırakır ve nedenini söyler — örneğin OpenCodex hâlâ çalışıyor olabilir — ve arka plan hizmeti de aynı nedenle durmuş
kalır. Onarım yarıda da başarısız olabilir (örneğin dizin eşitlemesi, doğrulama veya güncelleme kaydının güncellenmesi
sırasında) ve *daha fazla* değişiklik yapılmadan kısmen tamamlanmış bir onarım bırakabilir; yeniden denemeden önce
bildirilen durumu inceleyin. İleti tamamlanmamış bir geri yüklemeden söz ediyorsa
[Güncelleme ayarlarınızı geri yükleyemediyse](#if-an-update-could-not-put-your-settings-back) bölümüyle devam edin.

Node `selector.mjs` dosyasını bulamadığını bildirirse güncelleyici bu dosyayı kuramayacak kadar eskidir ya da dosyayı
yazamamıştır. `ocx` olmadığı hâlde komut `There is no interrupted update to repair` derse geri alabileceği bir güncellemenin
kaydı yoktur. Her iki durumda da aşağıdaki adımları izleyin. Bunlar için ne bu dosya ne de `ocx` gerekir:

1. Artık hiçbir şeyin OpenCodex çalıştırmadığından ve etkin bir güncelleme çalışanı veya paket yükleyicisi
   kalmadığından emin olun. Ayrık çalışan bir `__gui-update-worker` (pano kapandıktan sonra da çalışmayı sürdürebilir),
   `ocx update` veya etkin bir `npm`, `pnpm` ya da `bun` yükleyicisi (Windows'ta ayrıca `npm-install-job.ps1` çalıştıran
   `powershell.exe`) olup olmadığını kontrol edin ve yeniden kurmadan önce etkin güncelleyici veya yükleyicilerin
   bitmesini bekleyin. Hizmeti durdurmayı ve işlemleri listelemeyi
   [sonraki bölümün](#if-an-update-could-not-put-your-settings-back) 1. adımı anlatır.
2. OpenCodex klasörünüzdeki `backups` klasörünü kontrol edin. `backups` klasörünün hiç bulunmadığını
   doğrulayabiliyorsanız (OpenCodex klasörünüz okunabiliyorsa ve içinde kırık bağlantı dahil hiçbir `backups` girdisi
   yoksa), tamamlanmamış bir geri yükleme yoktur ve 3. adıma geçebilirsiniz. `backups` açılamıyor veya okunamıyorsa,
   kırık bir bağlantıysa ya da var olup olmadığını doğrulayamıyorsanız henüz hiçbir şey kurmayın — bunun yerine
   [sonraki bölümü](#if-an-update-could-not-put-your-settings-back) izleyin. Aksi hâlde `backups` klasörünü açın ve her
   `update-<id>` klasöründeki `update-snapshot-fence.json` dosyasına bakın. Yalnızca bütün klasörler sonuçlanmışsa (veya
   hiç `update-<id>` klasörü yoksa) devam edin. Bunun için dosyada `"schema":1` yazmalı, `attemptId` klasörün `<id>`
   değeri olmalı ve `state` değeri `complete`, `creating` veya `incomplete` olmalıdır. Ne bu dosyayı ne de
   `update-snapshot-manifest.json` dosyasını içeren bir klasör de sonuçlanmış sayılır. Diğer her durumda — bir dosyayı
   okuyamıyorsanız da — henüz hiçbir şey kurmayın. Kurmadan veya başlatmadan önce her `update-<id>` klasörünü incelemek
   için [sonraki bölümü](#if-an-update-could-not-put-your-settings-back) izleyin. Bu klasörlerden elle dosya kopyalamayın.
3. Paketi, daha önce kurduğunuz npm ile yeniden kurun. nvm gibi bir sürüm yöneticisi kullanıyorsanız önce o Node
   sürümüne geçin. `npm prefix -g` npm'in kurulum yaptığı klasörü gösterir. Paket başka bir klasördeyse arka plan
   hizmeti onu bulamayabilir.

   ```bash
   npm install -g --allow-scripts=bun @bitkyc08/opencodex@latest
   ```

   Preview kanalını kullanıyorsanız `latest` yerine `preview` yazın. Aksi hâlde daha eski bir sürüm kurulur.

4. Windows'ta 1. adımda zamanlanmış görevi devre dışı bıraktıysanız önce onu etkinleştirin:

   ```bat
   schtasks /change /tn opencodex-proxy /enable
   ```

   Ardından OpenCodex'i hizmetiyle, masaüstü uygulamasıyla veya `ocx start` ile başlatın.

<a id="if-an-update-could-not-put-your-settings-back"></a>

## Güncelleme ayarlarınızı geri yükleyemediyse

`ocx update`, OpenCodex'in npm kurulumunu değiştirmeden önce ayarlarınızı ve diğer durum dosyalarını bir anlık
görüntü klasörüne kaydeder. Yeni sürüm başarısız olursa güncelleyici önce bu dosyaları, sonra önceki sürümü geri
yükler. İlk adım başarısız olur veya yarıda kesilirse bazı dosyalar güncellemeden önceki, bazıları sonraki hâlinde
kalabilir. Bu durumda güncelleyici hiçbir şey başlatmaz ve önceki sürümü ayrı bir yerde saklar.

Dosyaları düzeltene kadar OpenCodex, `ocx update` komutunu ve proxy'yi başlatan veya yeniden başlatan tüm
komutları reddeder. Arka plan servisleri, sistem tepsisi ve istemci başlatıcıları da reddedilir. İleti, anlık görüntü
klasörünü belirtir. `ocx status`, `ocx stop`, `ocx update --plan` ve `ocx help` çalışmaya devam eder. Paketi yeniden
kurmak bu durumu gidermez.

Anlık görüntü klasörü, OpenCodex ana dizinindeki `backups/update-<id>` klasörüdür (Windows'ta
`%USERPROFILE%\.opencodex`, diğer sistemlerde `~/.opencodex` veya `OPENCODEX_HOME` ile belirtilen klasör):

| Anlık görüntü klasöründeki yol | İçerik |
| --- | --- |
| `files/` | Güncellemeden önceki dosyalarınız |
| `live/` | Geri yüklemenin değiştirdiği daha yeni dosyalar. Hiçbir dosya değiştirilmediyse bu klasör yoktur |
| `update-snapshot-manifest.json` | Kaydedilen dosyaların listesi. `"present": false`, güncellemeden önce var olmayan bir dosyayı gösterir |
| `update-snapshot-receipt.json` | Geri yüklemenin yaptıkları. Tüm denetimlerden sonra ve ilk değişiklikten önce yazılır. Bu nedenle dosya yoksa geri yükleme hiçbir dosyayı değiştirmemiştir |
| `update-snapshot-fence.json` | Geri yüklemenin durumu. Geri yükleme reddedildiyse veya başarısız olduysa `error` nedeni gösterir |

Her iki klasör de dosyaların ait olduğu yere göre ayrılır: `opencodex-home` OpenCodex ana dizini, `codex-home` Codex
ana dizini, `user-home` ise kullanıcı klasörünüzdür. `update-snapshot-manifest.json` içindeki `roots` her birinin tam yolunu
gösterir. Dosyalar API anahtarları ve başka kimlik bilgileri içerebilir, bu yüzden onları paylaşmayın ve bir yere
yüklemeyin.

Bu adımlar için çalışan bir `ocx` komutu gerekmez:

1. OpenCodex'i başlatabilecek her şeyi durdurun ve 6. adıma kadar durdurulmuş tutun. Anlık görüntü klasörü `backups`
   içinde olduğu sürece yeni sürüm başlamayı reddeder, ancak önceki sürümde bu denetim bulunmayabilir.

   **Önce süren işlerin bitmesini bekleyin.** Bu adım, diğer OpenCodex ana dizinlerine ait olanlar dahil hesabınızın tüm
   OpenCodex proxy'lerini sonlandırır ve isteklerini keser. Bir proxy'nin hangi ana dizini kullandığı dışarıdan kesin
   olarak anlaşılmaz ve 4. adımdaki kurulum hepsinin çalıştığı paketi değiştirebilir.

   **Proxy'yi her zamanki yolla durdurmayın.** `ocx stop`, tepsideki durdurma komutu, masaüstü uygulamasından çıkmak,
   proxy'nin terminalinde Ctrl+C ve normal bir `kill`, proxy'nin aşağıda açıklanan sürümlere ait dosyaları, örneğin bir
   Remote Link bağlantısının dosyalarını değiştirmesine yol açabilir. 6. adımdan önce oturumu kapatmayın ve bilgisayarı
   yeniden başlatmayın, çünkü oturum açtığınızda servis yeniden başlayabilir. Yine de olursa devam etmeden önce 1. adımı
   yineleyin.

   **Windows'ta zamanlanmış görevi kullanıyorsanız şimdi devre dışı bırakın.** Yeni sürümün dosyaları eksik olduğunda
   görevin betiği, ayarlarınıza bakmadan önceki sürümü kendiliğinden geri koyabilir:

   ```bat
   schtasks /change /tn opencodex-proxy /disable
   schtasks /end /tn opencodex-proxy
   ```

   **İşlemleri listeleyin.** Bağlantı noktasına bakarak karar vermeyin, çünkü takılmış bir proxy de yanıt vermez. macOS ve
   Linux'ta:

   ```bash
   ps axww -o pid,user,command | grep -Ei 'ocx|opencodex|src/cli(/index)?\.ts|__gui-update-worker' | grep -wE 'start|opencodex-desktop|__gui-update-worker|update|npm|pnpm|bun'
   ```

   Windows'ta yönetici olarak açılmış PowerShell kullanın, çünkü diğer terminaller tüm komut satırlarını göstermeyebilir:

   ```powershell
   Get-CimInstance Win32_Process | Where-Object CommandLine -match 'ocx|opencodex|src[\\/]cli([\\/]index)?\.ts|__gui-update-worker|npm-install-job\.ps1' |
     Select-Object ProcessId, @{n='User';e={$o = Invoke-CimMethod -InputObject $_ -MethodName GetOwner; $o.Domain + '\' + $o.User}}, CommandLine |
     Format-List
   ```

   Liste her işlemin kullanıcısını da gösterir. Aşağıda yalnızca OpenCodex'i kullandığınız hesabın işlemlerini ve bu ana
   dizin için başka bir kullanıcı olarak, örneğin `sudo` ile, kendiniz başlattığınız işlemi sonlandırın. Kullanıcı adı
   görünmeyen işlemler dahil başka hiçbir şeye dokunmayın. Bir işlemi `kill -9 <pid>` ile, `sudo` ile başlattıysanız
   `sudo kill -9 <pid>` ile sonlandırın. Windows'ta aynı PowerShell'de `taskkill /f /pid <pid>` kullanın.

   **Etkin güncelleme çalışanlarının ve yükleyicilerin bitmesini bekleyin.** Listede etkin bir güncelleme çalışanı —
   örneğin pano tarafından başlatılan ayrık bir `__gui-update-worker` veya bir `ocx update` işlemi — ya da bir paket
   yükleyicisi (`npm`, `pnpm`, `bun` veya Windows'ta `npm-install-job.ps1` çalıştıran `powershell.exe`) görünüyorsa onu
   sonlandırmayın. Bitmesini bekleyin, ardından devam etmeden veya yeniden kurmadan önce işlemleri yeniden listeleyin.

   **Listede `opencodex-desktop` varsa masaüstü uygulamasını sonlandırın.** Aksi hâlde proxy'sini yeniden başlatır.
   Ardından tepsiyi `Exit Tray` ile kapatın ve `ocx codex` veya OpenCodex shim'li Codex gibi `ocx` üzerinden
   başlattığınız istemcileri kapatın.

   **Arka plan servisini durdurun.** Bu, yukarıda anılan dosyalar için güvenlidir, çünkü servis olarak çalışan bir proxy
   durdurulurken onlara dokunmaz. Kullanmadığınız bir servisin komutu, servisin bulunmadığını bildirir. Bunu yok
   sayabilirsiniz.

   | Arka plan servisi | Komutlar |
   |---|---|
   | Windows, yerel servis (yönetici olarak açılmış terminal) | `sc.exe stop opencodex-proxy-native` |
   | macOS | `launchctl bootout gui/$(id -u)/com.opencodex.proxy` ve `launchctl bootout user/$(id -u)/com.opencodex.proxy` |
   | Linux | `systemctl --user stop opencodex-proxy` |

   **İşlemleri yeniden listeleyin ve kalanları sonlandırın.** Windows'ta önce komut satırında `opencodex-service` geçen
   tüm `wscript.exe` ve `cmd.exe` işlemlerini sonlandırın, çünkü bunlar proxy'yi yeniden başlatır. Ardından tüm
   proxy'leri sonlandırın. Proxy, komut satırı `ocx`, `opencodex`, `src/cli/index.ts` veya `src/cli.ts` öğesini `start`
   argümanıyla çalıştıran işlemdir.

   İşlemleri bir kez daha listeleyin. Bir proxy yeni bir `pid` ile yeniden görünürse onu hâlâ başlatan bir şey vardır.
   Bu durumda 1. adıma baştan başlayın. **Listede etkin bir güncelleme çalışanı, bir yükleyici veya sonlandırmanız
   gereken bir proxy varken 2. adıma geçmeyin.**
2. `backups` klasörünü de içeren OpenCodex ana dizininin tamamını güvenli bir yere kopyalayın. Bu kopyayı OpenCodex
   yeniden düzgün çalışana kadar saklayın.
3. OpenCodex ana dizininizdeki `backups` klasörünü açın ve yalnızca hata iletisinde adı geçen klasöre değil, **her**
   `update-<id>` klasörüne bakın. **Anlık görüntü dosyalarının hiçbirini elle yerine kopyalamayın veya taşımayın.**
   Geri yükleme güncel anahtarlarınızı birleştirir, dosya biçimlerini karşılaştırır ve bir dosyanın hangi ana dizine ait
   olduğunu denetler. Elle yapılan bir kopyalama bunların hiçbirini yapmaz.

   Her `update-<id>` klasörünü şu kurallara göre kontrol edin:

   - **Zaten sonuçlanmış.** `update-snapshot-fence.json` dosyasında `"schema":1` yazıyor, `attemptId` klasörün `<id>`
     değeri ve `state` değeri `complete`, `creating` veya `incomplete` — ya da klasörde ne `update-snapshot-fence.json`
     ne de `update-snapshot-manifest.json` var. Sonuçlanmış klasörleri olduğu gibi bırakın.
   - **Sonuçlanmamış ve hiçbir dosyayı değiştirmeden durmuş.** `update-snapshot-fence.json` dosyasında `"schema":1`
     yazıyor, `attemptId` klasörün `<id>` değeri ve `state` değeri `failed` veya `in-progress`, **ve** klasörde ne
     `update-snapshot-receipt.json` ne de `live/` klasörü var. Geri yükleme reddedilmiş veya bir şey değiştirmeden
     durmuştur; dosyalarınız hâlâ yeni sürümün dosyalarıdır. Onları olduğu gibi bırakın.
   - **Diğer her durumda** — `backups` açılamıyor veya okunamıyorsa (ya da kırık bir bağlantıysa), bir `update-<id>`
     klasörünü açamıyor veya `update-snapshot-fence.json` dosyasını okuyamıyorsanız, sonuçlanmamış bir klasör
     `update-snapshot-receipt.json` ya da `live/` klasörü içeriyorsa veya `update-snapshot-fence.json` eksik, okunamıyor
     ya da geçersizse — burada durun. Her şeyi durdurulmuş tutun, tüm klasörleri olduğu gibi bırakın ve
     [yardım isteyin](https://github.com/lidge-jun/opencodex/issues/new/choose). `backups` içinde hangi `update-<id>`
     klasörlerinin bulunduğunu, sonuçlanmamış her klasörde hangi dosyaların yer aldığını ve (okunabiliyorsa)
     `update-snapshot-fence.json` içindeki `error` değerini yazın. Dosyaların hiçbirini eklemeyin.

   Yalnızca `backups` içindeki her `update-<id>` klasörü ilk iki durumdan birine uyuyorsa (zaten sonuçlanmış ya da
   `update-snapshot-receipt.json` ve `live/` olmadan sonuçlanmamışsa) **4. adıma geçin**. Tüm klasörler zaten
   sonuçlanmışsa ve sonuçlanmamış klasör kalmadıysa OpenCodex'i normal şekilde yeniden kurmaya veya başlatmaya
   dönebilirsiniz.
4. Yeni sürümü npm ile yeniden kurun, çünkü kurulu paket eksik olabilir. Numarasını bulmak için OpenCodex
   ana dizininizdeki `update/journal.json` dosyasını açın. İçindeki `snapshot` değeri sonuçlanmamış `update-<id>` anlık
   görüntü klasörünüzü gösteriyorsa numara `to` altındaki `version` değeridir. Eski güncelleyiciler bu dosyayı yazmazdı.
   Bu durumda `.ocx-backup-<timestamp>` klasörlerine bakın ([yerleri](#kalan-klasörler)). Yalnızca `.ocx-swap.json`
   dosyasındaki `snapshot` değeri sizin sonuçlanmamış `update-<id>` anlık görüntü klasörünüzü gösteren klasörü kullanın,
   çünkü başka bir OpenCodex ana dizininin de böyle bir klasörü olabilir. Numara bu dosyadaki `installed` değeridir.
   Sonuçlanmamış anlık görüntünüzü gösteren bir şey yoksa — veya birden çok sonuçlanmamış klasör hangi sürümün
   kurulacağını belirsiz bırakıyorsa — tahmin etmek yerine yardım isteyin:

   ```bash
   npm install -g --allow-scripts=bun @bitkyc08/opencodex@<version>
   ```

5. Ancak şimdi, 3. adımda incelediğiniz tüm sonuçlanmamış `update-<id>` klasörlerini `backups` dışına taşıyın. OpenCodex
   böylece dosyaların düzeltildiğini anlar (`backups` içinde sonuçlanmamış bir `update-<id>` klasörü kalırsa OpenCodex
   başlamayı reddetmeyi sürdürür). Birini kurulumdan önce taşırsanız bir `ocx` komutu eksik yeni sürümün yerine önceki
   sürümü koyabilir. O sürüm dosyalarınızı okuyamayabilir.
6. OpenCodex'i servisiyle, masaüstü uygulamasıyla veya `ocx start` ile başlatın. Diğer ana dizinlerinizin proxy'lerini
   de yeniden başlatın. Windows'ta zamanlanmış görevi devre dışı bıraktıysanız önce onu etkinleştirin:

   ```bat
   schtasks /change /tn opencodex-proxy /enable
   ```

Yeni sürüm başlamazsa daha sonraki bir sürümü kurun veya yardım isteyin. Önceki sürümü bu dosyaların üzerine kurmayın,
çünkü geri yükleme o sürümün bunları okuyabildiğini doğrulamamıştır.

OpenCodex, son başarılı güncellemenin ve başarısız olan her güncellemenin anlık görüntüsünü saklar. OpenCodex yeniden
düzgün çalıştığında başarısız güncellemenin anlık görüntüsünü silebilirsiniz.

## Kalan klasörler

Bunlar npm'in genel klasöründe paketin yanında bulunur; Windows'ta genellikle
`%APPDATA%\npm\node_modules\@bitkyc08\` konumundadır.

| Klasör | Oluşturan | Yapılacak işlem |
| --- | --- | --- |
| `.opencodex-<random>` | Doğrudan `npm install -g` sırasında paketi değiştiren npm | İçinden OpenCodex işlemi çalışmadığında silin. |
| `.ocx-staging-<timestamp>` | OpenCodex güncelleyicisinin hazırlık kurulumu | İşaretli ve yarım saatten eski klasör bildirilir ama silinmez. `ocx start` çalışıyorsa ve klasörün içinden OpenCodex işlemi çalışmıyorsa elle silin. `.ocx-update-owner.json` işareti yoksa kökeni doğrulanmamıştır: yarım kalan güncelleme de aynı öneki kullanan başka bir şey de oluşturmuş olabilir. Silmeden önce OpenCodex'e ait olduğunu doğrulayın. |
| `.ocx-backup-<timestamp>` | Güncelleyicinin önceki sürüm kopyası | Bırakın; yeni sürüm sağlıklı başlayınca otomatik silinir, başlamazsa geri yüklenir. Ayarlarınız geri yüklenemediyse siz [dosyaları düzeltene](#if-an-update-could-not-put-your-settings-back) kadar kalır. |
| `.ocx-lkg-<version>` | Güncelleyicinin son çalışan sürüm kopyası | Bırakın. Bir sonraki başarılı güncelleme bunun yerine yenisini koyar |
| `.ocx-failed-<id>` | Başlamadığı için geri alınan yeni sürüm | Silebilirsiniz. Bir sonraki başarılı güncelleme bunu kaldırır |
| `.ocx-removing-<id>` | Silinmekte olan eski sürüm | Bırakın. Kalırsa bir sonraki başarılı güncelleme bunu kaldırır |

Her deneme yeni klasör kullandığı için bu tablodaki adlar sonraki güncellemeyi doğrudan
engellemez. OpenCodex ana dizinindeki `backups/update-<id>` klasöründe tamamlanmamış bir geri yükleme ise engeller;
bkz. [Güncelleme ayarlarınızı geri yükleyemediyse](#if-an-update-could-not-put-your-settings-back). Ancak artıklar disk tüketir ve birikirse sonraki hazırlık `ENOSPC`
ile başarısız olabilir. Güncelleyici sonraki güncellemelerde de bunları yerinde
bırakır; sahiplik işaretini kontrol edip yarım saatten eski işaretli klasörleri
bildirir. Yalnızca `ocx start` komutunun çalıştığını ve içinden OpenCodex işlemi
çalışmadığını doğruladıktan sonra silin.

Bir klasör silinemiyorsa içinden çalışan işlem kalmış olabilir. Windows oturumunu
kapatmak veya yeniden başlatmak kilidi serbest bırakır.

## Her güncelleme ve senkronizasyon update-in-flight diyorsa

Beklemeye, servisi yeniden başlatmaya veya bilgisayarı yeniden başlatmaya rağmen her `ocx update` ve
`ocx sync` `update-in-flight` ile başarısız oluyorsa, yarıda kalan bir güncelleme işaret dosyasını
geride bırakmış olabilir ([#8524](https://github.com/lidge-jun/opencodex/issues/8524)). Bu dosya
OpenCodex ana dizinindeki `update-orchestrated.json` dosyasıdır (Windows'ta
`%USERPROFILE%\.opencodex`, diğer sistemlerde `~/.opencodex`).

Güncel sürümler Windows yükleyicisinin denetleyici sürecini bu dosyaya kaydeder. Dosya, 15 dakikalık
koruma süresi dolduğunda ve o denetleyici ile başlatıcı kapandığında kendiliğinden temizlenir.
2.100.x ve öncesi sürümler denetleyiciyi kaydetmiyordu. Bu sürümlerin yarıda kalan bir güncellemeden
(kapatılan konsol, Ctrl+C, Görev Yöneticisi, uyku veya elektrik kesintisi) sonra bıraktığı dosya
denetlenemez ve hiçbir zaman kendiliğinden temizlenmez. Neden buysa, terminaldeki `ocx update` ve
`ocx sync` `update-in-flight` satırından sonra dosyanın yolunu ve yeniden adlandırma komutunu yazar.
Pano, Desktop ve Remote Link yalnızca `update-in-flight` bildirir; yönergeyi görmek için
`ocx update` komutunu bir terminalde çalıştırın.

Windows'ta OpenCodex 2.100.17 ve öncesi, `ocx` komutunu çalıştıran Node.js nedeniyle de reddedebilir. libuv 1.49 veya 1.50 içeren Node derlemeleri (`node -p process.versions.uv` ile kontrol edin) işaret dosyası için açık dosyadan farklı bir dosya kimliği bildirir; bu yüzden tamamlanmış bir güncellemenin işaret dosyası bile süren bir güncelleme gibi görünür ve yeniden adlandırma yönergesi yazdırılmaz. Sonraki sürümler bu dosyayı kabul eder. Etkilenen bir sürümde, yeniden denemeden önce Node.js'i libuv 1.51 veya sonrasını içeren bir derlemeye güncelleyin. Desktop ve Remote Link güncellemeleri bu Node.js güncellemesini gerektirir, çünkü aynı uyumsuzluk işaret dosyası denetiminden sonra onları da durdurur. Node.js'i henüz güncelleyemiyorsanız, dosyayı aşağıda anlatıldığı gibi yeniden adlandırmak terminalde `ocx update` komutunun veya pano güncellemesinin çalışmasını sağlar.


Dosyayı yeniden adlandırmadan önce hiçbir güncellemenin çalışmadığından emin olun:

1. Başka bir pencerede `ocx update` veya pano güncellemesi sürmüyor.
2. Hiçbir `npm`, `pnpm` veya `bun` genel kurulumu çalışmıyor. Windows'ta Görev Yöneticisi'nde npm çalıştıran
   `node.exe` ve komut satırında `npm-install-job.ps1` geçen bir `powershell.exe` olup olmadığına bakın.
3. Ardından dosyayı yeniden adlandırın (bir kopya kalır) ve `ocx update` komutunu yeniden çalıştırın:

   ```bat
   ren "%USERPROFILE%\.opencodex\update-orchestrated.json" update-orchestrated.json.stale
   ```

   ```bash
   mv -n ~/.opencodex/update-orchestrated.json ~/.opencodex/update-orchestrated.json.stale
   ```

`OPENCODEX_HOME` başka bir yeri gösteriyorsa hata mesajının yazdığı yolu kullanın. Bu yol bir kabuğun
genişletebileceği veya yorumlayabileceği karakterler ya da Windows'ta düz ASCII dışında karakterler içeriyorsa hata
mesajı komut vermeden yalnızca dosyayı adlandırır; dosyayı elle
yeniden adlandırın. Koruma süresi
dolmamış ya da kaydedilen süreci hâlâ çalışan bir dosya bu yönergeyi yazdırmaz; bu durumda bekleyin
veya çalışan güncellemenin bitmesine izin verin.

## Güncelleme UNSUPERVISED proxy bildiriyorsa

Güncellemeden sonra arka plan servisi yenilenemediğinde güncelleyici önce mevcut
servisi launchd (macOS) veya systemd kullanıcı yöneticisi (Linux) üzerinden yeniden
başlatmayı ister. Servisin yönettiği proxy dönmezse hizmet kesilmesin diye proxy'yi
doğrudan başlatır, `UNSUPERVISED` uyarısı verir ve sıfır dışında kodla çıkar.
Proxy çalışır; ancak çökerse yeniden başlatılmaz ve sonraki servis başlangıcıyla
aynı bağlantı noktası için yarışabilir. `ocx service repair` ile yönetimi servise
devredin, ardından `ocx status` kontrolü yapın.

Panodan başlayan güncelleme de aynı sırayı izler. Yalnızca doğrudan başlatma
başarılıysa yeni sürüm yanıtlıyor olsa bile pano aynı uyarıyla başarısızlık
gösterir. Aynı onarım komutu bunu giderir.

Windows'ta npm güncelleyicisi ikinci bir proxy başlatılmadığını bildirirse
`ocx service status --json` komutuyla durumu kontrol edin. İleti, ilk bağlantı noktasında
OpenCodex'in mi yoksa başka bir HTTP hizmetinin mi yanıt verdiğini veya bağlantı noktasının
kontrol edilemediğini belirtir. Hizmetin proxy'yi denetleyip denetlemediği henüz doğrulanmamıştır.

## Elle kurulumdan sonra proxy 503 döndürüyorsa

Çalışan proxy'nin üzerine kurulum yapmak, yeniden başlayana kadar
`package_tree_changed` koduyla `503` döndürmesine yol açar. 2.64.0 sonrasındaki
sürümler, paket ağacı ve Bun çalışma zamanı tamamlanınca birkaç saniye içinde
kendini yeniden başlatabilir. Eksik veya başarısız Bun postinstall adımı bu
kurtarmayı engeller. `ocx restart` veya `ocx service restart` bu durumdaki proxy'yi
bulabilir; yine de eksiksiz çalışma zamanı ve paket ağacı gerekir. 2.64.0 ve
öncesinde proxy bu durumda kalır; eski işlem bağlantı noktasını tutarken
`ocx restart` çalışan proxy yok diyebilir. `ocx service restart` kullanın veya
`/healthz` yanıtındaki `pid` işlemine son verip `ocx start` çalıştırın.

Yükleyici çıktıysa veya başarısız olduysa hatasını inceleyin ve `ocx status`
çalıştırın. Kurtarmanın bitmesini bekleyin; çalışan proxy'yi yöneticisi üzerinden
durdurun ve durduğunu doğrulayın. Aynı paket yöneticisiyle yeniden kurup Bun
postinstall adımının tamamlanmasını sağlayın. Sonra yöneten servis/uygulama
üzerinden; bağımsızsa `ocx start` ile başlatın.

## Güncelleme npm önbellek kontrolünde duruyorsa

`mkdir` işleminde `ENOTDIR`, npm'in bir bileşeni dosya olan veya hedefi kayıp bir
bağlantı olan yolda klasör oluşturmaya çalıştığını gösterir.
[#6288](https://github.com/lidge-jun/opencodex/issues/6288) örneğinde,
`%LOCALAPPDATA%\npm-cache` başka sürücüye işaret eden bir junction idi; hedef
klasör silinmiş veya sürücü kaldırılmıştı.

Güncelleyici proxy'yi durdurmadan önce önbellek klasörünü kontrol eder. npm hazırlık
kurulumu da `npm config get cache` tarafından bildirilen aynı klasörü kullanır.
Klasör kullanılamıyorsa güncelleme `cache_root_dangling_link` veya
`cache_root_not_directory` ile durur ve proxy çalışmaya devam eder:

- `cache_root_dangling_link`: Önbellek bağlantısının/junction'ının hedefi kayıp.
  Hedefi yeniden oluşturun veya npm normal klasör oluşturabilsin diye bağlantıyı kaldırın.
- `cache_root_not_directory`: Önbellek ya da üst klasörlerinden biri dosya veya
  kullanılamayan sürücüde. Dosyayı başka yere alın ya da
  `npm config set cache <folder>` ile başka önbellek seçin.

Sonra `ocx update` komutunu yeniden çalıştırın. Kontrol geçmesine rağmen `ENOTDIR`
sürerse tam `ocx update` terminal çıktısı, `npm config get prefix` ve
`npm config get cache` çıktılarıyla sorun kaydı açın.

## Masaüstü güncellemesi “Installing update…” aşamasında takılıyorsa

OpenCodex masaüstü uygulamasında **Install update**, uygulamayı değiştirmeden ve
yeniden başlatmadan önce yükleyiciyi GitHub Releases'ten indirir ve imzasını doğrular.
Pencere, imza doğrulama hatasını, proxy'nin belirlenemediğini veya durdurulamadığını,
durdurma işleminin zaten sürdüğünü ya da yükleyicinin başarısız olduğunu bildirir.
Zaman aşımı durumunda yeniden denemeden önce güncelleme durumunu kontrol edin.

Paket indirilemezse ve sürüm biliniyorsa pencere o sürümün bağlantısını gösterir. Bağlantıyı kullanın
ya da [yayınlar sayfasında](https://github.com/lidge-jun/opencodex/releases) aynı
sürümü bulup işletim sisteminize ve mimarinize uygun yükleyiciyi indirin.
Önizleme sürümlerinin ayrı sayfaları vardır; uygulamanın önerdiği sürümü seçin.

Yükleyiciyi çalıştırmadan önce proxy'yi onu yöneten uygulama veya servis üzerinden
durdurun ve durduğunu doğrulayın:

1. Uygulamanın yönettiği proxy için OpenCodex masaüstü uygulamasından tepsi menüsüyle çıkın.
2. Servisin yönettiği proxy'yi servis denetimleriyle durdurun (OpenCodex servisi için
   `ocx stop`). Bağımsız terminal proxy'sini o terminalden durdurun.
3. Windows'ta kalan çalışma zamanlarını belirlemeye yardımcı olması için:

   ```powershell
   Get-Process -Name ocx, opencodex-desktop, bun, bunx -ErrorAction SilentlyContinue
   ```

   Bu liste işlemi hangi uygulamanın yönettiğini kanıtlamaz. OpenCodex çalışma
   zamanını belirleyip yöneten uygulama/servisle durdurun; `bun` başka uygulamaya
   ait olabilir. Kurulumdan önce uygulamanın ve proxy'nin çıkmasını bekleyin.

İndirdiğiniz yükleyiciyi çalıştırın, ardından masaüstü uygulamasını açın veya
yöneten servisi yeniden başlatın.
