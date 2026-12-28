import { useLayoutEffect, useRef, useState } from "react";
import { isApiTargetCaptureCurrent, targetFetch } from "../../api";
import { useUnifiedPoolCopy } from "../../i18n/unified-pool-copy";
import { clearOAuthAccountCooldown, type PoolCircuitState } from "../../pool-settings";
import { useRenderTargetCapture } from "../../use-render-target-capture";
import CircuitBreakerPill from "./CircuitBreakerPill";
import "./unified-pool.css";

export interface AccountRowActionsProps {
  apiBase: string;
  targetKey?: string;
  provider: string;
  accountId: string;
  accountLabel: string;
  circuitState: PoolCircuitState;
  cooldownUntil?: string | number | null;
  /** Whether the backend supports clearing cooldown for this row (`anthropic` & generic OAuth). */
  canClearCooldown?: boolean;
  disabled?: boolean;
  onCleared?: () => void | Promise<void>;
}

export default function AccountRowActions({
  apiBase,
  targetKey,
  provider,
  accountId,
  accountLabel,
  circuitState,
  cooldownUntil,
  canClearCooldown = false,
  disabled = false,
  onCleared,
}: AccountRowActionsProps) {
  const tp = useUnifiedPoolCopy();
  const renderCapture = useRenderTargetCapture(apiBase, targetKey);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState(false);
  const mountedRef = useRef(true);
  const abortRef = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
      abortRef.current = null;
    };
  }, []);

  const showPill = circuitState !== "closed";
  // Allow clearing both account-wide ("open") and family-scoped ("half-open") cooldowns.
  const showClearButton = canClearCooldown && circuitState !== "closed";
  if (!showPill && !showClearButton) return null;

  const handleClear = async () => {
    if (clearing || disabled) return;
    const capture = renderCapture;
    abortRef.current?.abort();
    const ac = new AbortController();
    abortRef.current = ac;
    setClearing(true);
    setError(false);
    try {
      const result = await clearOAuthAccountCooldown(
        apiBase,
        provider,
        accountId,
        (input, init) => targetFetch(capture, input, init),
        { signal: ac.signal },
      );
      if (!mountedRef.current || ac.signal.aborted || !isApiTargetCaptureCurrent(capture)) return;
      if (!result.ok) {
        setError(true);
        return;
      }
      await onCleared?.();
    } catch {
      if (mountedRef.current && !ac.signal.aborted && isApiTargetCaptureCurrent(capture)) setError(true);
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      if (mountedRef.current && !ac.signal.aborted && isApiTargetCaptureCurrent(capture)) setClearing(false);
    }
  };

  return (
    <span className="pool-row-actions">
      <CircuitBreakerPill state={circuitState} until={cooldownUntil} showClosed={false} />
      {showClearButton && (
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={disabled || clearing}
          aria-busy={clearing}
          aria-label={`${tp("clearCooldown")} — ${accountLabel}`}
          onClick={() => { void handleClear(); }}
        >
          {clearing ? tp("clearingCooldown") : tp("clearCooldown")}
        </button>
      )}
      {error && (
        <span role="alert" className="pool-row-actions__error">
          {tp("clearCooldownFailed")}
        </span>
      )}
    </span>
  );
}
