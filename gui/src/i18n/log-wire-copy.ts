type Locale = "en" | "ko" | "de" | "fr" | "zh" | "zh-TW" | "ru" | "ja" | "tr" | "vi" | "pt" | "es";
const locales: readonly Locale[] = ["en", "ko", "de", "fr", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt", "es"];
type Row = readonly [string, string, string, string, string, string, string, string, string, string, string, string];

/**
 * Request timing and upstream transport copy for the Logs detail (#9434), one row per key in
 * "locales" order. WebSocket is a protocol name and stays as written; the transport names are not copy.
 */
const rows = {
  "logs.detail.wire.requestRead": ["Request read + decode", "요청 수신·디코딩", "Anfrage lesen + dekodieren", "Lecture + décodage de la requête", "请求读取与解码", "請求讀取與解碼", "Чтение и декодирование запроса", "リクエストの受信・デコード", "İsteği okuma + çözme", "Đọc + giải mã yêu cầu", "Leitura + decodificação da solicitação", "Lectura y decodificación de la solicitud"],
  "logs.detail.wire.pacingWait": ["Local pacing wait", "로컬 페이싱 대기", "Lokale Pacing-Wartezeit", "Attente du rythme local", "本地限速等待", "本地限速等待", "Ожидание локального темпа", "ローカルのペーシング待ち", "Yerel hız sınırı bekleme", "Chờ giới hạn nhịp cục bộ", "Espera do ritmo local", "Espera del ritmo local"],
  "logs.detail.wire.toHeaders": ["Send → response headers", "전송 → 응답 헤더", "Senden → Antwort-Header", "Envoi → en-têtes de réponse", "发送 → 响应头", "傳送 → 回應標頭", "Отправка → заголовки ответа", "送信 → レスポンスヘッダー", "Gönderim → yanıt başlıkları", "Gửi → tiêu đề phản hồi", "Envio → cabeçalhos da resposta", "Envío → encabezados de respuesta"],
  "logs.detail.wire.toFirstEvent": ["Send → first WebSocket event", "전송 → 첫 WebSocket 이벤트", "Senden → erstes WebSocket-Ereignis", "Envoi → premier événement WebSocket", "发送 → 首个 WebSocket 事件", "傳送 → 第一個 WebSocket 事件", "Отправка → первое событие WebSocket", "送信 → 最初の WebSocket イベント", "Gönderim → ilk WebSocket olayı", "Gửi → sự kiện WebSocket đầu tiên", "Envio → primeiro evento WebSocket", "Envío → primer evento de WebSocket"],
  "logs.detail.wire.toUpstream": ["Send → upstream answer", "전송 → 업스트림 응답", "Senden → Upstream-Antwort", "Envoi → réponse en amont", "发送 → 上游响应", "傳送 → 上游回應", "Отправка → ответ upstream", "送信 → アップストリームの応答", "Gönderim → üst kaynak yanıtı", "Gửi → phản hồi từ upstream", "Envio → resposta do upstream", "Envío → respuesta del upstream"],
  "logs.detail.wire.unavailable": ["Unavailable", "측정 안 됨", "Nicht verfügbar", "Indisponible", "不可用", "無法取得", "Нет данных", "利用不可", "Kullanılamıyor", "Không có", "Indisponível", "No disponible"],
  "logs.detail.wire.note": ["Measured intervals include network and upstream time. TTFT is the first visible output.", "측정 구간에는 네트워크와 업스트림 시간이 포함됩니다. TTFT는 처음 보이는 출력까지의 시간입니다.", "Gemessene Intervalle enthalten Netzwerk- und Upstream-Zeit. TTFT ist die erste sichtbare Ausgabe.", "Les intervalles mesurés incluent le réseau et le temps en amont. Le TTFT est la première sortie visible.", "测得的区间包含网络和上游耗时。TTFT 指首个可见输出。", "測得的區間包含網路和上游耗時。TTFT 指第一個可見輸出。", "Измеренные интервалы включают сеть и время upstream. TTFT — первый видимый вывод.", "計測区間にはネットワークとアップストリームの時間が含まれます。TTFT は最初に見える出力です。", "Ölçülen aralıklar ağ ve üst kaynak süresini içerir. TTFT ilk görünür çıktıdır.", "Các khoảng đo gồm cả thời gian mạng và upstream. TTFT là đầu ra hiển thị đầu tiên.", "Os intervalos medidos incluem o tempo de rede e do upstream. O TTFT é a primeira saída visível.", "Los intervalos medidos incluyen la red y el tiempo del upstream. El TTFT es la primera salida visible."],
  "logs.detail.wire.reused": ["reused socket", "재사용 소켓", "wiederverwendeter Socket", "socket réutilisé", "复用的套接字", "重複使用的通訊端", "повторно используемый сокет", "再利用ソケット", "yeniden kullanılan soket", "socket dùng lại", "socket reutilizado", "socket reutilizado"],
  "logs.detail.wire.fresh": ["new socket", "새 소켓", "neuer Socket", "nouveau socket", "新套接字", "新通訊端", "новый сокет", "新規ソケット", "yeni soket", "socket mới", "socket novo", "socket nuevo"],
  "logs.detail.wire.frame.create": ["full create frame", "전체 create 프레임", "vollständiger Create-Frame", "trame create complète", "完整 create 帧", "完整 create 訊框", "полный кадр create", "完全な create フレーム", "tam create çerçevesi", "khung create đầy đủ", "quadro create completo", "trama create completa"],
  "logs.detail.wire.frame.incremental": ["incremental frame", "증분 프레임", "inkrementeller Frame", "trame incrémentielle", "增量帧", "增量訊框", "инкрементный кадр", "差分フレーム", "artımlı çerçeve", "khung tăng dần", "quadro incremental", "trama incremental"],
  "logs.detail.wire.frameBytes": ["{size} frame", "프레임 {size}", "Frame {size}", "trame de {size}", "帧 {size}", "訊框 {size}", "кадр {size}", "フレーム {size}", "{size} çerçeve", "khung {size}", "quadro de {size}", "trama de {size}"],
  "logs.detail.wire.bodyBytes": ["{size} body", "본문 {size}", "Body {size}", "corps de {size}", "请求体 {size}", "請求本文 {size}", "тело {size}", "本文 {size}", "{size} gövde", "thân {size}", "corpo de {size}", "cuerpo de {size}"],
  "logs.detail.wire.codedBodyBytes": ["{size} {encoding} body", "{encoding} 본문 {size}", "{encoding}-Body {size}", "corps {encoding} de {size}", "{encoding} 请求体 {size}", "{encoding} 請求本文 {size}", "тело {encoding} {size}", "{encoding} 本文 {size}", "{size} {encoding} gövde", "thân {encoding} {size}", "corpo {encoding} de {size}", "cuerpo {encoding} de {size}"],
  "logs.detail.wire.pacingAt": ["pacing {ms}", "페이싱 {ms}", "Pacing {ms}", "rythme {ms}", "限速 {ms}", "限速 {ms}", "темп {ms}", "ペーシング {ms}", "hız sınırı {ms}", "giới hạn nhịp {ms}", "ritmo {ms}", "ritmo {ms}"],
  "logs.detail.wire.headersAt": ["headers {ms}", "헤더 {ms}", "Header {ms}", "en-têtes {ms}", "响应头 {ms}", "回應標頭 {ms}", "заголовки {ms}", "ヘッダー {ms}", "başlıklar {ms}", "tiêu đề {ms}", "cabeçalhos {ms}", "encabezados {ms}"],
  "logs.detail.wire.firstEventAt": ["first event {ms}", "첫 이벤트 {ms}", "erstes Ereignis {ms}", "premier événement {ms}", "首个事件 {ms}", "第一個事件 {ms}", "первое событие {ms}", "最初のイベント {ms}", "ilk olay {ms}", "sự kiện đầu {ms}", "primeiro evento {ms}", "primer evento {ms}"],
  "logs.detail.wire.fallback": ["after WebSocket: {reason}", "WebSocket 이후: {reason}", "nach WebSocket: {reason}", "après WebSocket : {reason}", "WebSocket 之后：{reason}", "WebSocket 之後：{reason}", "после WebSocket: {reason}", "WebSocket の後: {reason}", "WebSocket sonrası: {reason}", "sau WebSocket: {reason}", "após WebSocket: {reason}", "tras WebSocket: {reason}"],
  "logs.detail.wire.fallback.upgrade-timeout": ["upgrade timed out", "업그레이드 시간 초과", "Upgrade-Zeitüberschreitung", "délai de mise à niveau dépassé", "升级超时", "升級逾時", "тайм-аут обновления", "アップグレードがタイムアウト", "yükseltme zaman aşımı", "nâng cấp quá thời gian", "upgrade expirou", "la actualización agotó el tiempo"],
  "logs.detail.wire.fallback.upgrade-refused": ["upgrade refused", "업그레이드 거부됨", "Upgrade abgelehnt", "mise à niveau refusée", "升级被拒绝", "升級被拒絕", "обновление отклонено", "アップグレードが拒否された", "yükseltme reddedildi", "nâng cấp bị từ chối", "upgrade recusado", "actualización rechazada"],
  "logs.detail.wire.fallback.socket-error": ["socket error", "소켓 오류", "Socket-Fehler", "erreur de socket", "套接字错误", "通訊端錯誤", "ошибка сокета", "ソケットエラー", "soket hatası", "lỗi socket", "erro de socket", "error de socket"],
  "logs.detail.wire.fallback.send-failed": ["send failed", "전송 실패", "Senden fehlgeschlagen", "échec de l’envoi", "发送失败", "傳送失敗", "отправка не удалась", "送信に失敗", "gönderim başarısız", "gửi thất bại", "falha no envio", "falló el envío"],
  "logs.detail.wire.fallback.frame-too-large": ["frame too large", "프레임이 너무 큼", "Frame zu groß", "trame trop grande", "帧过大", "訊框過大", "кадр слишком большой", "フレームが大きすぎる", "çerçeve çok büyük", "khung quá lớn", "quadro grande demais", "trama demasiado grande"],
  "logs.detail.wire.fallback.session-unavailable": ["no socket available", "사용 가능한 소켓 없음", "kein Socket verfügbar", "aucun socket disponible", "没有可用的套接字", "沒有可用的通訊端", "нет доступного сокета", "利用できるソケットなし", "kullanılabilir soket yok", "không có socket khả dụng", "nenhum socket disponível", "no hay socket disponible"],
} as const satisfies Record<string, Row>;

export type LogWireCopyKey = keyof typeof rows;

export function logWireCopy(locale: Locale): Record<LogWireCopyKey, string> {
  const index = locales.indexOf(locale);
  return Object.fromEntries(Object.entries(rows).map(([key, values]) => [key, values[index]!])) as Record<LogWireCopyKey, string>;
}

