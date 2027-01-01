---
title: Remote Hub Dağıtımı
description: Loopback yönetimi, Tailscale Serve ve başsız OAuth ile opencodex hub çalıştırma.
---

SSH makine bağlantıları için [Uzak Bağlantı](/tr/guides/remote-link/) kılavuzuna bakın.

Remote Hub sağlayıcı kimlik bilgilerini, kataloğu ve kullanım kayıtlarını tek ana bilgisayarda tutar. Kimliği doğrulanmış istemciler veri düzlemine doğrudan bağlanır. Yönetim düzlemi ayrıdır: isteğe bağlı dinleyici yalnızca `127.0.0.1` üzerinde çalışır ve pano ile `/api/*` yollarını sunar; `/v1/*`, `/healthz`, `/readyz` veya WebSocket sunmaz. `10101` portunu yayımlamayın ve Tailscale Funnel kullanmayın.

## Roller ve güven sınırı

`standalone` her şeyi tek makinede tutar; `hub` sağlayıcı sırları ve kullanımı yönetir; `client` yalnızca bağlantı durumunu ve istemciye özel veri anahtarını saklar.

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: enter the one-time code without echoing it or putting it in shell history.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect https://hub-name.tailnet-name.ts.net:8443 \
  --management-url https://hub-name.tailnet-name.ts.net \
  --pairing-code-stdin
unset pairing_code
ocx connect status
ocx sync
```

İnsanın okuyacağı hazırlık tanılarında katalog değerlerindeki denetim karakterleri görünür onaltılık kaçış dizileri olarak yazılır; bu hem ilk bağlanışta hem de `ocx sync` yenilenen hub kataloğunu reddettiğinde geçerlidir. JSON durumu özgün tanı değerini olduğu gibi korur.

İstemci anahtarı yalnızca sahibinin okuyabildiği `service-api-token` dosyasına yazılır, `config.json` içine yazılmaz. Bağlı kullanım hub deposundan aynı `apiKeyId` ile filtrelenir; bağlantı kesilince yerel depo kullanılır. İki depo birbirini yansıtmaz.
`ocx service uninstall` yerel servisi kaldırır ancak istemci bağlıysa, bağlantı meta verisi geçersiz veya uyuşmuyorsa ya da bekleyen bir bağlantı işaretleyicisi geçerli anahtarla eşleşiyorsa mevcut anahtarı korur. Eski bir anahtara ait geçerli bir işaretleyici, ilgisiz bir servis anahtarını korumaz. Bir işaretleyici güvenli değilse, bozuksa veya okunamıyorsa anahtar temizliği doğrulanamaz; komut anahtarın korunduğunu iddia etmek yerine uyarır. Bağlı bir istemcinin yerel anahtarını ve durumunu kaldırmak için `ocx disconnect` kullanın.

Admin token sıradan yönetim yapabilir ancak hiçbir zaman onay oturumu oluşturamaz. Onay işlemleri sunucu tarafından verilen `gui-session`, eşleşen Origin ve CSRF ister. `Tailscale-User-Login` yalnızca ayrı yönetim girişinde güvenilirdir; tam kimlikleri `remoteGui.allowedTailscaleUsers` içinde belirtin.

## Servis ve Tailscale Serve

```bash
ocx config set runtimeRole hub
ocx config set hostname 100.64.0.10
ocx config set corsAllowOrigins '["http://localhost:10100"]'

