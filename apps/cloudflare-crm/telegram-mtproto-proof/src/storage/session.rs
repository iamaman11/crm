use super::{ProofScope, Store, StoreError};
use crate::{NativeTransport, ProviderError};
use grammers_session::{
    BoxFuture, Session,
    types::{DcOption, PeerId, PeerInfo, UpdateState, UpdatesState},
};
use std::sync::Arc;
use zeroize::Zeroize;

pub struct ProofSession(pub(super) Arc<Store>);

pub(super) fn is_allowed_dc_option(dc: &DcOption) -> bool {
    crate::is_allowed_telegram_dc(std::net::IpAddr::V4(*dc.ipv4.ip()), dc.ipv4.port())
        && crate::is_allowed_telegram_dc(std::net::IpAddr::V6(*dc.ipv6.ip()), dc.ipv6.port())
}

pub(super) fn is_scoped_peer(telegram_user_id: Option<i64>, peer: &PeerInfo) -> bool {
    let Some(telegram_user_id) = telegram_user_id else {
        return false;
    };
    match peer {
        PeerInfo::User {
            id, bot, is_self, ..
        } => {
            *bot != Some(true)
                && ((*id == telegram_user_id && *is_self != Some(false))
                    || (*id != telegram_user_id && *is_self != Some(true)))
        }
        _ => false,
    }
}

impl ProofSession {
    pub fn scope(&self) -> ProofScope {
        self.0.scope
    }

    pub(super) fn telegram_user_id(&self) -> Result<Option<i64>, StoreError> {
        self.0.read(|snapshot| Ok(snapshot.telegram_user_id))
    }

    pub(super) fn bind_telegram_identity(&self, telegram_user_id: i64) -> Result<(), StoreError> {
        self.0.bind_telegram_identity(telegram_user_id)
    }

    pub(super) fn begin_revocation(&self) -> Result<(), StoreError> {
        self.0.change(|snapshot| {
            if snapshot.revocation_pending {
                return Err(StoreError::RevocationPending);
            }
            snapshot.revocation_pending = true;
            Ok(())
        })
    }

    /// Retains encrypted evidence, but removes the provider credentials.
    pub(super) fn invalidate(&self) -> Result<(), StoreError> {
        self.0.change(|snapshot| {
            snapshot.clear_credentials();
            snapshot.revoked = true;
            snapshot.revocation_pending = false;
            Ok(())
        })
    }
}

impl crate::auth::IdentitySession for ProofSession {
    fn bind_telegram_identity(&self, telegram_user_id: i64) -> Result<(), ProviderError> {
        ProofSession::bind_telegram_identity(self, telegram_user_id).map_err(|error| match error {
            StoreError::InvalidScope => ProviderError::IdentityMismatch,
            _ => ProviderError::SessionStorage,
        })
    }
}

// Only an exact provider invalidation is equivalent to successful logout,
// and only after the encrypted local credentials have been invalidated.
fn confirmed_retirement(provider: Result<(), ProviderError>) -> Result<(), ProviderError> {
    match provider {
        Ok(()) | Err(ProviderError::ReauthRequired) => Ok(()),
        Err(error) => Err(error),
    }
}

impl NativeTransport<ProofSession> {
    /// A possibly accepted logout must not leave the local session usable.
    /// Preserve the provider error, and separately require durable invalidation.
    pub(crate) async fn revoke(&mut self) -> Result<(), ProviderError> {
        if self.phase == crate::auth::Phase::ReauthRequired {
            // Telegram has already invalidated authorization. No additional
            // logout RPC is necessary; retire the encrypted local credentials.
            self.disconnect();
            self.session
                .invalidate()
                .map_err(|_| ProviderError::SessionStorage)?;
            self.phase = crate::auth::Phase::Revoked;
            return Ok(());
        }
        if self.phase != crate::auth::Phase::Verified {
            return Err(ProviderError::InvalidTransition);
        }
        // Commit the barrier before the RPC. A crash or uncertain provider
        // response must never make this generation restorable.
        self.session
            .begin_revocation()
            .map_err(|_| ProviderError::SessionStorage)?;
        let provider = self.revoke_provider().await;
        self.disconnect();
        self.session
            .invalidate()
            .map_err(|_| ProviderError::SessionStorage)?;
        let result = confirmed_retirement(provider);
        if result.is_ok() {
            self.phase = crate::auth::Phase::Revoked;
        }
        result
    }
}

impl Session for ProofSession {
    type Error = StoreError;

