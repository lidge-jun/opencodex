/*
 * Copy for the quota an ocx-child reports, shown under its row on the Home's Remote Link page (P16-01). One row per key,
 * columns in the order of `locales`, kept apart from the per-locale files like remote-link-child-copy.ts.
 */
type Locale = "en" | "ko" | "de" | "fr" | "zh" | "zh-TW" | "ru" | "ja" | "tr" | "vi" | "pt" | "es";
const locales: readonly Locale[] = ["en", "ko", "de", "fr", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt", "es"];
type Row = readonly [string, string, string, string, string, string, string, string, string, string, string, string];

const rows = {
  title: ["{provider} quota on this Child", "이 Child의 {provider} 할당량", "{provider}-Kontingent auf diesem Child", "Quota {provider} sur ce Child", "此 Child 的 {provider} 配额", "此 Child 的 {provider} 配額", "Квота {provider} на этом Child", "この Child の {provider} クォータ", "Bu Child'daki {provider} kotası", "Hạn mức {provider} trên Child này", "Cota do {provider} neste Child", "Cuota de {provider} en este Child"],
  received: ["Received: {time}", "받은 시각: {time}", "Empfangen: {time}", "Reçu : {time}", "接收时间：{time}", "接收時間：{time}", "Получено: {time}", "受信: {time}", "Alındı: {time}", "Đã nhận: {time}", "Recebido: {time}", "Recibido: {time}"],
  outdated: ["Outdated", "오래된 정보", "Veraltet", "Périmé", "已过时", "已過時", "Устарело", "古い情報", "Güncel değil", "Đã cũ", "Desatualizado", "Desactualizado"],
  informational: ["for information only", "참고용", "nur zur Information", "à titre indicatif", "仅供参考", "僅供參考", "только для сведения", "参考情報", "yalnızca bilgi amaçlı", "chỉ để tham khảo", "apenas informativo", "solo informativo"],
  noLimits: ["No limits reported.", "보고된 한도가 없습니다.", "Keine Limits gemeldet.", "Aucune limite signalée.", "未报告任何限额。", "未回報任何限額。", "Лимиты не указаны.", "報告された上限はありません。", "Bildirilen bir limit yok.", "Không có giới hạn nào được báo cáo.", "Nenhum limite informado.", "No se informó de ningún límite."],
  "status.needsLogin": ["Not signed in on this Child.", "이 Child에서 로그인되어 있지 않습니다.", "Auf diesem Child nicht angemeldet.", "Aucun compte connecté sur ce Child.", "此 Child 上尚未登录。", "此 Child 上尚未登入。", "На этом Child не выполнен вход.", "この Child ではサインインしていません。", "Bu Child'da oturum açılmamış.", "Chưa đăng nhập trên Child này.", "Sem sessão iniciada neste Child.", "No se ha iniciado sesión en este Child."],
  "status.notEligible": ["The account on this Child cannot use this service.", "이 Child의 계정은 이 서비스를 사용할 수 없습니다.", "Das Konto auf diesem Child kann diesen Dienst nicht nutzen.", "Le compte de ce Child ne peut pas utiliser ce service.", "此 Child 上的账号无法使用该服务。", "此 Child 上的帳號無法使用此服務。", "Аккаунт на этом Child не может использовать этот сервис.", "この Child のアカウントはこのサービスを利用できません。", "Bu Child'daki hesap bu hizmeti kullanamıyor.", "Tài khoản trên Child này không thể dùng dịch vụ này.", "A conta neste Child não pode usar este serviço.", "La cuenta de este Child no puede usar este servicio."],
  "status.unavailable": ["This Child could not check its quota.", "이 Child가 할당량을 확인하지 못했습니다.", "Dieses Child konnte sein Kontingent nicht prüfen.", "Ce Child n’a pas pu vérifier son quota.", "此 Child 无法检查其配额。", "此 Child 無法檢查其配額。", "Этот Child не смог проверить свою квоту.", "この Child はクォータを確認できませんでした。", "Bu Child kotasını kontrol edemedi.", "Child này không kiểm tra được hạn mức.", "Este Child não conseguiu verificar a cota.", "Este Child no pudo comprobar su cuota."],
  "status.error": ["The quota check on this Child failed.", "이 Child의 할당량 확인이 실패했습니다.", "Die Kontingentprüfung auf diesem Child ist fehlgeschlagen.", "La vérification du quota sur ce Child a échoué.", "此 Child 上的配额检查失败。", "此 Child 上的配額檢查失敗。", "Проверка квоты на этом Child завершилась ошибкой.", "この Child でのクォータ確認に失敗しました。", "Bu Child'daki kota kontrolü başarısız oldu.", "Kiểm tra hạn mức trên Child này thất bại.", "A verificação de cota neste Child falhou.", "La comprobación de la cuota en este Child falló."],
} satisfies Record<string, Row>;

export type RemoteLinkChildQuotaCopyKey = `remoteLinkQuota.${keyof typeof rows}`;

export function remoteLinkChildQuotaCopy(locale: Locale): Record<RemoteLinkChildQuotaCopyKey, string> {
  const column = locales.indexOf(locale);
  return Object.fromEntries(
    Object.entries(rows).map(([key, row]) => [`remoteLinkQuota.${key}`, row[column]!]),
  ) as Record<RemoteLinkChildQuotaCopyKey, string>;
}
