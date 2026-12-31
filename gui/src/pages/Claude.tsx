import ClaudeCode from "./ClaudeCode";
import { useT } from "../i18n/translation-context";
import "../styles/claude-page.css";

export default function Claude({ apiBase, active = true, embedded = false }: { apiBase: string; active?: boolean; embedded?: boolean }) {
  const t = useT();
  return (
    <section className={`claude-page${embedded ? " claude-page--embedded" : ""}`}>
      {/* Embedded, the Connect tab strip already names Claude; a second title would repeat it. */}
      {!embedded && <div className="page-head"><h2>{t("nav.claude")}</h2></div>}
      <p className="page-sub">{t("claude.pageSub")}</p>
      <ClaudeCode key={apiBase} apiBase={apiBase} active={active} />
    </section>
  );
}
