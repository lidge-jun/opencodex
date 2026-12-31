/* eslint-disable react-refresh/only-export-components -- label helpers co-locate with the rail row */
import { useT, type TFn } from "../../i18n/translation-context";
import { IconStar } from "../../icons";
import {
  binProviderStatus,
  isFreeProvider,
  usesUnverifiedVertexCredentials,
  isVertexProvider,
  type WorkspaceItem,
  type WorkspaceSections,
  type WorkspaceProvider,
} from "../../provider-workspace/catalog";
import { isSubscriptionCliProvider } from "../../provider-workspace/subscription-cli";
import { isLocalProvider } from "../../provider-workspace/kind";
import { formatProviderDisplayName, providerIconPaint, providerIconSrc } from "../../provider-icons";

export function statusLabel(p: WorkspaceProvider, t: TFn): string {
  const s = binProviderStatus(p);
  if (s === "disabled") return t("prov.disabledBadge");
  if (s === "ready") return t("pws.status.ready");
  if (usesUnverifiedVertexCredentials(p)) return t("pws.vertexUnverified");
  if ("activeNeedsReauth" in p && (p as WorkspaceItem).activeNeedsReauth) {
    return t("pws.status.needsAttention");
  }
  return t("pws.status.needsSetup");
}

export function authModeLabel(item: WorkspaceItem, t: TFn): string {
  // A verified ADC row still authenticates with host credentials, not an API key.
  if (usesUnverifiedVertexCredentials(item) || (item.vertexCredentialVerified === true && isVertexProvider(item))) return t("pws.vertexHostAuth");
  // Configured with authMode "key" (the registry's authKind), but no key is ever used.
  if (isSubscriptionCliProvider(item)) return t("modal.badge.subscriptionCli");
  switch (item.authMode) {
    case "oauth": return t("modal.badge.oauth");
    case "forward": return t("pws.auth.chatgptPassthrough");
    case "local": return t("modal.badge.local");
    case "key": return t("modal.badge.apiKey");
    default: return item.authMode ?? (item.keyOptional ? t("pws.auth.noKey") : t("modal.badge.apiKey"));
  }
}

export function railStatusCls(item: WorkspaceItem): string {
  const s = binProviderStatus(item);
  if (s === "disabled") return "providers-workspace-rail-status providers-workspace-rail-status--inactive";
  if (s === "ready") return "providers-workspace-rail-status providers-workspace-rail-status--active";
  return "providers-workspace-rail-status providers-workspace-rail-status--warning";
}

export function ProviderIcon({ name, adapter, baseUrl, cls }: {
  name: string;
  adapter?: string;
  baseUrl?: string;
  cls: string;
}) {
  const t = useT();
  const src = providerIconSrc(name, { adapter, baseUrl });
  const paint = providerIconPaint(src);
  const tileClass = paint === "plate" ? `${cls} provider-icon--plate`
    : paint === "dark-plate" ? `${cls} provider-icon--plate-dark`
    : cls;
  return (
    <span className={tileClass}>
      {src && paint === "mask" ? (
        <span
          className="provider-icon-mask"
          style={{ maskImage: `url(${src})`, WebkitMaskImage: `url(${src})` }}
          aria-hidden="true"
        />
      ) : src ? (
        <img src={src} alt="" aria-hidden="true" />
      ) : (
        <ProviderFallbackMark name={name} label={formatProviderDisplayName(name, t)} />
      )}
    </span>
  );
}

function ProviderFallbackMark({ name, label }: { name: string; label: string }) {
  const hue = [...name].reduce((acc, ch) => acc + ch.charCodeAt(0), 0) % 360;
  const initial = (label.trim()[0] ?? name[0] ?? "?").toUpperCase();
  return (
    <span
      className="provider-icon-fallback"
      style={{
        background: `hsl(${hue} 55% 90%)`,
        color: `hsl(${hue} 65% 32%)`,
      }}
      aria-hidden="true"
    >
      {initial}
    </span>
  );
}

