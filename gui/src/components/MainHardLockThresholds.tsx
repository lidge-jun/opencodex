import { useEffect, useRef, useState } from "react";
import { useT } from "../i18n/shared";
import { createBoundedFetch } from "../bounded-fetch";

export default function MainHardLockThresholds({ apiBase, thresholds, issues, onSaved }: {
  apiBase: string;
  thresholds: { short: number; long: number };
  issues: string[];
  onSaved: () => Promise<boolean>;
}) {
  const t = useT();
  const [short, setShort] = useState(String(thresholds.short));
  const [long, setLong] = useState(String(thresholds.long));
  const [pending, setPending] = useState(false);
  const [error, setError] = useState(false);
  const requestRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(false);
  useEffect(() => { mountedRef.current = true; return () => { mountedRef.current = false; requestRef.current?.abort(); }; }, []);
  const [lastPair, setLastPair] = useState(thresholds);
  if (lastPair.short !== thresholds.short || lastPair.long !== thresholds.long) {
    setLastPair(thresholds);
    setShort(String(thresholds.short));
    setLong(String(thresholds.long));
  }
  const a = Number(short);
  const b = Number(long);
  const valid = short.trim() !== "" && long.trim() !== "" && Number.isInteger(a) && Number.isInteger(b)
    && a >= 80 && b <= 100 && a <= b;
  const save = async () => {
    if (!valid || pending) return;
    setPending(true);
    setError(false);
    const bounded = createBoundedFetch(15_000);
    requestRef.current = bounded.controller;
    try {
      const response = await fetch(`${apiBase}/api/settings`, {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ codexMainAccountHardLockThresholds: { short: a, long: b } }),
        signal: bounded.signal,
      });
      if (!response.ok) throw new Error("save");
      const read = await fetch(`${apiBase}/api/settings`, { signal: bounded.signal });
      if (!read.ok) throw new Error("read");
      const data = await read.json() as { mainAccountHardLock?: { thresholds?: { short?: unknown; long?: unknown } } };
      const pair = data.mainAccountHardLock?.thresholds;
      if (pair?.short !== a || pair.long !== b) throw new Error("unconfirmed");
      if (bounded.signal.aborted) throw new Error("read timed out");
      setShort(String(pair.short));
      setLong(String(pair.long));
      if (!await onSaved()) throw new Error("refresh");
    } catch { if (mountedRef.current) setError(true); }
    finally { bounded.clear(); if (requestRef.current === bounded.controller) requestRef.current = null; if (mountedRef.current) setPending(false); }
  };
  return <div style={{ flexBasis: "100%" }}>
    <label>{t("codexAuth.hardLockShortLimit")} <input className="input" type="number" min={80} max={100} step={1}
      aria-label={t("codexAuth.hardLockShortLimit")} value={short} disabled={pending} onChange={e => setShort(e.target.value)} /></label>{" "}
    <label>{t("codexAuth.hardLockLongLimit")} <input className="input" type="number" min={80} max={100} step={1}
      aria-label={t("codexAuth.hardLockLongLimit")} value={long} disabled={pending} onChange={e => setLong(e.target.value)} /></label>{" "}
    <button type="button" className="btn btn-ghost btn-sm" disabled={!valid || pending} onClick={() => { void save(); }}>{t(pending ? "common.saving" : "common.save")}</button>
    {!valid && <p role="alert">{t("codexAuth.hardLockThresholdInvalid")}</p>}
    {error && <p role="alert">{t("codexAuth.mainHardLockSaveFailed")}</p>}
    {issues.length > 0 && <ul>{issues.map(issue => <li key={issue}>{issue}</li>)}</ul>}
  </div>;
}
