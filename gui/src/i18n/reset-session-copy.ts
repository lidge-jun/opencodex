/*
 * Why a dashboard sign-in cannot use resets, and how to pair a browser that can (#10205). One row
 * per key, columns in the order of `locales`; spread into the catalogs through `shellV2Copy(locale)`
 * so all 12 locales stay in sync and `check:i18n` validates every key.
 */
type Locale = "en" | "ko" | "de" | "fr" | "zh" | "zh-TW" | "ru" | "ja" | "tr" | "vi" | "pt" | "es";
const locales: readonly Locale[] = ["en", "ko", "de", "fr", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt", "es"];
type Row = readonly [string, string, string, string, string, string, string, string, string, string, string, string];

const rows = {
  "resetSession.reason": [
    "This dashboard sign-in cannot use resets. The admin token is not enough, even on a remembered device.",
    "이 대시보드 로그인으로는 리셋을 사용할 수 없어요. 관리자 토큰으로는 기억된 기기에서도 사용할 수 없어요.",
    "Mit dieser Dashboard-Anmeldung können keine Rücksetzungen verwendet werden. Das Admin-Token reicht nicht aus, auch nicht auf einem gemerkten Gerät.",
    "Cette connexion au tableau de bord ne permet pas d’utiliser les réinitialisations. Le jeton d’administration ne suffit pas, même sur un appareil mémorisé.",
    "当前的仪表板登录无法使用重置机会。仅有管理员令牌是不够的，即使是已记住的设备也不行。",
    "目前的儀表板登入無法使用重設機會。僅有管理員權杖並不足夠，即使是已記住的裝置也不行。",
    "С этим входом в дашборд нельзя использовать сбросы. Токена администратора недостаточно, даже на запомненном устройстве.",
    "このダッシュボードのログインではリセットを使用できません。管理者トークンでは、記憶済みのデバイスでも使用できません。",
    "Bu kontrol paneli oturumu sıfırlamaları kullanamaz. Yönetici token'ı, hatırlanan bir cihazda bile yeterli değildir.",
    "Phiên đăng nhập dashboard này không thể dùng các lần đặt lại. Token quản trị là không đủ, kể cả trên thiết bị đã ghi nhớ.",
    "Este login do painel não pode usar resets. O token de administrador não é suficiente, nem mesmo em um dispositivo lembrado.",
    "Este inicio de sesión del panel no puede usar restablecimientos. El token de administrador no basta, ni siquiera en un dispositivo recordado.",
  ],
  "resetSession.here": [
    "Pair this browser to use them. Run the command below in your own terminal on the computer that runs OpenCodex, then enter the one-time code.",
    "이 브라우저를 페어링하면 사용할 수 있어요. OpenCodex가 실행 중인 컴퓨터의 터미널에서 아래 명령을 직접 실행한 다음 일회용 코드를 입력하세요.",
    "Kopple diesen Browser, um sie zu verwenden. Führe den Befehl unten selbst in einem Terminal auf dem Computer aus, auf dem OpenCodex läuft, und gib dann den Einmalcode ein.",
    "Associez ce navigateur pour les utiliser. Exécutez vous-même la commande ci-dessous dans un terminal sur l’ordinateur qui exécute OpenCodex, puis saisissez le code à usage unique.",
    "将此浏览器配对后即可使用。请在运行 OpenCodex 的计算机上，亲自在终端中执行下面的命令，然后输入一次性代码。",
    "將此瀏覽器配對後即可使用。請在執行 OpenCodex 的電腦上，親自在終端機中執行下方的命令，然後輸入一次性代碼。",
    "Чтобы их использовать, свяжите этот браузер. Сами выполните команду ниже в терминале на компьютере, где работает OpenCodex, затем введите одноразовый код.",
    "使用するには、このブラウザーをペアリングしてください。OpenCodex を実行しているコンピューターのターミナルで下のコマンドを自分で実行し、ワンタイムコードを入力します。",
    "Kullanmak için bu tarayıcıyı eşleştirin. OpenCodex'in çalıştığı bilgisayardaki terminalde aşağıdaki komutu kendiniz çalıştırın, ardından tek kullanımlık kodu girin.",
    "Hãy ghép nối trình duyệt này để dùng. Tự chạy lệnh bên dưới trong terminal trên máy đang chạy OpenCodex, rồi nhập mã dùng một lần.",
    "Pareie este navegador para usá-los. Execute você mesmo o comando abaixo em um terminal no computador que executa o OpenCodex e depois digite o código de uso único.",
    "Empareja este navegador para usarlos. Ejecuta tú mismo el comando de abajo en una terminal del equipo que ejecuta OpenCodex y luego introduce el código de un solo uso.",
  ],
  "resetSession.tunnel": [
    "If OpenCodex runs on another computer, forward its port over SSH first:",
    "OpenCodex가 다른 컴퓨터에서 실행 중이면 먼저 SSH로 포트를 연결하세요:",
    "Wenn OpenCodex auf einem anderen Computer läuft, leite zuerst dessen Port über SSH weiter:",
    "Si OpenCodex s’exécute sur un autre ordinateur, redirigez d’abord son port via SSH :",
    "如果 OpenCodex 在另一台计算机上运行，请先通过 SSH 转发其端口：",
    "如果 OpenCodex 在另一台電腦上執行，請先透過 SSH 轉送其連接埠：",
    "Если OpenCodex работает на другом компьютере, сначала пробросьте его порт по SSH:",
    "OpenCodex が別のコンピューターで動いている場合は、先に SSH でポートを転送します:",
    "OpenCodex başka bir bilgisayarda çalışıyorsa önce portunu SSH üzerinden yönlendirin:",
    "Nếu OpenCodex chạy trên máy khác, trước tiên hãy chuyển tiếp cổng của nó qua SSH:",
    "Se o OpenCodex é executado em outro computador, primeiro encaminhe a porta dele por SSH:",
    "Si OpenCodex se ejecuta en otro equipo, primero reenvía su puerto por SSH:",
  ],
  "resetSession.openAt": [
    "Open the dashboard at this address:",
    "이 주소로 대시보드를 여세요:",
    "Öffne das Dashboard unter dieser Adresse:",
    "Ouvrez le tableau de bord à cette adresse :",
    "在此地址打开仪表板：",
    "在此位址開啟儀表板：",
    "Откройте дашборд по этому адресу:",
    "このアドレスでダッシュボードを開きます:",
    "Kontrol panelini şu adreste açın:",
    "Mở dashboard tại địa chỉ này:",
    "Abra o painel neste endereço:",
    "Abre el panel en esta dirección:",
  ],
  "resetSession.thenPair": [
    "Run this command in your own terminal on the computer that runs OpenCodex, then reopen this window at that address and enter the one-time code:",
    "OpenCodex가 실행 중인 컴퓨터의 터미널에서 이 명령을 직접 실행한 다음, 그 주소에서 이 창을 다시 열고 일회용 코드를 입력하세요:",
    "Führe diesen Befehl selbst in einem Terminal auf dem Computer aus, auf dem OpenCodex läuft, öffne dieses Fenster dann unter der Adresse erneut und gib den Einmalcode ein:",
    "Exécutez vous-même cette commande dans un terminal sur l’ordinateur qui exécute OpenCodex, puis rouvrez cette fenêtre à cette adresse et saisissez le code à usage unique :",
    "请在运行 OpenCodex 的计算机上亲自在终端中执行此命令，然后在该地址重新打开此窗口并输入一次性代码：",
    "請在執行 OpenCodex 的電腦上親自在終端機中執行此命令，然後在該位址重新開啟此視窗並輸入一次性代碼：",
    "Сами выполните эту команду в терминале на компьютере, где работает OpenCodex, затем снова откройте это окно по указанному адресу и введите одноразовый код:",
    "OpenCodex を実行しているコンピューターのターミナルでこのコマンドを自分で実行し、そのアドレスでこのウィンドウを開き直してワンタイムコードを入力します:",
    "OpenCodex'in çalıştığı bilgisayardaki terminalde bu komutu kendiniz çalıştırın, ardından bu pencereyi o adreste yeniden açıp tek kullanımlık kodu girin:",
    "Tự chạy lệnh này trong terminal trên máy đang chạy OpenCodex, rồi mở lại cửa sổ này tại địa chỉ đó và nhập mã dùng một lần:",
    "Execute você mesmo este comando em um terminal no computador que executa o OpenCodex, depois reabra esta janela nesse endereço e digite o código de uso único:",
    "Ejecuta tú mismo este comando en una terminal del equipo que ejecuta OpenCodex, luego vuelve a abrir esta ventana en esa dirección e introduce el código de un solo uso:",
  ],
  "resetSession.notLocal": [
    "This browser cannot be paired, because OpenCodex does not see its connection as local. A published container port or a reverse proxy causes this. Give the container host networking, or connect without the reverse proxy.",
    "OpenCodex가 이 연결을 로컬 연결로 확인할 수 없어서 이 브라우저를 페어링할 수 없어요. 컨테이너의 포트 공개나 리버스 프록시를 거치면 이렇게 돼요. 컨테이너에 호스트 네트워크를 사용하거나 리버스 프록시 없이 연결하세요.",
    "Dieser Browser kann nicht gekoppelt werden, weil OpenCodex die Verbindung nicht als lokal erkennt. Ursache ist ein veröffentlichter Container-Port oder ein Reverse-Proxy. Verwende für den Container das Host-Netzwerk oder verbinde dich ohne den Reverse-Proxy.",
    "Ce navigateur ne peut pas être associé, car OpenCodex ne considère pas sa connexion comme locale. Un port de conteneur publié ou un proxy inverse en est la cause. Utilisez le réseau de l’hôte pour le conteneur, ou connectez-vous sans le proxy inverse.",
    "无法配对此浏览器，因为 OpenCodex 不认为该连接来自本机。容器的端口发布或反向代理会导致这种情况。请让容器使用主机网络，或不经过反向代理直接连接。",
    "無法配對此瀏覽器，因為 OpenCodex 不認為該連線來自本機。容器的連接埠發布或反向代理會導致這種情況。請讓容器使用主機網路，或不經過反向代理直接連線。",
    "Этот браузер нельзя связать, потому что OpenCodex не считает соединение локальным. Причина — опубликованный порт контейнера или обратный прокси. Используйте для контейнера сеть хоста или подключайтесь без обратного прокси.",
    "OpenCodex がこの接続をローカルと認識しないため、このブラウザーはペアリングできません。コンテナーの公開ポートやリバースプロキシを経由するとこうなります。コンテナーでホストネットワークを使うか、リバースプロキシなしで接続してください。",
    "OpenCodex bağlantıyı yerel olarak görmediği için bu tarayıcı eşleştirilemez. Bunun nedeni yayımlanmış bir kapsayıcı portu veya ters proxy'dir. Kapsayıcıda ana makine ağını kullanın ya da ters proxy olmadan bağlanın.",
    "Không thể ghép nối trình duyệt này vì OpenCodex không coi kết nối là cục bộ. Nguyên nhân là cổng container được công khai hoặc proxy ngược. Hãy dùng mạng máy chủ cho container, hoặc kết nối không qua proxy ngược.",
    "Este navegador não pode ser pareado porque o OpenCodex não reconhece a conexão como local. A causa é uma porta de contêiner publicada ou um proxy reverso. Use a rede do host no contêiner ou conecte-se sem o proxy reverso.",
    "Este navegador no se puede emparejar porque OpenCodex no reconoce la conexión como local. La causa es un puerto de contenedor publicado o un proxy inverso. Usa la red del host en el contenedor o conéctate sin el proxy inverso.",
  ],
  "resetSession.unavailable": [
    "With its current settings, OpenCodex has no address where a browser can be paired to use resets.",
    "현재 설정에서는 리셋을 사용하도록 브라우저를 페어링할 수 있는 주소가 OpenCodex에 없어요.",
    "Mit den aktuellen Einstellungen hat OpenCodex keine Adresse, unter der ein Browser für Rücksetzungen gekoppelt werden kann.",
    "Avec ses réglages actuels, OpenCodex n’a aucune adresse où associer un navigateur pour utiliser les réinitialisations.",
    "在当前设置下，OpenCodex 没有可供浏览器配对以使用重置机会的地址。",
    "在目前的設定下，OpenCodex 沒有可供瀏覽器配對以使用重設機會的位址。",
    "С текущими настройками у OpenCodex нет адреса, по которому можно связать браузер для использования сбросов.",
    "現在の設定では、リセットを使うためにブラウザーをペアリングできるアドレスが OpenCodex にありません。",
    "Geçerli ayarlarla OpenCodex'in, sıfırlamaları kullanmak üzere bir tarayıcının eşleştirilebileceği bir adresi yok.",
    "Với cài đặt hiện tại, OpenCodex không có địa chỉ nào để ghép nối trình duyệt dùng các lần đặt lại.",
    "Com as configurações atuais, o OpenCodex não tem um endereço em que um navegador possa ser pareado para usar resets.",
    "Con la configuración actual, OpenCodex no tiene ninguna dirección donde emparejar un navegador para usar restablecimientos.",
  ],
  "resetSession.guide": [
    "See which setups can use resets",
    "리셋을 사용할 수 있는 설정 보기",
    "Ansehen, welche Setups Rücksetzungen verwenden können",
    "Voir quelles configurations permettent les réinitialisations",
    "查看哪些设置可以使用重置机会",
    "查看哪些設定可以使用重設機會",
    "Какие конфигурации поддерживают сбросы",
    "リセットを使える構成を見る",
    "Hangi kurulumların sıfırlama kullanabildiğini görün",
    "Xem thiết lập nào dùng được các lần đặt lại",
    "Ver quais configurações podem usar resets",
    "Ver qué configuraciones pueden usar restablecimientos",
  ],
} satisfies Record<string, Row>;

export type ResetSessionKey = keyof typeof rows;

export function resetSessionCopy(locale: Locale): Record<ResetSessionKey, string> {
  const column = locales.indexOf(locale);
  return Object.fromEntries(Object.entries(rows).map(([key, row]) => [key, row[column]!])) as Record<ResetSessionKey, string>;
}
