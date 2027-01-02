//! OCP1 OAuth token refresh coordinator: single-flight coalescing, WAL zero-retransmit
//! state machine, and generation-fenced concurrent relogin preservation.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use tokio::sync::Notify;

use crate::security::generate_uuid_v4;

use super::store::same_login_generation;
pub use super::store::{
    AccountPoolStore, AccountRecord, AccountSlotKey, CasCommitOutcome, GrantWalRecord,
    GrantWalStore,
};
use super::transport::{BoxFuture, OAuthHttpTransport};
use super::{
    ExchangeFailureKind, OAuthCredentials, OAuthProviderId, OmittedRefreshPolicy,
    ProviderRefreshPolicy, RefreshError, RotatedCallback, RotatedTokenNotice,
    credential_grant_hash,
};

pub const MAX_IN_FLIGHT_REFRESHES: usize = 32;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RefreshOutcome {
    Refreshed(AccountRecord),
    Coalesced(AccountRecord),
    SupersededByRelogin(AccountRecord),
}

struct InFlightEntry {
    notify: Notify,
    result: Mutex<Option<Result<RefreshOutcome, RefreshError>>>,
}

impl InFlightEntry {
    fn new() -> Self {
        Self {
            notify: Notify::new(),
            result: Mutex::new(None),
        }
    }

    fn finish(&self, outcome: Result<RefreshOutcome, RefreshError>) {
        let mut slot = self.result.lock().unwrap_or_else(|e| e.into_inner());
        *slot = Some(outcome);
        drop(slot);
        self.notify.notify_waiters();
    }

    async fn wait(&self) -> Result<RefreshOutcome, RefreshError> {
        loop {
            let notified = self.notify.notified();
            if let Some(res) = self
                .result
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clone()
            {
                return res;
            }
            notified.await;
        }
    }
}

struct FlightGuard<'a> {
    flights: &'a Mutex<HashMap<AccountSlotKey, Arc<InFlightEntry>>>,
    key: AccountSlotKey,
    flight: Arc<InFlightEntry>,
    provider: OAuthProviderId,
    settled: bool,
}

impl Drop for FlightGuard<'_> {
    fn drop(&mut self) {
        if !self.settled {
            let mut map = self.flights.lock().unwrap_or_else(|e| e.into_inner());
            map.remove(&self.key);
            drop(map);
            self.flight.finish(Err(RefreshError::Cancelled {
                provider: self.provider,
            }));
        }
    }
}

/// Coordinates single-flight, WAL-protected, generation-fenced OAuth refreshes
/// across all accounts without acquiring unrelated config locks.
pub struct RefreshCoordinator {
    store: Arc<AccountPoolStore>,
    wal: Arc<GrantWalStore>,
    transport: Arc<dyn OAuthHttpTransport>,
    flights: Mutex<HashMap<AccountSlotKey, Arc<InFlightEntry>>>,
}

impl RefreshCoordinator {
    pub fn new(
        store: Arc<AccountPoolStore>,
        wal: Arc<GrantWalStore>,
        transport: Arc<dyn OAuthHttpTransport>,
    ) -> Self {
        Self {
            store,
            wal,
            transport,
            flights: Mutex::new(HashMap::new()),
        }
    }

    pub fn store(&self) -> &Arc<AccountPoolStore> {
        &self.store
    }

    pub fn wal(&self) -> &Arc<GrantWalStore> {
        &self.wal
    }

    pub fn transport(&self) -> &Arc<dyn OAuthHttpTransport> {
        &self.transport
    }

