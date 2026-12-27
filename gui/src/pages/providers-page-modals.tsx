import { useEffect, useRef, type RefObject } from "react";
import AddProviderModal from "../components/AddProviderModal";
import ProviderModelsNotice, { type ProviderModelsNoticeProps } from "../components/ProviderModelsNotice";
import AddCodexAccountModal from "../components/AddCodexAccountModal";
import KiroDeviceLoginDialog from "../components/KiroDeviceLoginDialog";
import type { KiroFinalOutcome } from "../kiro-device-login-finalizer";
import OAuthTosWarningModal from "../components/OAuthTosWarningModal";
import { RemoveConfirmDialog, UnsavedLeaveDialog } from "../components/provider-workspace/ProviderDialogs";
import type { AddProviderIntent } from "../components/provider-workspace/ProviderWorkspaceShell";
import type { AccountLoginRow, AccountLoginStatus } from "../components/provider-catalog/ProviderCatalog";
import type { CatalogLoginHint } from "../components/provider-catalog/login-hint-visibility";
import type { ProvidersConfig } from "./providers-shared";
import { oauthLabel } from "./providers-shared";
import type { CodexAccountMutationCompletion } from "../codex-account-mutation";
import type { OAuthLoginCaptureOwner } from "../components/use-add-provider-oauth";

export function ProvidersPageModals({
  apiBase,
  targetKey,
  config,
  adding,
  modelsNotice,
  addIntent,
  busy,
  addModalAccountRows,
  accountLoginStatus,
  accountLoginHint,
  accountLoginCaptures,
  removeConfirmName,
  removeDefaultProvider,
  codexLoginOpen,
  kiroLogin,
  kiroLoginTriggerRef,
  jsonLeaveOpen,
  jsonSaving,
  oauthTosPending,
  onCloseAdd,
  onAdded,
  onAccountLogin,
  onAccountCancelLogin,
  onAccountLogout,
  onAccountManage,
  onOpenAdd,
  onCloseCodexLogin,
  onCloseKiroLogin,
  onKiroCli,
  onKiroSettled,
  onCodexAdded,
  onCancelRemove,
  onConfirmRemove,
  onCancelJsonLeave,
  onDiscardJson,
  onSaveJson,
  onCancelOauthTos,
  onContinueOauthTos,
}: {
  apiBase: string;
  targetKey?: string;
  config: ProvidersConfig;
  adding: boolean;
  modelsNotice?: ProviderModelsNoticeProps | null;
  addIntent: AddProviderIntent | null;
  busy: string | null;
  addModalAccountRows: AccountLoginRow[];
  accountLoginStatus: Record<string, AccountLoginStatus>;
  accountLoginHint?: CatalogLoginHint | null;
  accountLoginCaptures?: OAuthLoginCaptureOwner;
  removeConfirmName: string | null;
  removeDefaultProvider: string | null;
  codexLoginOpen: boolean;
  kiroLogin: { addAccount: boolean } | null;
  kiroLoginTriggerRef: RefObject<HTMLButtonElement | null>;
  jsonLeaveOpen?: boolean;
  jsonSaving?: boolean;
  oauthTosPending: { provider: string; addAccount: boolean } | null;
  onCloseAdd: () => void;
  onAdded: (name: string) => void;
  onAccountLogin: (provider: string, addAccount?: boolean) => void;
  onAccountCancelLogin: (provider: string) => void;
  onAccountLogout: (provider: string) => void;
  onAccountManage?: (provider: string) => void;
  onOpenAdd: () => void;
  onCloseCodexLogin: () => void;
  onCloseKiroLogin: () => void;
  onKiroCli: (addAccount: boolean) => void;
  onKiroSettled?: (provider: string, outcome: KiroFinalOutcome) => void;
  onCodexAdded: (completion: CodexAccountMutationCompletion) => void;
  onCancelRemove: () => void;
  onConfirmRemove: () => void;
  onCancelJsonLeave?: () => void;
  onDiscardJson?: () => void;
  onSaveJson?: () => void;
  onCancelOauthTos: () => void;
  onContinueOauthTos: () => void;
}) {
  // The Codex login modal belongs to the logical target that opened it. A relay keeps
  // the same apiBase across a re-pair, so close it on a target change instead of leaving
  // A's flow on screen under B. The page closes the Kiro chooser itself (Providers.tsx).
  const codexIdentity = targetKey ?? apiBase;
  const codexFrameIdentityRef = useRef(codexIdentity);
  useEffect(() => {
    if (codexFrameIdentityRef.current === codexIdentity) return;
    codexFrameIdentityRef.current = codexIdentity;
    onCloseCodexLogin();
  }, [codexIdentity, onCloseCodexLogin]);
  return (
    <>
      {modelsNotice && <ProviderModelsNotice {...modelsNotice} />}
      {adding && (
        <AddProviderModal
          apiBase={apiBase}
          targetKey={targetKey}
          existingNames={Object.keys(config.providers)}
          existingProviders={config.providers}
          initialTier={addIntent?.tier}
          initialCustom={addIntent?.custom}
          onClose={onCloseAdd}
          onAdded={onAdded}
          accountRows={addModalAccountRows}
          accountStatus={accountLoginStatus}
          accountBusy={busy}
          accountLoginHint={accountLoginHint ?? null}
          accountLoginCaptures={accountLoginCaptures}
          onAccountLogin={onAccountLogin}
          onAccountCancelLogin={onAccountCancelLogin}
          onAccountLogout={onAccountLogout}
          onAccountManage={onAccountManage}
          onOpen={onOpenAdd}
          // Every dialog this page renders below opens above Add Provider; one Escape closes one layer (#8849).
          stackedOverlayOpen={oauthTosPending !== null || codexLoginOpen || kiroLogin !== null || removeConfirmName !== null || jsonLeaveOpen === true}
        />
      )}
      {codexLoginOpen && (
        <AddCodexAccountModal
          apiBase={apiBase}
          targetKey={targetKey}
          onClose={onCloseCodexLogin}
          onAdded={onCodexAdded}
        />
      )}
      {kiroLogin && (
        <KiroDeviceLoginDialog
          apiBase={apiBase}
          targetKey={targetKey}
          triggerRef={kiroLoginTriggerRef}
          addAccount={kiroLogin.addAccount}
          busy={busy === "kiro"}
          onClose={onCloseKiroLogin}
          onCli={onKiroCli}
          onSettled={onKiroSettled}
        />
      )}
      {removeConfirmName && (
        <RemoveConfirmDialog
          providerName={removeConfirmName}
          defaultProviderName={removeDefaultProvider}
          onCancel={onCancelRemove}
          onConfirm={onConfirmRemove}
        />
      )}
      {jsonLeaveOpen && onCancelJsonLeave && onDiscardJson && onSaveJson && (
        <UnsavedLeaveDialog
          saving={jsonSaving ?? false}
          onCancel={onCancelJsonLeave}
          onDiscard={onDiscardJson}
          onSave={onSaveJson}
        />
      )}
      {oauthTosPending && (
        <OAuthTosWarningModal
          key={`${oauthTosPending.provider}:${oauthTosPending.addAccount ? "add" : "login"}`}
          providerId={oauthTosPending.provider}
          providerLabel={oauthLabel(oauthTosPending.provider)}
          onCancel={onCancelOauthTos}
          onContinue={onContinueOauthTos}
        />
      )}
    </>
  );
}
