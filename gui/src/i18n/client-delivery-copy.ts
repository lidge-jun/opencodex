/*
 * Copy for the Logs detail "Client delivery" section (#9692). One row per key, columns in the order
 * of `locales`, kept apart from the per-locale files like remote-link-diagnostics-copy.ts. The
 * client's stream value is a machine word and is shown raw, in <code>.
 */
type Locale = "en" | "ko" | "de" | "fr" | "zh" | "zh-TW" | "ru" | "ja" | "tr" | "vi" | "pt" | "es";
const locales: readonly Locale[] = ["en", "ko", "de", "fr", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt", "es"];
type Row = readonly [string, string, string, string, string, string, string, string, string, string, string, string];

const rows = {
  section: ["Client delivery","클라이언트 전달","Zustellung an den Client","Livraison au client","客户端交付","用戶端交付","Доставка клиенту","クライアントへの配信","İstemciye teslim","Gửi tới máy khách","Entrega ao cliente","Entrega al cliente"],
  stream: ["Client stream field","클라이언트 stream 값","stream-Feld des Clients","Champ stream du client","客户端 stream 字段","用戶端 stream 欄位","Поле stream клиента","クライアントの stream 値","İstemcinin stream alanı","Trường stream của máy khách","Campo stream do cliente","Campo stream del cliente"],
  mode: ["Sent as","전송 방식","Gesendet als","Envoyé en","发送方式","傳送方式","Отправлено как","送信形式","Gönderim biçimi","Gửi dưới dạng","Enviado como","Enviado como"],
  modeSse: ["SSE stream","SSE 스트림","SSE-Stream","Flux SSE","SSE 流","SSE 串流","Поток SSE","SSE ストリーム","SSE akışı","Luồng SSE","Fluxo SSE","Flujo SSE"],
  modeJson: ["Collected JSON (buffering is expected)","모아서 보낸 JSON (버퍼링이 정상이에요)","Gesammeltes JSON (Puffern ist zu erwarten)","JSON collecté (la mise en mémoire tampon est normale)","汇总后的 JSON（缓冲属于预期行为）","彙整後的 JSON（緩衝屬於預期行為）","Собранный JSON (буферизация ожидаема)","まとめて送る JSON（バッファリングは想定どおり）","Toplanmış JSON (arabelleğe alma beklenir)","JSON gom lại (việc đệm là bình thường)","JSON coletado (o buffer é esperado)","JSON recopilado (el almacenamiento en búfer es lo esperado)"],
  modeBufferedSse: ["Collected answer sent as one SSE event stream (buffering is expected)", "모은 답변을 SSE 스트림 하나로 한 번에 보냈어요 (버퍼링이 정상이에요)", "Gesammelte Antwort als ein SSE-Stream gesendet (Puffern ist zu erwarten)", "Réponse collectée envoyée en un seul flux SSE (la mise en mémoire tampon est normale)", "汇总后的回答以单个 SSE 流一次性发送（缓冲属于预期行为）", "彙整後的回答以單一 SSE 串流一次傳送（緩衝屬於預期行為）", "Собранный ответ отправлен одним потоком SSE (буферизация ожидаема)", "まとめた回答を 1 つの SSE ストリームで一度に送信（バッファリングは想定どおり）", "Toplanan yanıt tek bir SSE akışı olarak gönderildi (arabelleğe alma beklenir)", "Câu trả lời gom lại được gửi một lần qua một luồng SSE (việc đệm là bình thường)", "Resposta coletada enviada como um único fluxo SSE (o buffer é esperado)", "Respuesta recopilada enviada como un único flujo SSE (el almacenamiento en búfer es lo esperado)"],
  textDeltas: ["Text deltas sent","보낸 텍스트 델타","Gesendete Text-Deltas","Deltas de texte envoyés","已发送的文本增量","已傳送的文字增量","Отправлено текстовых дельт","送信したテキスト差分","Gönderilen metin parçaları","Số đoạn văn bản đã gửi","Deltas de texto enviados","Deltas de texto enviados"],
  notMeasured: ["Not measured","측정하지 않음","Nicht gemessen","Non mesuré","未测量","未測量","Не измерялось","未計測","Ölçülmedi","Không đo","Não medido","No medido"],
  firstText: ["First text","첫 텍스트","Erster Text","Premier texte","首段文本","首段文字","Первый текст","最初のテキスト","İlk metin","Văn bản đầu tiên","Primeiro texto","Primer texto"],
  lastText: ["Last text","마지막 텍스트","Letzter Text","Dernier texte","最后一段文本","最後一段文字","Последний текст","最後のテキスト","Son metin","Văn bản cuối cùng","Último texto","Último texto"],
  noText: ["No text sent","보낸 텍스트 없음","Kein Text gesendet","Aucun texte envoyé","未发送文本","未傳送文字","Текст не отправлялся","テキストは送信されていません","Metin gönderilmedi","Chưa gửi văn bản","Nenhum texto enviado","No se envió texto"],
  unrecorded: ["Not recorded for this request.","이 요청에는 기록되지 않았어요.","Für diese Anfrage nicht aufgezeichnet.","Non enregistré pour cette requête.","此请求未记录。","此請求未記錄。","Для этого запроса не записано.","このリクエストでは記録されていません。","Bu istek için kaydedilmedi.","Không được ghi cho yêu cầu này.","Não registrado para esta solicitação.","No se registró para esta solicitud."],
  note: ["Counts text the proxy queued for the client, not what the client received or displayed.","프록시가 클라이언트로 보내려고 대기열에 넣은 텍스트를 세요. 클라이언트가 받거나 표시한 양은 아니에요.","Zählt Text, den der Proxy für den Client eingereiht hat, nicht was der Client empfangen oder angezeigt hat.","Compte le texte que le proxy a mis en file pour le client, pas ce que le client a reçu ou affiché.","统计代理为客户端排队发送的文本，而不是客户端实际收到或显示的内容。","統計代理為用戶端排入佇列的文字，而不是用戶端實際收到或顯示的內容。","Учитывает текст, поставленный прокси в очередь для клиента, а не то, что клиент получил или показал.","プロキシがクライアント向けにキューへ入れたテキストを数えます。クライアントが受信・表示した量ではありません。","Proxy'nin istemci için kuyruğa aldığı metni sayar; istemcinin aldığını veya gösterdiğini değil.","Đếm văn bản mà proxy đã xếp hàng gửi cho máy khách, không phải phần máy khách đã nhận hoặc hiển thị.","Conta o texto que o proxy colocou na fila para o cliente, não o que o cliente recebeu ou exibiu.","Cuenta el texto que el proxy puso en cola para el cliente, no lo que el cliente recibió o mostró."],
} satisfies Record<string, Row>;

export type ClientDeliveryCopyKey = `clientDelivery.${keyof typeof rows}`;

export function clientDeliveryCopy(locale: Locale): Record<ClientDeliveryCopyKey, string> {
  const column = locales.indexOf(locale);
  return Object.fromEntries(
    Object.entries(rows).map(([key, row]) => [`clientDelivery.${key}`, row[column]!]),
  ) as Record<ClientDeliveryCopyKey, string>;
}

