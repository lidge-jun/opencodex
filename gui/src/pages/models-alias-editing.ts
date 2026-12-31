import type { TFn } from "../i18n/translation-context";
import { requestTextValue } from "../action-dialogs";

// Uses in-page requestTextValue dialogs instead of window.prompt(): wry/WKWebView implements no text input panel.
interface AliasEditingDeps {
  apiBase: string;
  t: TFn;
  /** Re-reads /api/aliases so the row shows what the server now holds. */
  reloadAliases: () => Promise<void>;
  publishFeedback: (ok: boolean, message: string) => void;
}

/** Renames a provider. An empty value clears the alias, as the field label says. */
export async function editProviderAlias(
  provider: string,
  current: string,
  { apiBase, t, reloadAliases, publishFeedback }: AliasEditingDeps,
): Promise<void> {
  const entered = await requestTextValue({ message: t("models.aliasPrompt"), initialValue: current });
  // Dismissal is not an empty alias: a cancelled edit must write nothing.
  if (entered === null) return;
  const response = await fetch(`${apiBase}/api/providers/${encodeURIComponent(provider)}/alias`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ alias: entered.trim() || null }),
  });
  if (!response.ok) { publishFeedback(false, t("models.aliasConflict")); return; }
  await reloadAliases();
  publishFeedback(true, t("models.aliasSaved"));
}

/** Renames one model within a provider. An empty value removes the alias. */
export async function editModelAlias(
  provider: string,
  model: string,
  current: string,
  { apiBase, t, reloadAliases, publishFeedback }: AliasEditingDeps,
): Promise<void> {
  const entered = await requestTextValue({ message: t("models.modelAliasPrompt"), initialValue: current });
  if (entered === null) return;
  const body = entered.trim() ? { set: { [model]: entered.trim() } } : { remove: [model] };
  const response = await fetch(`${apiBase}/api/providers/${encodeURIComponent(provider)}/model-aliases`, {
    method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok) { publishFeedback(false, t("models.aliasConflict")); return; }
  await reloadAliases();
  publishFeedback(true, t("models.aliasSaved"));
}
