import { useUnifiedPoolCopy } from "../../i18n/unified-pool-copy";
import type { PoolCircuitState } from "../../pool-settings";
import "./unified-pool.css";

export interface CircuitBreakerPillProps {
  state: PoolCircuitState;
  /** Optional cooldown expiry (ISO string or epoch ms) for tooltip context. */
  until?: string | number | null;
  /** Render even when `state === "closed"`. Defaults to true. */
  showClosed?: boolean;
}

function formatUntil(until: string | number | null | undefined): string | null {
  if (until === null || until === undefined) return null;
  const date = typeof until === "number" ? new Date(until) : new Date(until);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
}

export default function CircuitBreakerPill({
  state,
  until,
  showClosed = true,
}: CircuitBreakerPillProps) {
  const tp = useUnifiedPoolCopy();
  if (!showClosed && state === "closed") return null;

  const label = state === "open"
    ? tp("circuitOpen")
    : state === "half-open"
      ? tp("circuitHalfOpen")
      : tp("circuitClosed");

  const formattedTime = state !== "closed" ? formatUntil(until) : null;
  const title = formattedTime ? tp("circuitUntilTitle", { time: formattedTime }) : label;

  return (
    <span
      className={`pool-circuit-pill pool-circuit-pill--${state}`}
      data-circuit-state={state}
      title={title}
    >
      <span className="pool-circuit-pill__dot" aria-hidden="true" />
      <span>{label}</span>
      {formattedTime && <span className="sr-only"> — {title}</span>}
    </span>
  );
}