export function RailRow({ item, selected, tabbable, modelCount, isDefault, showConfigId, onClick, onFocus }: {
  item: WorkspaceItem;
  selected: boolean;
  tabbable: boolean;
  modelCount?: number;
  isDefault?: boolean;
  /** When display names collide (e.g. openai + chatgpt → ChatGPT), show the config id. */
  showConfigId?: boolean;
  onClick: () => void;
  onFocus: () => void;
}) {
  const t = useT();
  const free = isFreeProvider(item);
  const local = isLocalProvider(item);
  const status = statusLabel(item, t);
  const displayName = formatProviderDisplayName(item.name, t);
  const nameTitle = showConfigId ? `${displayName} (${item.name})` : displayName;
  const suffix = `${isDefault ? t("pws.rail.suffixDefault") : ""}${local ? t("pws.rail.suffixLocal") : free ? t("pws.rail.suffixFree") : ""}`;
  const countLabel = modelCount !== undefined && modelCount > 0
    ? (modelCount === 1 ? t("pws.modelCountOne") : t("pws.modelCount", { count: modelCount }))
    : "";
  const secondaryLabel = [showConfigId ? item.name : "", countLabel].filter(Boolean).join(" · ");
  return (
    <button
      type="button"
      className={`providers-workspace-rail-row${selected ? " providers-workspace-rail-row--selected" : ""}`}
      onClick={onClick}
      role="option"
      aria-selected={selected}
      tabIndex={tabbable ? 0 : -1}
      aria-label={t("pws.rail.selectAria", { name: nameTitle, status, suffix })}
      title={nameTitle}
      onFocus={onFocus}
    >
      <ProviderIcon
        name={item.name}
        adapter={item.adapter}
        baseUrl={item.baseUrl}
        cls="providers-workspace-rail-icon"
      />
      <span className="providers-workspace-rail-copy">
        <span className="providers-workspace-rail-primary">
          <span className="providers-workspace-rail-name-label" title={displayName}>{displayName}</span>
          {/* Only label exceptions (Local / Free). Paid is the unmarked default. */}
          {local ? (
            <span className="pwi-rail-badge pwi-rail-badge--local" title={t("pws.localTitle")}>{t("modal.badge.local")}</span>
          ) : free ? (
            <span className="pwi-rail-badge pwi-rail-badge--free" title={t("pws.freeTitle")}>{t("modal.badge.free")}</span>
          ) : null}
        </span>
        <span className="providers-workspace-rail-secondary" title={secondaryLabel || undefined}>
          {secondaryLabel || "\u00a0"}
        </span>
      </span>
      <span className="providers-workspace-rail-trail">
        {isDefault && (
          <span
            className="pwi-default-star"
            title={t("prov.defaultBadge")}
            aria-label={t("prov.defaultBadge")}
          >
            <IconStar width={17} height={17} aria-hidden="true" />
          </span>
        )}
        <span className={railStatusCls(item)} title={status} aria-hidden="true" />
      </span>
    </button>
  );
}

interface RailGroup {
  id: string;
  label: string;
  ariaLabel: string;
  count?: number;
  items: WorkspaceItem[];
}

export function duplicateProviderLabels(allItems: WorkspaceItem[], t: TFn) {
  const counts = new Map<string, number>();
  for (const item of allItems) {
    const label = formatProviderDisplayName(item.name, t);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  const dups = new Set<string>();
  for (const [label, n] of counts.entries()) {
    if (n > 1) dups.add(label);
  }
  return dups;
}

export function providerRailGroups(
  filteredSections: WorkspaceSections,
  signInOnly: { item: WorkspaceItem; group: string } | undefined,
  search: string,
  railFocusName: string | null,
  selectedName: string | null,
  t: TFn,
) {
  const railGroups: RailGroup[] = [
    { id: "ready", label: t("pws.status.ready"), count: filteredSections.ready.length, ariaLabel: t("pws.groupReady", { count: filteredSections.ready.length }), items: filteredSections.ready },
    { id: "needs-setup", label: t("pws.status.needsSetup"), count: filteredSections.needsSetup.length, ariaLabel: t("pws.groupNeedsSetup", { count: filteredSections.needsSetup.length }), items: filteredSections.needsSetup },
    { id: "unverified", label: t("pws.vertexUnverified"), count: filteredSections.unverified.length, ariaLabel: `${t("pws.vertexUnverified")} (${filteredSections.unverified.length})`, items: filteredSections.unverified },
    { id: "disabled", label: t("prov.disabledBadge"), count: filteredSections.disabled.length, ariaLabel: t("pws.groupDisabled", { count: filteredSections.disabled.length }), items: filteredSections.disabled },
  ];
  const railQuery = search.trim().toLowerCase();
  const signInOnlyRow = signInOnly && (!railQuery || signInOnly.item.name.includes(railQuery)
    || formatProviderDisplayName(signInOnly.item.name, t).toLowerCase().includes(railQuery)) ? signInOnly : undefined;
  if (signInOnlyRow) {
    railGroups.push({ id: "sign-in", label: signInOnlyRow.group, ariaLabel: signInOnlyRow.group, items: [signInOnlyRow.item] });
  }
  const visibleRailNames = railGroups.flatMap(group => group.items.map(item => item.name));
  const railTabbableName = railFocusName && visibleRailNames.includes(railFocusName)
    ? railFocusName
    : selectedName && visibleRailNames.includes(selectedName)
      ? selectedName
      : visibleRailNames[0] ?? null;

  return { railGroups, railTabbableName };
}