# Yeni bir standalone yapılandırmada `hub` veya `remoteGui` nesnesi yoktur ve
# `ocx config set` eksik bir üst nesneyi oluşturmaz: iç içe bir yol
# `config parent path not found: hub` hatasıyla başarısız olur. `runtimeRole`
# ayarlamak da onu oluşturmaz. Önce her nesneyi oluşturun, sonra alanlarını ayarlayın.
ocx config set hub '{}'
ocx config set remoteGui '{}'
ocx config set hub.managementPublicOrigin '"https://hub-name.tailnet-name.ts.net"'
ocx config set hub.managementIngress '{"enabled":true,"port":10101}'
ocx config set remoteGui.allowedTailscaleUsers '["operator@example.com"]'
export OPENCODEX_API_AUTH_TOKEN="$(openssl rand -hex 32)"
ocx service install
```

Yapılandırma gerçekten boşsa her nesneyi tek çağrıda da yazabilirsiniz:

```bash
ocx config set hub '{"managementPublicOrigin":"https://hub-name.tailnet-name.ts.net","managementIngress":{"enabled":true,"port":10101}}'
ocx config set remoteGui '{"allowedTailscaleUsers":["operator@example.com"]}'
```

Bu biçimi yalnızca nesne henüz yokken kullanın. Nesnenin tamamını atamak birleştirmez, **değiştirir**: zaten `hub.managementIngress` içeren bir yapılandırmada yukarıdaki satırı çalıştırmak o girişi sessizce düşürür. Mevcut bir yapılandırmayı uyarlarken üst nesne zaten yerindedir; tek tek alan ayarlayın, iç içe biçim çalışır ve başka hiçbir şeye dokunmaz.

Bir satırın kabul edilip edilmeyeceğini iki ayrıntı belirler. Değer önce JSON olarak ayrıştırılır, olmazsa ham dizgeye düşer; bir URL'nin `'"https://…"'` biçiminde yazılmasının nedeni budur ve nesneler, diziler, mantıksal değerler ve sayılar geçerli JSON olmak zorundadır. Ayrıca `hub` ve `remoteGui` katıdır: yanlış yazılmış bir anahtar da kurala uymayan bir değer de yazma anında `schema_invalid` hatasıyla reddedilir; hiçbiri hiçbir zaman etkili olmayan bir ayara dönüşmez. `managementPublicOrigin` yol, sorgu veya parça içermeyen çıplak bir origin olmalıdır.

systemd/launchd korumalı `service-api-token` dosyasını okur; plist veya unit içine gerçek sır yazılmaz.

```bash
curl --fail --silent http://100.64.0.10:10100/healthz
curl --fail --silent http://100.64.0.10:10100/readyz
tailscale serve --bg --https=443 http://127.0.0.1:10101
tailscale serve status
```

`/healthz` yalnızca işlemin yaşadığını gösterir. `/readyz`, kimlik doğrulamalı `GET /v1/catalog` ve gerçek bir model yanıtını da doğrulayın. Kendi TLS proxy'niz için `tailscale cert hub-name.tailnet-name.ts.net` kullanın ve yalnızca `127.0.0.1:10101` hedefine yönlendirin. `Tailscale-User-*` başlıkları uydurmayın; güvenilir kimlik yoksa tek kullanımlık eşleştirme kullanın.

<a id="giving-the-data-listener-tls"></a>

### Veri dinleyicisine TLS vermek

Yukarıdaki Serve eşlemesi yalnızca **yönetim** girişini yayımlar. Bu giriş `/v1/*`, `/healthz` veya `/readyz` sunmaz; dolayısıyla tek başına uzak bir istemciye kullanılabilir bir veri düzlemi vermez. opencodex kendi TLS'ini de sonlandırmaz: dinleyici düz HTTP'dir ve HTTPS her zaman operatörün kendi ön ucudur.

Serve, ikinci bir HTTPS portunda veri düzlemi için de bu ön uç olabilir. macOS'ta bir adım daha gerekir: Tailscale Serve yalnızca `127.0.0.1` adresine proxy yapar, yani düğümün kendi tailnet adresine bağladığınız dinleyiciyi hedefleyemez; macOS istemcisinin App Store sürümü ise uzak bir hedefi doğrudan reddeder. Hub üzerinde bir loopback yönlendirici çalıştırın ve Serve'ü ona yöneltin:

```bash
# Herhangi bir loopback TCP yönlendirici iş görür; socat bunlardan biridir. Hub'ın halihazırda
# kullanmadığı bir port seçin: loopback companion açıkken 127.0.0.1:10100 opencodex'in kendisine aittir.
socat TCP-LISTEN:10110,bind=127.0.0.1,fork,reuseaddr TCP:100.64.0.10:10100 &

tailscale serve --bg --https=8443 http://127.0.0.1:10110
tailscale serve status   # iki eşleme de beklenir: 443 -> 10101 ve 8443 -> 10110
```

Serve sınırlı bir HTTPS portu kümesini kabul eder; portun izinli olduğunu varsaymak yerine `tailscale serve status` ile eşlemenin gerçekten oluştuğunu doğrulayın. Yönlendiriciye hub ile aynı ömrü verin: arka plandaki bir kabuk işi yeniden başlatmada ölürken servis geri gelir ve ortada çalışan ama TLS üzerinden erişilemeyen bir hub kalır. `ocx service install` ile birlikte launchd veya systemd üzerinden çalıştırın.

Ardından iki origin'i ayrı ayrı belirterek bağlanın. Konumsal URL **veri** origin'idir; `/readyz` ve `/v1/catalog` oradan alınır. `--management-url` ise eşleştirme ve anahtar verme için kullanılan pano origin'idir. Aynı portu paylaşmaları gerekmez:

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: enter the management admin token without echoing it.
read -r -s -p 'Admin token: ' admin_token; printf '\n'
printf '%s\n' "$admin_token" | ocx connect https://hub-name.tailnet-name.ts.net:8443 \
  --management-url https://hub-name.tailnet-name.ts.net \
  --admin-token-stdin
unset admin_token
```

`--management-url` atlandığında, `hub.managementPublicOrigin` değerini bildiren `/readyz` yanıtından alınır. İki origin farklıysa açıkça yazmak daha nettir.

**Veri dinleyicisini `127.0.0.1` adresine bağlayarak kestirmeden gitmeyin.** Loopback bağlaması, opencodex'in dağıtımı tümüyle yerel saymasının yoludur: veri kimlik bilgisi istemeyi bırakır ve bunun yerine isteğin `Host` başlığının da loopback olmasını şart koşar. Bir TLS ön ucu `Host: hub-name.tailnet-name.ts.net` başlığını olduğu gibi iletir, bu yüzden `/v1/catalog` `403 origin_rejected` yanıtı verirken bu denetimi yapmayan `/readyz` hâlâ `200` döndürür. Dağıtım sağlıklı görünür ama model sunamaz. İstek yolundaki hiçbir kod `X-Forwarded-Host` okumaz, dolayısıyla ön uç bunu onaramaz. Dinleyiciyi tailnet adresinde tutun: kimlik bilgisi kabulü açık kalır ve `Host` denetimi uygulanmaz.

`0.0.0.0` bağlaması da çalışır ve dinleyici loopback üzerinden de erişilebilir olduğundan yönlendirici ihtiyacını ortadan kaldırır. Veri portunu tüm arayüzlerde yayımladığı için yalnızca başka ağını önemsemediğiniz makinelerde tercih edin.

Serve ayağa kalktıktan sonra kabul denetimlerini HTTPS veri origin'ine karşı yineleyin: `/readyz`, kimlik doğrulamalı `GET /v1/catalog` ve bir gerçek yönlendirilmiş yanıt.

## OAuth, döndürme ve bağlantı kesme

```bash
# Bash only: if using zsh, run bash first in this terminal.
# Bash: choose one authority source.
read -r -s -p 'Pairing code: ' pairing_code; printf '\n'
printf '%s\n' "$pairing_code" | ocx connect rotate --pairing-code-stdin
unset pairing_code

# Alternatively, only over HTTPS, use the management admin token:
read -r -s -p 'Admin token: ' admin_token; printf '\n'
printf '%s\n' "$admin_token" | ocx connect rotate --admin-token-stdin
unset admin_token
```

OAuth'u `POST /api/oauth/login` ile başlatın. Callback hub'a ulaşamıyorsa son URL'yi veya kodu `{provider,input}` olarak `POST /api/oauth/login/code` yoluna gönderin. OAuth kodunu argv veya loglara koymayın.

Döndürme sırasında eski ve yeni anahtar aynı `apiKeyId` altında en fazla on dakika geçerlidir. Eski anahtar `service-api-token.prev` dosyasına alınır, yeni anahtar atomik olarak kurulur ve `/v1/catalog` ile doğrulanıp onaylanır. Sonuç belirsizse geçici yetkiyle komutu yeniden çalıştırın; iki adayı da doğrulamadan silmeyin.

`ocx disconnect` hub çevrimdışıyken yerel durumu geri yükler ama hub anahtarını iptal etmez. Bağlantıdan sonra tek iptal yolu hub üzerindeki **Rota → API Anahtarları** sayfasıdır. `ocx connect revoke --admin-token-stdin` yalnızca bağlantı sürerken kullanılabilir.

## Docker ve sorun giderme

Geri alırken iki volume'u ve bağlama yollarını koruyun. Mevcut volume sahipliği ve izinleri otomatik düzeltilmez. Compose dışındaki adlandırılmış bağlamalar ve özel durum yolları için [ana kılavuza](/guides/remote-hub/#docker-compose) bakın.

Durum iki ayrı kalıcı volume'da tutulur: `ocx-state`,
`OPENCODEX_HOME=/home/bun/.opencodex` yoluna; `codex-state` ise
`CODEX_HOME=/home/bun/.codex` yoluna bağlanır. İki ürünün `auth.json` biçimleri
uyumsuzdur; bu dizinleri birleştirmeyin. Kök dosya sistemi salt okunur olsa da
bu iki volume yazılabilir durumda kalır.

Katalog otomatik oluşturulmaz. Kimlik doğrulamalı `/v1/catalog` kontrolünden önce
`/home/bun/.codex/opencodex-catalog.json` konumunda geçerli bir katalog oluşturun
veya içe aktarın. Boş dizinde 404 `catalog_not_found` beklenen sonuçtur. Güncelleme
mevcut `ocx-state` volume'unu korur ve `codex-state` ekler; dosyaları otomatik taşımaz.
Önceden `.opencodex` içine konmuş kataloğu yedekleyin ve yalnızca katalog dosyasını,
sadece sahibine erişim veren izinlerle taşıyın. Bir ürünün `auth.json` dosyasını
diğerininkiyle değiştirmeyin. `CODEX_HOME` özelleştirilirse bu dizinin tam yolunu
yazılabilir bir volume'a bağlayın ve varsayılan kataloğu
`${CODEX_HOME}/opencodex-catalog.json` konumuna koyun. `model_catalog_json` başka
bir dosya seçiyorsa çözümlenen yol da kalıcı olmalıdır. Açık bir taşıma tamamlanana
kadar mevcut özel ortam ve volume eşlemesini koruyun.
`docker compose down` iki volume'u da korur; `docker compose down --volumes` hem
`ocx-state` hem `codex-state` ile birlikte kimlik bilgilerini, kullanım geçmişini,
veri anahtarını ve Codex durumunu/kataloğunu siler. Güncelleme veya yeniden başlatma
yerine kullanılmamalıdır.

Resmî Docker imajı yoktur; ancak depo, digest ile sabitlenmiş Bun imajını yerelde oluşturmak için bakımı yapılan bir `Dockerfile` ve `compose.yaml` sağlar. İlk başlatmadan önce veri anahtarını stdin üzerinden bir kez başlatın; anahtar yazdırılmaz ve `ocx-state` volume içinde yalnızca sahibinin okuyabileceği izinlerle saklanır.

Yerel checkout için host üzerinde Git ve Docker Compose gerekir; uzak Git bağlamında yalnızca Docker Compose yeterlidir. Bun kurulumu ve elle hazırlık adımı artık gerekli değildir. Yalnızca derlemede kullanılan aşama, seçilen Git anlık görüntüsünden kanonik manifesti üretir ve kaynaklar kopyalanmadan önce doğrular. `.git` verisi sadece salt okunur bağlama üzerinden kullanılır ve hiçbir imaj katmanına kopyalanmaz. Host üzerinde önceden üretilmiş manifest de doğrulamayı geçerse kullanılmaya devam eder. Host portu varsayılan olarak `127.0.0.1` adresine bağlanır. Uzak erişim için açıkça `OPENCODEX_BIND_ADDRESS=<LAN-veya-Tailscale-IP> docker compose up -d` kullanın; `0.0.0.0` tüm arayüzleri açar. Erişimi güvenlik duvarı ve kimlik doğrulamalı TLS/tailnet ön ucu ile koruyun.

Derleme, her SHA-256 değerini önce bağlamdaki, ardından kopyalanan dosyalardaki baytlarla karşılaştırarak eski manifestleri reddeder. Eksik veya uyuşmayan dosyalar, fazladan kaynak dosyaları ve sembolik bağlantılar reddedilir. `package.json`, `bun.lock` ve `scripts/` içinden yalnızca dahil edilen `scripts/model-metadata.source.json` zorunludur.

```bash
git clone https://github.com/lidge-jun/opencodex.git
cd opencodex
docker compose build
openssl rand -hex 32 | docker compose run --rm -T hub bun run docker/bootstrap-token.ts
docker compose up -d
```

Uzak bir Git bağlamından doğrudan derlemek için Git verisini BuildKit'in yerleşik argümanıyla koruyun:

```yaml
services:
  hub:
    pull_policy: build
    build:
      context: https://github.com/lidge-jun/opencodex.git#dev
      dockerfile: Dockerfile
      target: runtime
      args:
        BUILDKIT_CONTEXT_KEEP_GIT_DIR: "1"
```

Konteyner root olmayan `bun` kullanıcısıyla, salt okunur kök dosya sistemiyle çalışır ve yalnızca `10100` portunu yayımlar. `10101` portunu yayımlamayın ve sırları `ARG`, `ENV`, `COPY`, Compose, imaj geçmişi veya argv içine koymayın. Healthcheck sonrasında readiness, kimlik doğrulamalı katalog ve gerçek yanıtı ayrıca doğrulayın. `docker compose down` volume'u korur; `docker compose down --volumes` yapılandırmayı, kimlik bilgilerini ve anahtarı da siler.

- Hub kapalıysa yerel geri dönüş yapılabilir; uzaktaki anahtarın iptali bekler.
- Geçici arızada doğrulanmış LKG korunur; auth, şema, boyut veya protokol hatasında yerel fallback yoktur.
- `.prev` kurtarmasında iki dosyayı koruyup geçici yetkiyle yeniden çalıştırın.
- `hub-too-new`/`hub-too-old` eski tarafı gösterir; yerel yazımdan önce reddedilir.
- Eşleştirme tek kullanımlıktır ve hatalar 429 ile sınırlanır; kayıp kodu yeniden üretin.
- Loopback dışı HTTP eşleştirmesi doğrudan reddedilir ve bunu devre dışı bırakan bir bayrak yoktur. Yönetim origin'ini HTTPS arkasına alın ya da loopback üzerinden eşleştirin; admin token HTTP ile gönderilmez.
- `/readyz` `200` dönerken `/v1/catalog` `403 origin_rejected` veriyorsa, veri dinleyicisi bir TLS ön ucunun arkasında loopback'e bağlıdır. Yukarıdaki "Veri dinleyicisine TLS vermek" bölümüne bakın.
- Tarayıcı logout/expiry veri anahtarını iptal etmez.
- `tailscale serve reset` tüm eşlemeleri kaldırır; önce durumu inceleyin.

<a id="upgrade-and-roll-back-the-container"></a>

### Konteyneri yükseltme ve geri alma

**Her yükseltmeden önce** hub'ı durdurun, mevcut imajı ikinci bir etiketle saklayın ve iki volume'u tek dosyaya kopyalayın:

```bash
test ! -e ocx-before-upgrade.tar && test ! -d ocx-before-upgrade.sha256 &&
docker compose stop hub &&
docker image tag opencodex:local opencodex:before-upgrade &&
docker image tag opencodex:local opencodex:upgraded &&
(umask 077 && part=$(mktemp -d ./ocx-backup.XXXXXX) && trap 'rm -rf "$part"' EXIT &&
  docker compose run --rm --no-deps -T hub \
    tar -C /home/bun -cf - .opencodex .codex > "$part/tar" &&
  tar -tf "$part/tar" > /dev/null &&
  sha256sum < "$part/tar" > "$part/sha256" &&
  mv -f "$part/sha256" ocx-before-upgrade.sha256 &&
  mv -f "$part/tar" ocx-before-upgrade.tar) && echo "backup complete"
```

Yalnızca `backup complete` yazdırıldıktan sonra devam edin. `ocx-before-upgrade.tar` zaten varsa komut hiçbir şey yapmaz. Bu yüzden önceki yükseltmenin iki dosyasını önce başka bir yere taşıyın. `.tar` dosyasında oturumlarınız, API anahtarlarınız ve veri düzlemi token'ı bulunur. Gizli tutun ve gerek kalmadığında silin. `.sha256` dosyası onun sağlama toplamını içerir ve bu değer, yedek herhangi bir şeyin yerine geçmeden önce denetlenir. Sisteminizde `sha256sum` yoksa iki komutta da onun yerine `shasum -a 256` kullanın.

Ardından kaynağı güncelleyin ve yeni imajı başlatın:

```bash
docker compose build &&
docker image tag opencodex:local opencodex:upgraded &&
docker compose up -d --wait hub
```

`--wait` yalnızca healthcheck geçerse, yani `/healthz` `ok` durumuyla yanıt verirse başarılı olur. Ayrıca `/readyz` ve kimlik doğrulamalı kataloğu da kontrol edin.

Yeni imaj ilk başlatmada, sunucu herhangi bir şey açmadan önce `ocx-state` içindeki `backups/` altına bir durum kopyası kaydeder. Kopyada `config.json`, durum manifesti ve makine bağlantı kayıtları vardır. `config.json` sağlayıcı API anahtarları içerebilir ve kopyası da aynı gizli izinlere sahiptir. `auth.json`, `codex-accounts.json` ve token dosyaları hiçbir zaman kopyalanmaz. Kopya yazılıp geri okunamazsa sunucu başlamaz ve durumunuz olduğu gibi kalır. Aynı imajı yeniden başlatmak yeni kopya oluşturmaz. Konteynerin varsayılan komutunu kendi komutunuzla değiştirirseniz bu adım atlanır.

:::caution[Yeniden başlatma geri alma değildir]
`restart: unless-stopped` aynı imajı aynı volume'larla yeniden başlatır. Konteyner kaç kez başarısız olursa olsun Docker önceki bir imaja ya da önceki bir duruma dönmez. Healthcheck yalnızca hatayı bildirir. Geri dönmek için aşağıdaki geri alma komutunu çalıştırın.
:::

**İmajı ve durumu tek komutla geri alın.** Komut, önceki imajın okuyamadığı şeyleri yeni imajla geri yükler ve ardından önceki imajı başlatır. Başarısız olan ilk adımda durur ve baştan yeniden çalıştırılabilir:

```bash
upgraded=$(docker image inspect --format '{{.Id}}' opencodex:upgraded) &&
previous=$(docker image inspect --format '{{.Id}}' opencodex:before-upgrade) &&
docker compose stop hub &&
docker image tag opencodex:upgraded opencodex:local &&
{ test "$upgraded" = "$previous" ||
  docker compose run --rm --no-deps -T hub bun docker/state.ts restore; } &&
docker image tag opencodex:before-upgrade opencodex:local &&
docker compose up -d --no-build --wait hub
```

Önceki imaj her şeyi okuyabiliyorsa ya da yeni imaj hiç derlenmemiş veya başlatılmamışsa hiçbir şey geri yüklenmez. Aksi halde yalnızca okuyamadığı ayarlar kopyadan alınır. Mevcut oturumlarınız, API anahtarlarınız ve kullanım geçmişiniz kalır ve değiştirilen her dosya `backups/update-…/live/` altında saklanır.

**Birden fazla yükseltme geriye gitmek için** o zamanki imaj gerekir. Her yedekleme komutu `opencodex:before-upgrade` etiketini geçerli imaja taşır. Bu yüzden her yükseltmeden önce imaja ayrıca kendi etiketini verin, örneğin `docker image tag opencodex:local opencodex:before-2027-01-15`. Kopyaları, bu komutu içeren yeni imajla listeleyin:

```bash
(current=$(docker image inspect --format '{{.Id}}' opencodex:local) &&
  trap 'docker image tag "$current" opencodex:local' EXIT &&
  docker image tag opencodex:upgraded opencodex:local &&
  docker compose run --rm --no-deps -T hub bun docker/state.ts list)
```

Geri alma komutunda `restore` sonrasına kopyanın adını ekleyin ve `opencodex:before-upgrade` yerine kendi etiketinizi kullanın. Eski bir kopya, imajı daha sonraki bir kopyanın durumunu da okuyabildiyse bir süre sonra silinir. Size gereken kopya artık listede yoksa o imaja yalnızca o yükseltmeden önce alınan volume yedeğiyle dönebilirsiniz. Bu, bölümün sonunda anlatılır.

| Volume'daki durum | Önceki imajla sonuç |
| --- | --- |
| Yeni imaj, önceki imajın okuduğu biçimlerde yazmış | Başlar ve bilmediği alanları korur. |
| Kopyada bulunan bir dosyanın biçimi daha yeni | Geri yüklemeden sonra başlatılmalıdır. Bu denetime sahip bir imaj, öncesinde başlamayı reddeder. Daha eski bir imaj denetlemez, bu yüzden her zaman yukarıdaki komutu kullanın. |
| Oturum deposu gibi başka bir dosyanın biçimi daha yeni | Geri yükleme reddeder ve hiçbir şeyi değiştirmez. Bu durumda ne yapılacağı aşağıda açıklanır. |

Bir imaj, yalnızca daha sonraki bir imajın okuyabildiği durumu da reddeder. Bu durumda sunucu başlamadan önce çıkar ve bütün dosyaları olduğu gibi bırakır.

**Geri yükleme reddederse** önce iletisini okuyun. Bir geri yükleme tamamlanmadıysa henüz hiçbir imajı başlatmayın. İletide adı geçen kopyanın geri yüklemesini tamamlayın ve ardından geri alma komutunu yeniden çalıştırın:

```bash
docker compose run --rm --no-deps -T hub bun docker/state.ts restore update-ID
```

İleti bir imajın mevcut durumu okuyamadığını söylüyorsa daha yeni biçimi kapsayan bir kopya yoktur. Önceki imaj bu durumla başlatılmamalıdır. Durumu okuyabilen yeni imajı kullanmaya devam edin:

```bash
docker image tag opencodex:upgraded opencodex:local &&
docker compose up -d --no-build --wait hub
```

Son çare olarak iki volume'u da yedekle değiştirebilirsiniz.

:::danger[Eski oturumlar ve eski kullanım kayıtları geri gelir]
Yedekten sonra yazılan her şey volume'lardan silinir. O zamandan beri yenilenmiş bir oturumu sağlayıcı reddedebilir ve yeniden oturum açmanız gerekir. O zamandan beri kullanılan bütçeler ve sıfırlama kredileri yeniden kullanılmamış sayılır ve ikinci kez harcanabilir.
:::

Önce mevcut volume'ları kaydedin ve yalnızca `current state saved` yazdırıldıktan sonra devam edin:

```bash
test ! -e ocx-rejected.tar &&
docker compose stop hub &&
(umask 077 && part=$(mktemp -d ./ocx-backup.XXXXXX) && trap 'rm -rf "$part"' EXIT &&
  docker compose run --rm --no-deps -T hub \
    tar -C /home/bun -cf - .opencodex .codex > "$part/tar" &&
  tar -tf "$part/tar" > /dev/null &&
  mv -f "$part/tar" ocx-rejected.tar) && echo "current state saved"
```

Ardından volume'ları değiştirin. İlk iki satır yedeği sağlama toplamıyla karşılaştırır. Bunlar başarısız olursa hiçbir şey değiştirilmez ve bu yedeği kullanmamalısınız. Sonraki bir adım başarısız olursa bu komutu yeniden çalıştırın:

```bash
test -s ocx-before-upgrade.sha256 &&
sha256sum < ocx-before-upgrade.tar | cmp - ocx-before-upgrade.sha256 &&
docker compose stop hub &&
docker image tag opencodex:before-upgrade opencodex:local &&
docker compose run --rm --no-deps -T hub sh -c \
  'find /home/bun/.opencodex /home/bun/.codex -mindepth 1 -delete && tar -C /home/bun -xpf -' \
  < ocx-before-upgrade.tar &&
docker compose up -d --no-build --wait hub
```

Bu komutların hepsi için geçerli üç ayrıntı:

- Uzak Git örneğindeki gibi `pull_policy: build` kullanıyorsanız önce `pull_policy: never` yapın. Yoksa Compose etiketli imajı başlatmaz, yeni sürümü tekrar derler.
- Etiketler yerel adlardır. `docker image inspect --format '{{.Id}}' opencodex:before-upgrade` tam imajı gösterir ve etiketin yerine bu kimliği kullanabilirsiniz.
- tar komutları varsayılan ana dizin yollarını kullanır. `CODEX_HOME` değerini değiştirdiyseniz o yolu da yedekleyip geri yükleyin.

Konteyner daha sonra `Proxy ownership is unverified` bildirirse [İngilizce kılavuzdaki adımları](/guides/remote-hub/#restarts-after-an-unclean-exit) izleyin.
