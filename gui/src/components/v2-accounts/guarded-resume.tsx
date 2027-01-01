import { useState } from "react";
import { useT } from "../../i18n/translation-context";

export function GuardedResume({ name, disabled, resume }: {
  name: string; disabled: boolean; resume(): void | Promise<void>;
}) {
  const [checking, setChecking] = useState(false);
  const t = useT();
  const label = t(checking ? "accountsV2.checking" : "accountsV2.guarded");
  return (
    <button type="button" className="btn btn-ghost btn-sm" aria-label={`${label} — ${name}`}
      disabled={disabled || checking} aria-busy={checking} onClick={async () => {
        setChecking(true);
        try { await resume(); } finally { setChecking(false); }
      }}>{label}</button>
  );
}