    /// Execute a single-flight, WAL-protected, generation-fenced refresh for `(provider, account_id)`.
    pub async fn refresh_account<F>(
        &self,
        provider: OAuthProviderId,
        account_id: &str,
        now_ms: u64,
        execute: F,
    ) -> Result<RefreshOutcome, RefreshError>
    where
        F: for<'a> FnOnce(
            &'a AccountRecord,
            &'a dyn OAuthHttpTransport,
            RotatedCallback<'a>,
        ) -> BoxFuture<'a, Result<OAuthCredentials, RefreshError>>,
    {
        let key = AccountSlotKey::new(provider, account_id.to_owned());

        let (flight, is_leader) = {
            let mut flights = self.flights.lock().unwrap_or_else(|e| e.into_inner());
            if let Some(existing) = flights.get(&key) {
                (Arc::clone(existing), false)
            } else if flights.len() >= MAX_IN_FLIGHT_REFRESHES {
                return Err(RefreshError::FlightBusy { provider });
            } else {
                let created = Arc::new(InFlightEntry::new());
                flights.insert(key.clone(), Arc::clone(&created));
                (created, true)
            }
        };

        if !is_leader {
            return match flight.wait().await {
                Ok(RefreshOutcome::Refreshed(rec)) => Ok(RefreshOutcome::Coalesced(rec)),
                other => other,
            };
        }

        let mut guard = FlightGuard {
            flights: &self.flights,
            key: key.clone(),
            flight: Arc::clone(&flight),
            provider,
            settled: false,
        };

        let outcome = self
            .run_leader_refresh(&key, provider, now_ms, execute)
            .await;

        {
            let mut flights = self.flights.lock().unwrap_or_else(|e| e.into_inner());
            flights.remove(&key);
        }
        guard.settled = true;
        flight.finish(outcome.clone());
        outcome
    }

    async fn run_leader_refresh<F>(
        &self,
        key: &AccountSlotKey,
        provider: OAuthProviderId,
        now_ms: u64,
        execute: F,
    ) -> Result<RefreshOutcome, RefreshError>
    where
        F: for<'a> FnOnce(
            &'a AccountRecord,
            &'a dyn OAuthHttpTransport,
            RotatedCallback<'a>,
        ) -> BoxFuture<'a, Result<OAuthCredentials, RefreshError>>,
    {
        let policy = provider.policy();
        let snapshot = self
            .store
            .get(key)
            .ok_or(RefreshError::AccountUnavailable {
                provider,
                reason: "account not found",
            })?;
        if snapshot.paused {
            return Err(RefreshError::AccountUnavailable {
                provider,
                reason: "account paused",
            });
        }
        if snapshot.credential.refresh.is_empty() {
            return Err(RefreshError::AccountUnavailable {
                provider,
                reason: "missing refresh token",
            });
        }

        let grant = credential_grant_hash(policy.issuer, &snapshot.credential.refresh);
        let attempt_id = generate_uuid_v4().map_err(|_| RefreshError::NotSent {
            provider,
            reason: "CSPRNG failure generating attempt id",
        })?;

        if let Err(reason) =
            self.wal
                .begin_dispatch(policy.issuer, &grant, attempt_id.clone(), now_ms)
        {
            return Err(RefreshError::GrantHeld { provider, reason });
        }

        if let Some(latest) = self.store.get(key) {
            if !same_login_generation(&latest, &snapshot) {
                self.wal.delete_record(&grant);
                return Ok(RefreshOutcome::SupersededByRelogin(latest));
            }
        } else {
            self.wal.delete_record(&grant);
            return Err(RefreshError::AccountUnavailable {
                provider,
                reason: "account removed before dispatch",
            });
        }

        let rotated_recorded = Arc::new(Mutex::new(false));
        let rotated_flag = Arc::clone(&rotated_recorded);
        let wal_for_cb = Arc::clone(&self.wal);
        let grant_for_cb = grant.clone();
        let attempt_for_cb = attempt_id.clone();

        let on_rotated: RotatedCallback<'_> = Box::new(move |notice: RotatedTokenNotice| {
            wal_for_cb
                .record_rotated(policy.issuer, &grant_for_cb, &attempt_for_cb, notice)
                .map_err(|reason| RefreshError::Ambiguous {
                    provider,
                    status: None,
                    reason,
                })?;
            *rotated_flag.lock().unwrap_or_else(|e| e.into_inner()) = true;
            Ok(())
        });

        let result = execute(&snapshot, self.transport.as_ref(), on_rotated).await;
        let saw_rotation = *rotated_recorded.lock().unwrap_or_else(|e| e.into_inner());

        match result {
            Ok(fresh) => {
                if policy.omitted_refresh == OmittedRefreshPolicy::Rejected
                    && (fresh.refresh.is_empty() || fresh.refresh == snapshot.credential.refresh)
                {
                    self.wal
                        .mark_unknown_and_retire(policy.issuer, &grant, &attempt_id);
                    self.store.mark_needs_reauth_cas(key, &snapshot);
                    return Err(RefreshError::EndpointRejected {
                        provider,
                        status: 200,
                        oauth_error: Some("refresh_token_reused".to_owned()),
                        terminal: true,
                        refresh_attention: false,
                    });
                }

                if !saw_rotation {
                    let _ = self.wal.record_rotated(
                        policy.issuer,
                        &grant,
                        &attempt_id,
                        RotatedTokenNotice {
                            refresh_token: fresh.refresh.clone(),
                            needs_login: false,
                            unverified: false,
                        },
                    );
                }

                match self.store.commit_refresh_cas(key, &snapshot, fresh, now_ms) {
                    CasCommitOutcome::Committed(updated) => {
                        self.wal.delete_record(&grant);
                        Ok(RefreshOutcome::Refreshed(updated))
                    }
                    CasCommitOutcome::Superseded(current) => {
                        self.wal.delete_record(&grant);
                        Ok(RefreshOutcome::SupersededByRelogin(current))
                    }
                    CasCommitOutcome::RemovedOrPaused => {
                        self.wal.delete_record(&grant);
                        Err(RefreshError::AccountUnavailable {
                            provider,
                            reason: "account removed or paused during refresh",
                        })
                    }
                }
            }
            Err(err) => {
                self.settle_failed_exchange(
                    key,
                    &snapshot,
                    policy,
                    &grant,
                    &attempt_id,
                    saw_rotation,
                    &err,
                );
                Err(err)
            }
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn settle_failed_exchange(
        &self,
        key: &AccountSlotKey,
        snapshot: &AccountRecord,
        policy: ProviderRefreshPolicy,
        grant: &str,
        attempt_id: &str,
        saw_rotation: bool,
        err: &RefreshError,
    ) {
        if saw_rotation {
            if !self.wal.is_retired(grant) {
                self.wal
                    .mark_unknown_and_retire(policy.issuer, grant, attempt_id);
            }
            if err.is_terminal(policy) {
                self.store.mark_needs_reauth_cas(key, snapshot);
            }
            return;
        }

        match err.classify(policy) {
            ExchangeFailureKind::NotSent => {
                self.wal.delete_record(grant);
            }
            ExchangeFailureKind::Uncertain => {
                self.wal
                    .mark_unknown_and_retire(policy.issuer, grant, attempt_id);
            }
            ExchangeFailureKind::Refused { terminal: true } => {
                self.store.mark_needs_reauth_cas(key, snapshot);
                self.wal.retire_grant(grant, None);
                self.wal.delete_record(grant);
            }
            ExchangeFailureKind::Refused { terminal: false } => {
                if matches!(
                    err,
                    RefreshError::EndpointRejected {
                        refresh_attention: true,
                        ..
                    }
                ) {
                    self.store.mark_refresh_attention_cas(key, snapshot);
                }
                self.wal.delete_record(grant);
            }
        }
    }
}
