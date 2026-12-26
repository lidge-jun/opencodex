// The dashboard is per browser. Codex requests have no dashboard session,
// so the hub keeps one explicitly selected language for future replies.
export const replyLabelLocales = ["en", "de", "fr", "ko", "zh", "zh-TW", "ru", "ja", "tr", "vi", "pt", "es"] as const;
export type ReplyLabelLocale = typeof replyLabelLocales[number];
export type ReplyLabelSettings = { enabled: boolean; locale: ReplyLabelLocale };
export function isReplyLabelLocale(value: unknown): value is ReplyLabelLocale {
  return typeof value === "string" && replyLabelLocales.some(locale => value === locale);
}

type Words = { combo: string; route: string; routed: string; sent: string; missing: string };
const words: Record<ReplyLabelLocale, Words> = {
  en: { combo: "Combo", route: "Route", routed: "Routed effort", sent: " (sent, unconfirmed)", missing: "Effort not reported" },
  de: { combo: "Kombi", route: "Routing", routed: "Routing-Stufe", sent: " (gesendet, unbestätigt)", missing: "Stufe nicht gemeldet" },
  fr: { combo: "Combinaison", route: "Routage", routed: "Effort de routage", sent: " (envoyé, non confirmé)", missing: "Effort non indiqué" },
  ko: { combo: "조합", route: "라우팅", routed: "라우팅 추론 수준", sent: " (전송됨, 미확인)", missing: "추론 수준 미보고" },
  zh: { combo: "组合", route: "路由", routed: "路由档位", sent: "（已发，未确认）", missing: "档位未报告" },
  "zh-TW": { combo: "組合", route: "路由", routed: "路由等級", sent: "（已傳送，未確認）", missing: "未回報推理等級" },
  ru: { combo: "Комбинация", route: "Маршрут", routed: "Уровень маршрутизации", sent: " (отправлено, не подтверждено)", missing: "Уровень не указан" },
  ja: { combo: "コンボ", route: "ルーティング", routed: "ルーティング時の推論レベル", sent: "（送信済み、未確認）", missing: "推論レベル未報告" },
  tr: { combo: "Kombinasyon", route: "Yönlendirme", routed: "Yönlendirme düzeyi", sent: " (gönderildi, doğrulanmadı)", missing: "Düzey bildirilmedi" },
  vi: { combo: "Tổ hợp", route: "Định tuyến", routed: "Mức suy luận khi định tuyến", sent: " (đã gửi, chưa xác nhận)", missing: "Không có thông tin về mức suy luận" },
  pt: { combo: "Combinação", route: "Roteamento", routed: "Esforço de roteamento", sent: " (enviado, sem confirmação)", missing: "Esforço não informado" },
  es: { combo: "Combinación", route: "Enrutamiento", routed: "Esfuerzo de enrutamiento", sent: " (enviado, sin confirmar)", missing: "Esfuerzo no indicado" },
};

const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "disabled", "persistent"];
const level = (v: unknown): v is string => typeof v === "string" && levels.includes(v);
const title = (v: string) => v[0]!.toUpperCase() + v.slice(1);

type Attempt = {
  sendCount?: number;
  requestedEffort?: string;
  effectiveEffort?: string;
  reasoningWireField?: string;
  reasoningWireValue?: string | number | boolean;
  reasoningSupported?: boolean;
  reasoningUnsupported?: boolean;
};

function effort(a: Attempt, copy: Words) {
  if (a.reasoningUnsupported || a.reasoningSupported === false || a.reasoningWireField === "unsupported") {
    return copy.missing;
  }
  if (a.sendCount === 1 && (a.reasoningWireField === "reasoning.effort" || a.reasoningWireField === "reasoning_effort")
    && level(a.effectiveEffort) && a.effectiveEffort === a.reasoningWireValue) {
    return title(a.effectiveEffort) + copy.sent;
  }
  const steps = typeof a.requestedEffort === "string" ? a.requestedEffort.split("->") : [];
  const step = steps.at(-1);
  return step && step !== "none" && steps.length <= 2 && steps.every(level)
    ? copy.routed + " " + title(step) : copy.missing;
}

export type ReplyLabelSource = "JEV Auto" | "combo" | "route";
const divider = "\n\n---\n\n\x60";
export function replyLabel(locale: ReplyLabelLocale, source: ReplyLabelSource, model: string, attempt: Attempt) {
  const copy = words[locale];
  const prefix = source === "JEV Auto" ? source : copy[source];
  return divider + prefix + " · " + model + " · " + effort(attempt, copy) + "\x60";
}

// Replays may include old replies from before a language change. Match the
// entire terminal grammar from a *single* catalog, including the effort value.
export function stripReplyLabel(text: string, validModel: (model: string) => boolean): string {
  if (!text.endsWith("\x60")) return text;
  const start = text.lastIndexOf(divider);
  if (start < 0 || text.length - start > 256) return text;
  const fields = text.slice(start + divider.length, -1).split(" · ");
  const [source, model, detail] = fields;
  if (fields.length !== 3 || !model || !validModel(model)) return text;
  for (const copy of Object.values(words)) {
    if (source !== "JEV Auto" && source !== copy.combo && source !== copy.route) continue;
    if (detail === copy.missing || levels.some(value =>
      detail === title(value) + copy.sent || (value !== "none" && detail === copy.routed + " " + title(value))
    )) return text.slice(0, start);
  }
  return text;
}
