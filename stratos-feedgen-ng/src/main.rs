use std::{
    future::Future,
    sync::{Arc, Mutex},
};

use stratos_feedgen_ng::{
    actor_stream::{ActorPool, ActorStreamConfig},
    auth::FeedRequestVerifier,
    authority::{AuthorityClient, HttpAuthorityClient, LabelLogClient},
    blob_cache::{BlobCache, BlobCacheSweeper, MAX_CACHE_BYTES},
    blob_service::BlobService,
    blob_upstream::HttpBlobUpstream,
    config::FeedgenConfig,
    credential_issuer::HttpSpaceCredentialIssuer,
    credential_manager::SpaceCredentialManager,
    identity::HttpIdentityKeyResolver,
    label_poller::{
        ACCOUNT_REINSTATEMENT_BUDGET, AccountEnforcement, LabelPoller, LabelScopeSource,
        RecordEnforcement,
    },
    lifecycle::ControlLifecycle,
    membership_reconciler::MembershipReconciler,
    pds_space_scheduler::PdsSpaceScheduler,
    pds_space_sync::{PdsSpaceSynchronizer, PinnedVerifiedReaderSource},
    readiness::FeedReadinessGate,
    retention::RetentionCompactor,
    runtime::open_projection_store,
    server,
    service::ProjectionReader,
    service_stream::{ServiceStream, ServiceStreamConfig},
    space_membership::HttpSpaceMembershipClient,
    telemetry::MetricsRuntime,
    writer_lock::WriterLock,
};

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    let config = FeedgenConfig::from_env()?;
    let writer_lock = match &config.storage {
        stratos_feedgen_ng::config::StorageProfile::Memory => None,
        stratos_feedgen_ng::config::StorageProfile::EncryptedVolume {
            writer_lock_path, ..
        } => Some(WriterLock::acquire(writer_lock_path)?),
    };
    let result = run(config).await;
    if let Some(writer_lock) = writer_lock {
        writer_lock.release()?;
    }
    result
}

async fn run(config: FeedgenConfig) -> Result<(), Box<dyn std::error::Error>> {
    let feeds = FeedgenConfig::load_feed_registry_from_env()?;
    let metrics = MetricsRuntime::initialize(&config.metrics_export)?;
    let shutdown = shutdown_signal()?;
    let projection = ProjectionReader::new(open_projection_store(&config.storage)?);
    let port = std::env::var("FEEDGEN_PORT")
        .ok()
        .and_then(|value| value.parse::<u16>().ok())
        .unwrap_or(3000);
    let address = format!("0.0.0.0:{port}");
    let listener = tokio::net::TcpListener::bind(&address).await?;

    // Feeds remain unavailable until verified reconciliation completes.
    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let lifecycle = Arc::new(
        ControlLifecycle::for_authority_with_telemetry(
            projection,
            Arc::clone(&readiness),
            config.stratos_service_did.clone(),
            metrics.telemetry(),
        )?
        .with_interaction_policy(config.disabled_collections.clone()),
    );
    let resolver = Arc::new(HttpIdentityKeyResolver::new(
        Some(&config.plc_url),
        config.plc_private_cidrs.as_deref(),
    )?);
    let credential_manager = Arc::new(SpaceCredentialManager::new(Arc::new(
        HttpSpaceCredentialIssuer::new(
            &config.stratos_service_url,
            &config.stratos_public_url,
            config.stratos_service_did.clone(),
            config.service_did.clone(),
            config.signing_key.clone(),
        )?,
    )));
    let membership = Arc::new(MembershipReconciler::new(
        Arc::new(HttpSpaceMembershipClient::new(
            &config.stratos_service_url,
            &config.stratos_public_url,
        )?),
        Arc::clone(&credential_manager),
    ));
    let synchronizer = Arc::new(
        PdsSpaceSynchronizer::new(
            Arc::new(PinnedVerifiedReaderSource::new(Arc::clone(&resolver) as _)),
            credential_manager,
        )
        .with_interaction_policy(config.disabled_collections.clone()),
    );
    let blob_cache = Arc::new(Mutex::new(BlobCache::new(
        MAX_CACHE_BYTES,
        std::time::Duration::from_secs(300),
    )?));
    let blob_service = Arc::new(BlobService::new(
        Arc::clone(&blob_cache),
        Arc::new(HttpBlobUpstream::new(
            &config.stratos_service_url,
            config.stratos_service_did.clone(),
            config.service_did.clone(),
            config.signing_key.clone(),
        )?),
        2,
    )?);
    let http_authority = Arc::new(HttpAuthorityClient::new(
        &config.stratos_service_url,
        config.stratos_service_did.clone(),
        config.service_did.clone(),
        config.signing_key.clone(),
    )?);
    let authority: Arc<dyn AuthorityClient> = http_authority.clone();
    let label_log: Arc<dyn LabelLogClient> = http_authority;
    let actors = ActorPool::start_with_telemetry(
        ActorStreamConfig {
            service_url: config.stratos_service_url.clone(),
            service_did: config.stratos_service_did.clone(),
            feedgen_did: config.service_did.clone(),
            signing_key: config.signing_key.clone(),
            retention: config.retention.max_age,
            max_connections: config.actor_max_connections,
        },
        Arc::clone(&lifecycle),
        metrics.telemetry(),
    )?;
    let stream = match ServiceStream::start_with_telemetry(
        ServiceStreamConfig {
            service_url: config.stratos_service_url.clone(),
            service_did: config.stratos_service_did.clone(),
            feedgen_did: config.service_did.clone(),
            signing_key: config.signing_key.clone(),
            reconciliation: Default::default(),
        },
        Arc::clone(&lifecycle),
        Arc::clone(&authority),
        Arc::clone(&actors),
        metrics.telemetry(),
    ) {
        Ok(stream) => stream,
        Err(error) => {
            actors.stop().await;
            return Err(error.into());
        }
    };
    let verifier = FeedRequestVerifier::new(
        config.service_did.clone(),
        [
            "zone.stratos.feedgen.getFeed".to_owned(),
            "zone.stratos.feedgen.getBlob".to_owned(),
            "zone.stratos.feedgen.getPosts".to_owned(),
            "zone.stratos.feedgen.getPostThread".to_owned(),
            "zone.stratos.feedgen.listNotifications".to_owned(),
        ],
        resolver as Arc<dyn stratos_feedgen_ng::auth::IdentityKeyResolver>,
    );
    let compactor =
        match RetentionCompactor::start(Arc::clone(&lifecycle), config.retention.clone()) {
            Ok(compactor) => compactor,
            Err(error) => {
                stream.stop().await;
                return Err(error.into());
            }
        };
    let blob_sweeper = BlobCacheSweeper::start(blob_cache);
    let pds_scheduler = PdsSpaceScheduler::start_with_telemetry(
        Arc::clone(&lifecycle),
        membership,
        synchronizer,
        feeds.list().map(|feed| feed.boundary.clone()),
        config.retention.clone(),
        metrics.telemetry(),
    );
    let label_poller = LabelPoller::start(
        label_log,
        LabelScopeSource {
            authority: Arc::clone(&authority),
            feedgen_did: config.service_did.clone(),
            served_boundaries: feeds.list().map(|feed| feed.boundary.clone()).collect(),
        },
        AccountEnforcement {
            actors: Arc::clone(&actors),
            authority: Arc::clone(&authority),
            reinstatement_budget: ACCOUNT_REINSTATEMENT_BUDGET,
        },
        RecordEnforcement {
            blobs: Arc::clone(&blob_service),
        },
        Arc::clone(&lifecycle),
        metrics.telemetry(),
    );
    let result = axum::serve(
        listener,
        server::router_with_feed_with_pds_space_sync(
            config,
            feeds,
            readiness,
            server::FeedRuntime {
                lifecycle,
                verifier,
                authority,
                pds_space_sync: pds_scheduler.status(),
                blobs: blob_service,
                telemetry: metrics.telemetry(),
            },
        ),
    )
    .with_graceful_shutdown(shutdown)
    .await;
    pds_scheduler.stop().await;
    label_poller.stop().await;
    blob_sweeper.stop().await;
    compactor.stop().await;
    stream.stop().await;
    let _ = tokio::task::spawn_blocking(move || metrics.shutdown()).await;
    result?;
    Ok(())
}

