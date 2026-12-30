import { IconGlobe } from "../icons";
import { LOCALES, localeDisplayName, useI18n, useT, type Locale } from "../i18n/translation-context";
import { Select } from "../ui";

export function SidebarLanguagePicker({ onSelect }: { onSelect: (next: Locale) => void }) {
  const { locale } = useI18n();
  const t = useT();
  return (
    <div className="lang-toggle">
      <IconGlobe aria-hidden />
      <Select
        value={locale}
        options={LOCALES.map(l => ({ value: l.code, label: localeDisplayName(l.code) }))}
        onChange={v => onSelect(v as Locale)}
        label={t("lang.label")}
        placement="right"
        portal={false}
        style={{ flex: 1, minWidth: 0, width: "100%" }}
      />
    </div>
  );
}
