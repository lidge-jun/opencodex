import { parseProtocolTraceV1 } from "../../../../src/protocols/dto";
import type { TFn } from "../../i18n/translation-context";
import { PROTOCOL_MODE_KEYS, protocolCompactLabel } from "./protocol-labels";

export function ProtocolBadge({ trace, t }: { trace: unknown; t: TFn }) {
  const parsed = parseProtocolTraceV1(trace);
  if (!parsed) return null;
  const path = protocolCompactLabel(parsed, t);
  const mode = t(PROTOCOL_MODE_KEYS[parsed.mode]);
  return (
    <span
      className="badge badge-muted protocol-path-badge"
      title={t("logs.protocol.badgeTitle", { path, mode })}
      data-protocol-mode={parsed.mode}
    >
      {path} · {mode}
    </span>
  );
}