#[cfg(unix)]
fn shutdown_signal() -> std::io::Result<impl Future<Output = ()>> {
    use tokio::signal::unix::{SignalKind, signal};

    let mut interrupt = signal(SignalKind::interrupt())?;
    let mut terminate = signal(SignalKind::terminate())?;
    Ok(async move {
        wait_for_shutdown(
            async move {
                let _ = interrupt.recv().await;
            },
            async move {
                let _ = terminate.recv().await;
            },
        )
        .await;
    })
}

#[cfg(not(unix))]
fn shutdown_signal() -> std::io::Result<impl Future<Output = ()>> {
    Ok(async {
        // Platforms without synchronous signal registration fail closed if Ctrl-C setup fails.
        match tokio::signal::ctrl_c().await {
            Ok(()) | Err(_) => {}
        }
    })
}

async fn wait_for_shutdown(
    interrupt: impl Future<Output = ()>,
    terminate: impl Future<Output = ()>,
) {
    tokio::select! {
        _ = interrupt => {}
        _ = terminate => {}
    }
}

#[cfg(test)]
mod tests {
    use tokio::{sync::oneshot, time::timeout};

    use super::wait_for_shutdown;

    #[tokio::test]
    async fn shutdown_wait_completes_for_interrupt() {
        let (interrupt_sent, interrupt_received) = oneshot::channel();
        let completed = tokio::spawn(wait_for_shutdown(
            async move {
                let _ = interrupt_received.await;
            },
            std::future::pending(),
        ));
        interrupt_sent.send(()).unwrap();
        timeout(std::time::Duration::from_millis(100), completed)
            .await
            .unwrap()
            .unwrap();
    }

    #[tokio::test]
    async fn shutdown_wait_completes_for_termination() {
        let (termination_sent, termination_received) = oneshot::channel();
        let completed = tokio::spawn(wait_for_shutdown(std::future::pending(), async move {
            let _ = termination_received.await;
        }));
        termination_sent.send(()).unwrap();
        timeout(std::time::Duration::from_millis(100), completed)
            .await
            .unwrap()
            .unwrap();
    }
}
