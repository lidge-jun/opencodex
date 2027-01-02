import type { EngineBlocker, EngineBlockerKind, EngineSelection } from "../../../src/generated/contracts";
import { IconAlert } from "../icons";
import { useT, type TFn } from "../i18n/translation-context";
import type { HealthData } from "./dashboard-settings";

type WireEngineBlocker = Omit<EngineBlocker, "kind"> & { kind: EngineBlockerKind | (string & {}) };
type WireEngineSelection = Omit<EngineSelection, "blockers"> & { blockers: WireEngineBlocker[] };

function isSelection(value: unknown): value is WireEngineSelection {
  if (!value || typeof value !== "object") return false;
  const { requested, engine, blockers } = value as Partial<WireEngineSelection>;
  return typeof requested === "string" && typeof engine === "string" && Array.isArray(blockers)
    && blockers.every(b => b && typeof b.kind === "string" && typeof b.id === "string" && typeof b.message === "string");
}

function reason(t: TFn, blocker: WireEngineBlocker) {
  if (blocker.kind === "version" && blocker.id === "rust-engine") return t("dash.engine.rust");
  if (blocker.kind === "version" && blocker.id === "unknown-engine") return t("dash.engine.unknown");
  if (blocker.kind === "home" && blocker.id === "home-lock-unsupported") return t("dash.engine.lock");
  return blocker.message;
}

export function DashboardEngineSelection({ health }: { health: HealthData | null }) {
  const t = useT();
  const selection = health?.engineSelection;
  if (health?.engineSelectionUnavailable) {
    return <p className="m-0 rounded-control bg-surface px-3.5 py-2 text-sm text-warning">{t("dash.engine.unavailable")}</p>;
  }
  if (!isSelection(selection)) return null; // Older proxies do not publish a selection.
  const { requested } = selection;
  const name = requested && requested.trim() === requested ? requested : JSON.stringify(requested);
  return (
    <div className="min-w-0 rounded-control bg-surface px-3.5 py-2.5 text-[13px]">
      <dl className="m-0 flex flex-wrap gap-x-6 gap-y-1 text-fg-muted">
        <div className="flex min-w-0 items-baseline gap-2">
          <dt>{t("dash.engine.running")}</dt>
          <dd className="m-0 font-mono font-medium text-fg [overflow-wrap:anywhere]"><bdi>{selection.engine}</bdi></dd>
        </div>
        <div className="flex min-w-0 items-baseline gap-2">
          <dt>{t("dash.engine.requested")}</dt>
          <dd className="m-0 font-mono font-medium text-fg [overflow-wrap:anywhere]"><bdi>{name}</bdi></dd>
        </div>
      </dl>
      {selection.blockers.length > 0 && (
        <ul className="m-0 mt-2 flex list-none flex-col gap-1.5 p-0">
          {selection.blockers.map(blocker => (
            <li className="flex items-start gap-2 text-fg [overflow-wrap:anywhere]" key={`${blocker.kind}/${blocker.id}`}>
              <IconAlert className="mt-0.5 size-4 shrink-0 text-warning" aria-hidden="true" />
              <span>{reason(t, blocker)} <code className="text-xs text-fg-muted">{blocker.kind}/{blocker.id}</code></span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