    fn home_dc_id(&self) -> Result<i32, Self::Error> {
        self.0.read(|snapshot| Ok(snapshot.home_dc))
    }

    fn set_home_dc_id(&self, dc_id: i32) -> BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move {
            self.0.change(|snapshot| {
                if !snapshot.dc_options.contains_key(&dc_id) {
                    return Err(StoreError::InvalidState);
                }
                snapshot.home_dc = dc_id;
                Ok(())
            })
        })
    }

    fn dc_option(&self, dc_id: i32) -> Result<Option<DcOption>, Self::Error> {
        self.0
            .read(|snapshot| Ok(snapshot.dc_options.get(&dc_id).cloned()))
    }

    fn set_dc_option(&self, dc: &DcOption) -> BoxFuture<'_, Result<(), Self::Error>> {
        let dc = dc.clone();
        Box::pin(async move {
            self.0.change(|snapshot| {
                if dc.id <= 0 || !is_allowed_dc_option(&dc) {
                    return Err(StoreError::InvalidState);
                }
                if snapshot
                    .dc_options
                    .get(&dc.id)
                    .is_some_and(|old| old.auth_key.is_some() && dc.auth_key.is_none())
                {
                    return Err(StoreError::InvalidState);
                }
                if let Some(mut old) = snapshot.dc_options.insert(dc.id, dc) {
                    if let Some(key) = old.auth_key.as_mut() {
                        key.zeroize();
                    }
                }
                Ok(())
            })
        })
    }

    fn peer(&self, peer: PeerId) -> BoxFuture<'_, Result<Option<PeerInfo>, Self::Error>> {
        Box::pin(async move {
            self.0.read(|snapshot| {
                Ok(snapshot
                    .peers
                    .iter()
                    .find(|cached| {
                        if peer == PeerId::self_user() {
                            matches!(
                                cached,
                                PeerInfo::User {
                                    is_self: Some(true),
                                    ..
                                }
                            )
                        } else {
                            cached.id() == peer
                        }
                    })
                    .cloned())
            })
        })
    }

    fn cache_peer(&self, peer: PeerInfo) -> BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move {
            let telegram_user_id = self.0.read(|snapshot| Ok(snapshot.telegram_user_id))?;
            if matches!(&peer, PeerInfo::User { id, is_self: Some(true), .. } if telegram_user_id != Some(*id))
            {
                return Err(StoreError::InvalidScope);
            }
            if !is_scoped_peer(telegram_user_id, &peer) {
                // Out-of-scope peer metadata is deliberately not retained.
                return self.0.read(|_| Ok(()));
            }
            self.0.change(|snapshot| {
                if let Some(cached) = snapshot.peers.iter_mut().find(|p| p.id() == peer.id()) {
                    if !cached.extend_info(&peer) {
                        return Err(StoreError::InvalidState);
                    }
                } else {
                    if snapshot.peers.len() >= super::MAX_CACHED_PEERS {
                        return Err(StoreError::Capacity);
                    }
                    snapshot.peers.push(peer);
                }
                Ok(())
            })
        })
    }

    fn updates_state(&self) -> BoxFuture<'_, Result<UpdatesState, Self::Error>> {
        Box::pin(async move { self.0.read(|snapshot| Ok(snapshot.library_updates.clone())) })
    }

    fn set_update_state(&self, update: UpdateState) -> BoxFuture<'_, Result<(), Self::Error>> {
        Box::pin(async move {
            // This state is solely for the library's login/session machinery.
            // Only RecoveryJournal can advance the proof's authoritative cursor.
            self.0.change(|snapshot| {
                let state = &mut snapshot.library_updates;
                match update {
                    UpdateState::All(mut updates) => {
                        updates.channels.clear();
                        *state = updates;
                    }
                    UpdateState::Primary { pts, date, seq } => {
                        state.pts = pts;
                        state.date = date;
                        state.seq = seq;
                    }
                    UpdateState::Secondary { qts } => state.qts = qts,
                    UpdateState::Channel { .. } => return Err(StoreError::InvalidScope),
                }
                Ok(())
            })
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn exact_provider_invalidation_completes_retirement_but_uncertainty_does_not() {
        assert_eq!(confirmed_retirement(Ok(())), Ok(()));
        assert_eq!(
            confirmed_retirement(Err(ProviderError::ReauthRequired)),
            Ok(())
        );
        assert_eq!(
            confirmed_retirement(Err(ProviderError::RevocationUnconfirmed)),
            Err(ProviderError::RevocationUnconfirmed)
        );
        assert_eq!(
            confirmed_retirement(Err(ProviderError::SessionStorage)),
            Err(ProviderError::SessionStorage)
        );
    }
    use crate::{ProofStore, RecoveryCheckpoint, RecoveryJournal};
    use std::net::SocketAddrV4;
    use zeroize::Zeroizing;

    #[tokio::test]
    async fn dc_option_updates_cannot_expand_the_tcp_egress_allowlist() {
        let directory = super::super::tests::private_directory();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let (session, _journal) =
            ProofStore::create(directory.path(), scope, Zeroizing::new([9; 32]))
                .unwrap()
                .into_parts();
        let dc_id = session.home_dc_id().unwrap();
        let original = session.dc_option(dc_id).unwrap().unwrap();
        let mut changed = original.clone();
        changed.ipv4 = "1.1.1.1:443".parse().unwrap();
        assert!(session.set_dc_option(&changed).await.is_err());
        let current = session.dc_option(dc_id).unwrap().unwrap();
        assert_eq!(current.ipv4, original.ipv4);

        let mut changed_port = original.clone();
        changed_port.ipv4 = SocketAddrV4::new(*original.ipv4.ip(), 80);
        assert!(session.set_dc_option(&changed_port).await.is_err());
    }

    #[test]
    fn crash_after_revocation_barrier_blocks_restore() {
        let directory = super::super::tests::private_directory();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let key = || Zeroizing::new([9; 32]);
        let (session, journal) = ProofStore::create(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        session.begin_revocation().unwrap();
        assert!(journal.checkpoint(10).is_err());
        drop(session);
        drop(journal);
        assert!(matches!(
            ProofStore::restore(directory.path(), scope, key()),
            Err(StoreError::RevocationPending)
        ));
    }

    #[test]
    fn restore_keeps_dc_key_and_multiple_private_peers_but_not_groups_or_authoritative_cursor() {
        let directory = super::super::tests::private_directory();
        let scope = ProofScope::new(10, 1, 1).unwrap();
        let key = || Zeroizing::new([9; 32]);
        let rt = tokio::runtime::Builder::new_current_thread()
            .build()
            .unwrap();
        let (session, journal) = ProofStore::create(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        let dc_id = session.home_dc_id().unwrap();
        let mut dc = session.dc_option(dc_id).unwrap().unwrap();
        dc.auth_key = Some([42; 256]);
        rt.block_on(async {
            session.set_dc_option(&dc).await.unwrap();
            session
                .cache_peer(PeerInfo::User {
                    id: 20,
                    auth: Some(grammers_session::types::PeerAuth::from_hash(123)),
                    bot: Some(false),
                    is_self: Some(false),
                })
                .await
                .unwrap();
            session
                .cache_peer(PeerInfo::User {
                    id: 21,
                    auth: Some(grammers_session::types::PeerAuth::from_hash(456)),
                    bot: Some(false),
                    is_self: Some(false),
                })
                .await
                .unwrap();
            session
                .cache_peer(PeerInfo::Chat { id: 555 })
                .await
                .unwrap();
            session
                .set_update_state(UpdateState::Primary {
                    pts: 100,
                    date: 200,
                    seq: 3,
                })
                .await
                .unwrap();
        });
        assert_eq!(journal.checkpoint(10).unwrap(), RecoveryCheckpoint::Absent);
        drop(session);
        drop(journal);
        let (session, journal) = ProofStore::restore(directory.path(), scope, key())
            .unwrap()
            .into_parts();
        assert_eq!(session.home_dc_id().unwrap(), dc_id);
        assert_eq!(
            session.dc_option(dc_id).unwrap().unwrap().auth_key,
            Some([42; 256])
        );
        rt.block_on(async {
            assert!(
                session
                    .peer(PeerId::user(20).unwrap())
                    .await
                    .unwrap()
                    .is_some()
            );
            assert!(
                session
                    .peer(PeerId::user(21).unwrap())
                    .await
                    .unwrap()
                    .is_some()
            );
            assert!(
                session
                    .peer(PeerId::chat(555).unwrap())
                    .await
                    .unwrap()
                    .is_none()
            );
        });
        assert_eq!(journal.checkpoint(10).unwrap(), RecoveryCheckpoint::Absent);
        session.invalidate().unwrap();
        assert!(matches!(session.home_dc_id(), Err(StoreError::Revoked)));
        drop(session);
        drop(journal);
        assert!(matches!(
            ProofStore::restore(directory.path(), scope, key()),
            Err(StoreError::Revoked)
        ));
    }
}
