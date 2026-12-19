use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicUsize, Ordering},
    },
    time::Duration,
};

use async_trait::async_trait;
use axum::{
    body::Body,
    http::{Request, StatusCode},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use cid::Cid;
use http_body_util::BodyExt;
use p256::ecdsa::{SigningKey, signature::Signer};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use tower::ServiceExt;

use crate::{
    auth::{FeedRequestVerifier, IdentityKeyResolver, IdentityResolutionError},
    authority::{AuthorityClient, AuthorityError, EnrollmentResolution},
    blob_cache::BlobCache,
    blob_service::BlobService,
    blob_upstream::{BlobUpstream, BlobUpstreamError},
    config::{FeedgenConfig, ProjectionRetention, StorageProfile},
    feeds::{FeedDescription, FeedRegistry},
    lifecycle::ControlLifecycle,
    readiness::FeedReadinessGate,
    service::ProjectionReader,
    service_auth::ServiceSigningKey,
    store::{ActorPage, EncryptedStore, ProjectionPost, StorageKey},
    telemetry::FeedTelemetry,
};

use super::{
    FeedServerState, ServerState, blob_mime, ensure_viewer_authorization, feed_error, router,
    router_with_feed_with_request_limit,
};

struct StaticAuthority(AtomicUsize);

#[async_trait]
impl AuthorityClient for StaticAuthority {
    async fn resolve_enrollment(
        &self,
        did: &str,
        _now: u64,
    ) -> Result<EnrollmentResolution, AuthorityError> {
        self.0.fetch_add(1, Ordering::SeqCst);
        Ok(EnrollmentResolution {
            did: did.to_owned(),
            enrolled: true,
            boundaries: vec!["did:web:stratos.example.test/bebop".to_owned()],
        })
    }
}

struct PanicAuthority;

#[async_trait]
impl AuthorityClient for PanicAuthority {
    async fn resolve_enrollment(
        &self,
        _: &str,
        _: u64,
    ) -> Result<EnrollmentResolution, AuthorityError> {
        panic!("a full request limit must reject before resolving a viewer enrollment")
    }
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeedLimitFixture {
    version: u8,
    cases: Vec<FeedLimitCase>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FeedLimitCase {
    name: String,
    limit: Option<u16>,
    expected_status: u16,
    expected_error: Option<String>,
    expected_applied_limit: Option<u16>,
}

fn config() -> FeedgenConfig {
    FeedgenConfig {
        service_did: "did:web:feedgen.example.test".to_string(),
        public_url: "https://feedgen.example.test".to_string(),
        public_key_multibase: "zTestKey".to_string(),
        signing_key: ServiceSigningKey::from_hex(&"11".repeat(32)).unwrap(),
        stratos_service_url: "https://stratos.example.test".to_string(),
        stratos_public_url: "https://stratos.example.test".to_string(),
        stratos_service_did: "did:web:stratos.example.test".to_string(),
        plc_url: "https://plc.example.test".to_string(),
        plc_private_cidrs: None,
        storage: StorageProfile::Memory,
        retention: ProjectionRetention {
            max_age: std::time::Duration::from_secs(60 * 60),
            max_bytes: 16 * 1024 * 1024,
            space_write_reserve_bytes: 8 * 1024 * 1024,
        },
        actor_max_connections: 8,
        metrics_export: crate::config::MetricsExportConfig {
            otlp_http_endpoint: None,
        },
        disabled_collections: crate::config::InteractionPolicy::default(),
        moderation_service_dids: std::collections::BTreeSet::new(),
    }
}

fn feeds() -> FeedRegistry {
    FeedRegistry::new([FeedDescription {
        id: "bebop".to_string(),
        boundary: "bebop".to_string(),
        display_name: Some("Bebop".to_string()),
        description: None,
    }])
    .unwrap()
}

#[tokio::test]
async fn resolves_viewer_boundaries_once_and_reuses_the_authoritative_cache() {
    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let lifecycle = Arc::new(ControlLifecycle::new(
        ProjectionReader::new(
            EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap(),
        ),
        Arc::clone(&readiness),
    ));
    let key = SigningKey::from_bytes(&[11; 32].into()).unwrap();
    let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(&key)));
    let authority = Arc::new(StaticAuthority(AtomicUsize::new(0)));
    let state = FeedServerState {
        server: Arc::new(ServerState {
            config: config(),
            feeds: feeds(),
            readiness,
            pds_space_sync: None,
        }),
        lifecycle: Arc::clone(&lifecycle),
        verifier: FeedRequestVerifier::new(
            "did:web:feedgen.example.test",
            ["zone.stratos.feedgen.getFeed".to_owned()],
            resolver,
        ),
        request_permits: Arc::new(tokio::sync::Semaphore::new(4)),
        blobs: None,
        authority: Some(authority.clone()),
        telemetry: Arc::new(FeedTelemetry::disabled()),
    };

    ensure_viewer_authorization(&state, "did:plc:faye", 1)
        .await
        .unwrap();
    ensure_viewer_authorization(&state, "did:plc:faye", 2)
        .await
        .unwrap();

    assert_eq!(authority.0.load(Ordering::SeqCst), 1);
    assert!(lifecycle.has_current_viewer_authorization("did:plc:faye", 2));
}

fn faye_account_label_page(cursor: u64, negated: bool) -> crate::moderation_label::LabelPage {
    crate::moderation_label::LabelPage {
        cursor,
        labels: vec![crate::moderation_label::ModerationLabel {
            seq: cursor,
            subject: crate::moderation_label::LabelSubject::Account {
                did: "did:plc:faye".to_owned(),
            },
            neg: negated,
        }],
        skipped_subjects: 0,
    }
}

#[tokio::test]
async fn an_enrolled_answer_for_a_viewer_under_account_takedown_is_refused_like_an_unenrolled_one()
{
    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let lifecycle = Arc::new(
        ControlLifecycle::for_authority(
            ProjectionReader::new(
                EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap(),
            ),
            Arc::clone(&readiness),
            "did:web:stratos.example.test",
        )
        .unwrap(),
    );
    let key = SigningKey::from_bytes(&[11; 32].into()).unwrap();
    let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(&key)));
    let authority = Arc::new(StaticAuthority(AtomicUsize::new(0)));
    let state = FeedServerState {
        server: Arc::new(ServerState {
            config: config(),
            feeds: feeds(),
            readiness,
            pds_space_sync: None,
        }),
        lifecycle: Arc::clone(&lifecycle),
        verifier: FeedRequestVerifier::new(
            "did:web:feedgen.example.test",
            ["zone.stratos.feedgen.getFeed".to_owned()],
            resolver,
        ),
        request_permits: Arc::new(tokio::sync::Semaphore::new(4)),
        blobs: None,
        authority: Some(authority.clone()),
        telemetry: Arc::new(FeedTelemetry::disabled()),
    };
    lifecycle
        .apply_label_page(
            &faye_account_label_page(1, false),
            "2026-11-01T00:00:00.000Z",
        )
        .unwrap();

    let refused = ensure_viewer_authorization(&state, "did:plc:faye", 1).await;

    assert!(matches!(
        refused,
        Err(crate::feed_service::FeedServiceError::AuthorizationUnavailable)
    ));
    assert!(!lifecycle.has_current_viewer_authorization("did:plc:faye", 2));

    lifecycle
        .apply_label_page(
            &faye_account_label_page(2, true),
            "2026-11-01T00:00:00.000Z",
        )
        .unwrap();
    ensure_viewer_authorization(&state, "did:plc:faye", 3)
        .await
        .unwrap();
    assert!(lifecycle.has_current_viewer_authorization("did:plc:faye", 4));
}

struct StaticResolver(String);

#[async_trait]
impl IdentityKeyResolver for StaticResolver {
    async fn resolve_atproto_key(
        &self,
        _did: &str,
        _force_refresh: bool,
    ) -> Result<String, IdentityResolutionError> {
        Ok(self.0.clone())
    }
}

fn did_key(key: &SigningKey) -> String {
    let mut bytes = vec![0x80, 0x24];
    bytes.extend_from_slice(key.verifying_key().to_sec1_point(true).as_bytes());
    format!("did:key:z{}", bs58::encode(bytes).into_string())
}

fn jwt(key: &SigningKey, expires_at: u64) -> String {
    jwt_for(key, expires_at, "zone.stratos.feedgen.getFeed")
}

fn jwt_for(key: &SigningKey, expires_at: u64, method: &str) -> String {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"ES256","typ":"JWT"}"#);
    let claims = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&serde_json::json!({
            "iss": "did:plc:faye",
            "aud": "did:web:feedgen.example.test",
            "exp": expires_at,
            "lxm": method,
        }))
        .unwrap(),
    );
    let signed = format!("{header}.{claims}");
    let signature: p256::ecdsa::Signature = key.sign(signed.as_bytes());
    format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
}

fn authenticated_router(key: &SigningKey) -> axum::Router {
    authenticated_router_with_request_limit(
        key,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        Vec::new(),
    )
}

fn authenticated_router_with_request_limit(
    key: &SigningKey,
    request_limit: usize,
    pds_space_sync: Option<Arc<Mutex<crate::pds_space_scheduler::PdsSpaceSyncStatus>>>,
    blobs: Option<Arc<BlobService>>,
    posts: Vec<ProjectionPost>,
) -> axum::Router {
    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
    if !posts.is_empty() {
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spike".to_owned(),
                sequence: 1,
                upserts: posts,
                deletes: Vec::new(),
                updated_at: "1998-04-03T00:00:02.000Z".to_owned(),
                interactions: crate::store::InteractionChanges::default(),
            })
            .unwrap();
    }
    let lifecycle = Arc::new(ControlLifecycle::new(
        ProjectionReader::new(store),
        Arc::clone(&readiness),
    ));
    lifecycle
        .apply_viewer_authorization(
            crate::authorization::ViewerAuthorization {
                did: "did:plc:faye".to_owned(),
                boundaries: vec!["bebop".to_owned()],
                expires_at: u64::MAX,
            },
            1,
        )
        .unwrap();
    lifecycle.session_established();
    lifecycle.mark_labels_current();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        crate::readiness::ReconciliationOutcome {
            errors: 0,
            truncated: false,
        },
    ));
    let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(key)));
    let verifier = FeedRequestVerifier::new(
        "did:web:feedgen.example.test",
        [
            "zone.stratos.feedgen.getFeed".to_owned(),
            "zone.stratos.feedgen.getBlob".to_owned(),
            "zone.stratos.feedgen.getPosts".to_owned(),
            "zone.stratos.feedgen.getPostThread".to_owned(),
            "zone.stratos.feedgen.listNotifications".to_owned(),
        ],
        resolver,
    );
    router_with_feed_with_request_limit(
        ServerState {
            config: config(),
            feeds: feeds(),
            readiness,
            pds_space_sync,
        },
        lifecycle,
        verifier,
        request_limit,
        blobs,
        None,
        Arc::new(FeedTelemetry::disabled()),
    )
}

struct StaticBlobUpstream(Vec<u8>);

#[async_trait]
impl BlobUpstream for StaticBlobUpstream {
    async fn get(&self, _did: &str, _cid: &str, _now: u64) -> Result<Vec<u8>, BlobUpstreamError> {
        Ok(self.0.clone())
    }
}

fn blob_cid(bytes: &[u8]) -> String {
    Cid::new_v1(
        0x55,
        multihash::Multihash::<64>::wrap(0x12, &Sha256::digest(bytes)).unwrap(),
    )
    .to_string()
}

fn blob_post(cid: &str) -> ProjectionPost {
    ProjectionPost {
        uri: "at://did:plc:spike/zone.stratos.feed.post/see-you".to_owned(),
        author_did: "did:plc:spike".to_owned(),
        cid: "bafyrecord".to_owned(),
        sort_at: "1998-04-03T00:00:00.000Z".to_owned(),
        indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
        retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
        record_json: b"{}".to_vec(),
        blob_refs_json: serde_json::to_vec(&serde_json::json!([
            { "cid": cid, "mimeType": "image/png" }
        ]))
        .unwrap(),
        boundaries: vec!["bebop".to_owned()],
    }
}

fn feed_post(index: usize) -> ProjectionPost {
    ProjectionPost {
        uri: format!("at://did:plc:spike/zone.stratos.feed.post/{index}"),
        author_did: "did:plc:spike".to_owned(),
        cid: format!("bafyrecord{index}"),
        sort_at: format!("1998-04-03T00:00:{:02}.000Z", index % 60),
        indexed_at: "1998-04-03T00:01:00.000Z".to_owned(),
        retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
        record_json: b"{}".to_vec(),
        blob_refs_json: b"[]".to_vec(),
        boundaries: vec!["bebop".to_owned()],
    }
}

#[tokio::test]
async fn health_starts_unavailable() {
    let app = router(
        config(),
        feeds(),
        Arc::new(Mutex::new(FeedReadinessGate::default())),
    );
    let response = app
        .oneshot(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), 503);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        body,
        concat!(
            "{\"ok\":false,\"feedReady\":false,\"version\":\"",
            env!("CARGO_PKG_VERSION"),
            r#"","serviceStreamConnected":false,"actorPoolSize":0}"#
        )
    );
}

#[tokio::test]
async fn health_reports_an_established_authoritative_session() {
    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    readiness.lock().unwrap().mark_session_established();
    let app = router(config(), feeds(), readiness);
    let response = app
        .oneshot(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        body,
        concat!(
            "{\"ok\":false,\"feedReady\":false,\"version\":\"",
            env!("CARGO_PKG_VERSION"),
            r#"","serviceStreamConnected":true,"actorPoolSize":0}"#
        )
    );
}

#[tokio::test]
async fn health_exposes_a_pds_sync_that_has_not_completed() {
    let key = SigningKey::from_bytes((&[9_u8; 32]).into()).unwrap();
    let app = authenticated_router_with_request_limit(
        &key,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        Some(Arc::new(Mutex::new(
            crate::pds_space_scheduler::PdsSpaceSyncStatus::default(),
        ))),
        None,
        Vec::new(),
    );
    let response = app
        .oneshot(
            Request::builder()
                .uri("/health")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let value: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(value["pdsSpaceSyncHealthy"], false);
    assert!(value.get("pdsSpaceSyncLastPass").is_none());
}

#[tokio::test]
async fn health_serves_a_loopback_client_during_a_verified_store_write() {
    use std::time::Instant;

    use crate::{
        pds_space_scheduler::PdsSpaceSyncStatus,
        readiness::ReconciliationOutcome,
        space_mac::MacVerifiedCommit,
        space_record::{encode_record, record_cid},
        space_set_hash::{RecordPath, SetHashState, set_hash_element},
        store::{
            PdsSpaceMember, VerifiedSpaceRecord, VerifiedSpaceTarget,
            observe_replacement_before_commit,
        },
    };

    let boundary = "did:web:stratos.example.test/bebop";
    let space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";
    let did = "did:plc:fayevalentine";
    let observed_at = "1998-04-03T00:00:00.000Z";
    let retained_at = "2998-04-03T00:00:00.000Z";
    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
    let lifecycle = Arc::new(ControlLifecycle::new(
        ProjectionReader::new(store),
        Arc::clone(&readiness),
    ));
    lifecycle
        .replace_pds_space_members(
            boundary,
            vec![PdsSpaceMember {
                did: did.to_owned(),
            }],
            observed_at,
        )
        .unwrap();
    lifecycle.session_established();
    lifecycle.mark_labels_current();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        ReconciliationOutcome {
            errors: 0,
            truncated: false
        },
    ));

    let signing_key = SigningKey::from_bytes((&[9_u8; 32]).into()).unwrap();
    let app = router_with_feed_with_request_limit(
        ServerState {
            config: config(),
            feeds: feeds(),
            readiness,
            pds_space_sync: Some(Arc::new(Mutex::new(PdsSpaceSyncStatus::default()))),
        },
        Arc::clone(&lifecycle),
        FeedRequestVerifier::new(
            "did:web:feedgen.example.test",
            ["zone.stratos.feedgen.getFeed".to_owned()],
            Arc::new(StaticResolver(did_key(&signing_key))) as Arc<dyn IdentityKeyResolver>,
        ),
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        Arc::new(FeedTelemetry::disabled()),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}/health", listener.local_addr().unwrap());
    let server = tokio::spawn(async move { axum::serve(listener, app).await });

    let record_collection = "zone.stratos.feed.post";
    let mut state = SetHashState::empty();
    let records: Vec<_> = (0..64)
        .map(|index| {
            let path = RecordPath::parse(record_collection, &format!("bebop-{index:02}")).unwrap();
            let record = serde_json::json!({
                "$type": record_collection,
                "text": format!("Bebop {index}"),
                "createdAt": observed_at,
            });
            let cid = record_cid(&encode_record(&record).unwrap());
            state.add(&set_hash_element(&path, &cid));
            VerifiedSpaceRecord {
                path,
                cid,
                value: Some(record),
            }
        })
        .collect();
    let target = VerifiedSpaceTarget {
        boundary: boundary.to_owned(),
        space_uri: space.to_owned(),
        actor_did: did.to_owned(),
        host: "https://bebop.example.test".to_owned(),
        generation: lifecycle
            .pds_member_generation(boundary, did)
            .unwrap()
            .unwrap(),
    };
    let commit = MacVerifiedCommit::for_tests(did, space, "3jzfcijpj2z2a", state.digest());
    let (entered, written) = tokio::sync::oneshot::channel();
    let (release, released) = std::sync::mpsc::channel();
    let writer = {
        let lifecycle = Arc::clone(&lifecycle);
        tokio::task::spawn_blocking(move || {
            observe_replacement_before_commit(move || {
                entered
                    .send(Instant::now())
                    .expect("health client disappeared");
                released
                    .recv_timeout(Duration::from_secs(3))
                    .expect("health request did not finish during the write");
            });
            lifecycle
                .replace_verified_space_repo(&target, &commit, &records, retained_at, observed_at)
                .unwrap();
            Instant::now()
        })
    };

    let write_observed = tokio::time::timeout(Duration::from_secs(2), written)
        .await
        .unwrap()
        .unwrap();
    let client = reqwest::Client::builder()
        .no_proxy()
        .timeout(Duration::from_secs(2))
        .build()
        .unwrap();
    let mut samples = Vec::new();
    for _ in 0..3 {
        let started = Instant::now();
        let response = client.get(&url).send().await.unwrap();
        let status = response.status();
        let body: serde_json::Value =
            serde_json::from_slice(&response.bytes().await.unwrap()).unwrap();
        let finished = Instant::now();
        assert_eq!(status, StatusCode::OK);
        assert_eq!(body["feedReady"], true);
        samples.push((started, finished));
    }
    release.send(()).unwrap();
    let write_completed = writer.await.unwrap();
    server.abort();

    for (started, finished) in samples {
        assert!(write_observed <= started && finished <= write_completed);
        assert!(finished.duration_since(started) <= Duration::from_secs(2));
    }
    let generation = lifecycle
        .pds_member_generation(boundary, did)
        .unwrap()
        .unwrap();
    assert_eq!(
        lifecycle
            .verified_space_base_at_generation(boundary, space, did, generation)
            .unwrap()
            .unwrap()
            .record_count,
        64,
    );
}

#[tokio::test]
async fn serves_a_did_document_matching_the_typescript_contract() {
    let app = router(
        config(),
        feeds(),
        Arc::new(Mutex::new(FeedReadinessGate::default())),
    );
    let response = app
        .oneshot(
            Request::builder()
                .uri("/.well-known/did.json")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), 200);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    let json: serde_json::Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(json["id"], "did:web:feedgen.example.test");
    assert_eq!(
        json["verificationMethod"][0]["id"],
        "did:web:feedgen.example.test#atproto"
    );
    assert_eq!(
        json["service"][0]["serviceEndpoint"],
        "https://feedgen.example.test"
    );
}

#[tokio::test]
async fn describes_the_configured_catalogue() {
    let app = router(
        config(),
        feeds(),
        Arc::new(Mutex::new(FeedReadinessGate::default())),
    );
    let response = app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.describeFeed")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        body,
        r#"{"did":"did:web:feedgen.example.test","feeds":[{"id":"bebop","boundary":"bebop","displayName":"Bebop"}]}"#
    );
}

#[tokio::test]
async fn serves_an_authenticated_current_viewer_with_private_no_store_headers() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let app = authenticated_router(&key);
    let response = app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getFeed?feed=bebop")
                .header("authorization", format!("Bearer {}", jwt(&key, expires_at)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK, "{response:?}");
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    assert_eq!(response.headers()["vary"], "Authorization");
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(body, r#"{"feed":[]}"#);
}

#[tokio::test]
async fn serves_an_authorized_cid_verified_blob_with_private_headers() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let bytes = b"the real folk blues".to_vec();
    let cid = blob_cid(&bytes);
    let blobs = Arc::new(
        BlobService::new(
            Arc::new(Mutex::new(
                BlobCache::new(1024, Duration::from_secs(60)).unwrap(),
            )),
            Arc::new(StaticBlobUpstream(bytes.clone())),
            1,
        )
        .unwrap(),
    );
    let app = authenticated_router_with_request_limit(
        &key,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        Some(blobs),
        vec![blob_post(&cid)],
    );
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let query = serde_urlencoded::to_string([
        ("uri", "at://did:plc:spike/zone.stratos.feed.post/see-you"),
        ("cid", cid.as_str()),
    ])
    .unwrap();
    let response = app
        .oneshot(
            Request::builder()
                .uri(format!("/xrpc/zone.stratos.feedgen.getBlob?{query}"))
                .header(
                    "authorization",
                    format!(
                        "Bearer {}",
                        jwt_for(&key, expires_at, "zone.stratos.feedgen.getBlob")
                    ),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    assert_eq!(response.headers()["vary"], "Authorization");
    assert_eq!(response.headers()["content-type"], "image/png");
    assert_eq!(response.headers()["content-disposition"], "attachment");
    assert_eq!(
        response.into_body().collect().await.unwrap().to_bytes(),
        bytes
    );
}

#[test]
fn preserves_only_the_legacy_safe_blob_media_types() {
    assert_eq!(
        blob_mime(
            br#"[{"cid":"bafyblob","mimeType":"audio/ogg"}]"#,
            "bafyblob"
        ),
        Some("audio/ogg")
    );
    assert_eq!(
        blob_mime(
            br#"[{"cid":"bafyblob","mimeType":"text/html"}]"#,
            "bafyblob"
        ),
        Some("application/octet-stream")
    );
}

#[tokio::test]
async fn rejects_missing_authentication_without_releasing_a_feed() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let response = authenticated_router(&key)
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getFeed?feed=bebop")
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    assert_eq!(response.headers()["vary"], "Authorization");
}

#[tokio::test]
async fn preserves_the_boundary_mismatch_xrpc_contract() {
    let response = feed_error(crate::feed_service::FeedServiceError::BoundaryMismatch);

    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    let body = response.into_body().collect().await.unwrap().to_bytes();
    assert_eq!(
        body,
        r#"{"error":"BoundaryMismatch","message":"viewer is not authorized for the configured feed"}"#
    );
}

#[tokio::test]
async fn refuses_feed_work_before_resolving_a_viewer_when_all_request_permits_are_reserved() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let lifecycle = Arc::new(ControlLifecycle::new(
        ProjectionReader::new(
            EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap(),
        ),
        Arc::clone(&readiness),
    ));
    lifecycle.session_established();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        crate::readiness::ReconciliationOutcome {
            errors: 0,
            truncated: false,
        },
    ));
    let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(&key)));
    let app = router_with_feed_with_request_limit(
        ServerState {
            config: config(),
            feeds: feeds(),
            readiness,
            pds_space_sync: None,
        },
        lifecycle,
        FeedRequestVerifier::new(
            "did:web:feedgen.example.test",
            ["zone.stratos.feedgen.getFeed".to_owned()],
            resolver,
        ),
        0,
        None,
        Some(Arc::new(PanicAuthority)),
        Arc::new(FeedTelemetry::disabled()),
    );
    let response = app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getFeed?feed=bebop")
                .header("authorization", format!("Bearer {}", jwt(&key, expires_at)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
}

#[tokio::test]
async fn rejects_out_of_range_limits_with_a_private_response() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let response = authenticated_router(&key)
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getFeed?feed=bebop&limit=101")
                .header("authorization", format!("Bearer {}", jwt(&key, expires_at)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
}

#[tokio::test]
async fn follows_the_shared_feed_limit_fixture() {
    let fixture: FeedLimitFixture = serde_json::from_str(include_str!(
        "../../../test/feedgen-harness/fixtures/feed-limits.json"
    ))
    .unwrap();
    assert_eq!(fixture.version, 1);
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;

    for case in fixture.cases {
        let mut uri = "/xrpc/zone.stratos.feedgen.getFeed?feed=bebop".to_owned();
        if let Some(limit) = case.limit {
            uri.push_str(&format!("&limit={limit}"));
        }
        let posts = (1..=101).map(feed_post).collect();
        let response = authenticated_router_with_request_limit(
            &key,
            super::MAX_CONCURRENT_FEED_REQUESTS,
            None,
            None,
            posts,
        )
        .oneshot(
            Request::builder()
                .uri(uri)
                .header("authorization", format!("Bearer {}", jwt(&key, expires_at)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

        assert_eq!(
            response.status().as_u16(),
            case.expected_status,
            "{}",
            case.name
        );
        assert_eq!(
            response.headers()["cache-control"],
            "private, no-store",
            "{}",
            case.name
        );
        let body = response.into_body().collect().await.unwrap().to_bytes();
        if let Some(expected_error) = case.expected_error {
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(body["error"], expected_error, "{}", case.name);
        }
        if let Some(expected_limit) = case.expected_applied_limit {
            let body: serde_json::Value = serde_json::from_slice(&body).unwrap();
            assert_eq!(
                body["feed"].as_array().unwrap().len(),
                expected_limit as usize,
                "{}",
                case.name
            );
        }
    }
}

#[tokio::test]
async fn rejects_an_oversized_cursor_before_cursor_decoding() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let cursor = "a".repeat(super::MAX_CURSOR_BYTES + 1);
    let response = authenticated_router(&key)
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/xrpc/zone.stratos.feedgen.getFeed?feed=bebop&cursor={cursor}"
                ))
                .header("authorization", format!("Bearer {}", jwt(&key, expires_at)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
}

#[tokio::test]
async fn get_feed_includes_reply_count_and_respects_filter_parameter() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let parent_uri = "at://did:plc:spike/zone.stratos.feed.post/swordfish";
    let reply_uri = "at://did:plc:spike/zone.stratos.feed.post/reply-swordfish";
    let parent_post = ProjectionPost {
        uri: parent_uri.to_owned(),
        author_did: "did:plc:spike".to_owned(),
        cid: "bafyparent".to_owned(),
        sort_at: "1998-04-03T00:00:01.000Z".to_owned(),
        indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
        retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
        record_json: br#"{"$type":"zone.stratos.feed.post","text":"Bang"}"#.to_vec(),
        blob_refs_json: b"[]".to_vec(),
        boundaries: vec!["bebop".to_owned()],
    };
    let reply_post = ProjectionPost {
        uri: reply_uri.to_owned(),
        author_did: "did:plc:spike".to_owned(),
        cid: "bafyreply".to_owned(),
        sort_at: "1998-04-03T00:00:02.000Z".to_owned(),
        indexed_at: "1998-04-03T00:00:02.000Z".to_owned(),
        retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
        record_json: serde_json::to_vec(&serde_json::json!({
            "$type": "zone.stratos.feed.post",
            "text": "See you space cowboy",
            "reply": {
                "parent": { "uri": parent_uri, "cid": "bafyparent" },
                "root": { "uri": parent_uri, "cid": "bafyparent" }
            }
        }))
        .unwrap(),
        blob_refs_json: b"[]".to_vec(),
        boundaries: vec!["bebop".to_owned()],
    };

    let app = authenticated_router_with_request_limit(
        &key,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        vec![parent_post, reply_post],
    );

    let default_response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getFeed?feed=bebop")
                .header("authorization", format!("Bearer {}", jwt(&key, expires_at)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(default_response.status(), StatusCode::OK);
    let default_body: serde_json::Value = serde_json::from_slice(
        &default_response
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(default_body["feed"].as_array().unwrap().len(), 2);
    assert_eq!(default_body["feed"][0]["post"]["uri"], reply_uri);
    assert_eq!(default_body["feed"][0]["post"]["replyCount"], 0);
    assert_eq!(default_body["feed"][1]["post"]["uri"], parent_uri);
    assert_eq!(default_body["feed"][1]["post"]["replyCount"], 1);

    let top_only_response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getFeed?feed=bebop&filter=posts_no_replies")
                .header("authorization", format!("Bearer {}", jwt(&key, expires_at)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(top_only_response.status(), StatusCode::OK);
    let top_only_body: serde_json::Value = serde_json::from_slice(
        &top_only_response
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(top_only_body["feed"].as_array().unwrap().len(), 1);
    assert_eq!(top_only_body["feed"][0]["post"]["uri"], parent_uri);
    assert_eq!(top_only_body["feed"][0]["post"]["replyCount"], 1);

    let explicit_with_replies = app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getFeed?feed=bebop&filter=posts_with_replies")
                .header("authorization", format!("Bearer {}", jwt(&key, expires_at)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(explicit_with_replies.status(), StatusCode::OK);
    let explicit_body: serde_json::Value = serde_json::from_slice(
        &explicit_with_replies
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(explicit_body["feed"].as_array().unwrap().len(), 2);
}

#[tokio::test]
async fn rejects_invalid_feed_filter_before_request_permits() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let app = authenticated_router_with_request_limit(&key, 0, None, None, Vec::new());
    let response = app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getFeed?feed=bebop&filter=invalid")
                .header("authorization", format!("Bearer {}", jwt(&key, expires_at)))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    let body: serde_json::Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["error"], "InvalidRequest");
}

#[tokio::test]
async fn get_posts_serves_mixed_custody_in_order_dedups_and_omits_blobs_on_space_posts() {
    use crate::{
        readiness::ReconciliationOutcome,
        space_mac::MacVerifiedCommit,
        space_record::{encode_record, record_cid},
        space_set_hash::{RecordPath, SetHashState, set_hash_element},
        store::{PdsSpaceMember, VerifiedSpaceRecord, VerifiedSpaceTarget},
    };

    let boundary = "did:web:stratos.example.test/bebop";
    let space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;

    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
    let stratos_uri = "at://did:plc:spike/zone.stratos.feed.post/swordfish";
    let blob_cid_val = blob_cid(b"bell peppers");
    store
        .apply_actor_page(ActorPage {
            authority_did: "did:web:stratos.example.test".to_owned(),
            actor_did: "did:plc:spike".to_owned(),
            sequence: 1,
            upserts: vec![ProjectionPost {
                uri: stratos_uri.to_owned(),
                author_did: "did:plc:spike".to_owned(),
                cid: "bafyspike".to_owned(),
                sort_at: "1998-04-03T00:00:01.000Z".to_owned(),
                indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
                retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                record_json: br#"{"$type":"zone.stratos.feed.post","text":"Bang"}"#.to_vec(),
                blob_refs_json: serde_json::to_vec(&serde_json::json!([
                    { "cid": blob_cid_val, "mimeType": "image/png" }
                ]))
                .unwrap(),
                boundaries: vec![boundary.to_owned()],
            }],
            deletes: Vec::new(),
            updated_at: "1998-04-03T00:00:01.000Z".to_owned(),
            interactions: crate::store::InteractionChanges::default(),
        })
        .unwrap();

    let lifecycle = Arc::new(ControlLifecycle::new(
        ProjectionReader::new(store),
        Arc::clone(&readiness),
    ));
    lifecycle
        .replace_pds_space_members(
            boundary,
            vec![PdsSpaceMember {
                did: "did:plc:jetblack".to_owned(),
            }],
            "1998-04-03T00:00:00.000Z",
        )
        .unwrap();
    let mut state = SetHashState::empty();
    let path = RecordPath::parse("zone.stratos.feed.post", "hammerhead").unwrap();
    let value = serde_json::json!({
        "$type": "zone.stratos.feed.post",
        "text": "Hammerhead",
        "createdAt": "1998-04-03T00:00:02.000Z"
    });
    let cid = record_cid(&encode_record(&value).unwrap());
    state.add(&set_hash_element(&path, &cid));
    let target = VerifiedSpaceTarget {
        boundary: boundary.to_owned(),
        space_uri: space.to_owned(),
        actor_did: "did:plc:jetblack".to_owned(),
        host: "https://pds.example.test".to_owned(),
        generation: lifecycle
            .pds_member_generation(boundary, "did:plc:jetblack")
            .unwrap()
            .unwrap(),
    };
    let commit =
        MacVerifiedCommit::for_tests("did:plc:jetblack", space, "3jzfcijpj2z2a", state.digest());
    lifecycle
        .replace_verified_space_repo(
            &target,
            &commit,
            &[VerifiedSpaceRecord {
                path,
                cid,
                value: Some(value),
            }],
            "2998-04-04T00:00:00.000Z",
            "1998-04-03T00:00:02.000Z",
        )
        .unwrap();
    let space_uri = format!("{space}/did:plc:jetblack/zone.stratos.feed.post/hammerhead");

    lifecycle
        .apply_viewer_authorization(
            crate::authorization::ViewerAuthorization {
                did: "did:plc:faye".to_owned(),
                boundaries: vec![boundary.to_owned()],
                expires_at: u64::MAX,
            },
            1,
        )
        .unwrap();
    lifecycle.session_established();
    lifecycle.mark_labels_current();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        ReconciliationOutcome {
            errors: 0,
            truncated: false,
        },
    ));

    let feeds = FeedRegistry::new([FeedDescription {
        id: "bebop".to_owned(),
        boundary: boundary.to_owned(),
        display_name: Some("Bebop".to_owned()),
        description: None,
    }])
    .unwrap();
    let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(&key)));
    let verifier = FeedRequestVerifier::new(
        "did:web:feedgen.example.test",
        ["zone.stratos.feedgen.getPosts".to_owned()],
        resolver,
    );
    let app = router_with_feed_with_request_limit(
        ServerState {
            config: config(),
            feeds,
            readiness,
            pds_space_sync: None,
        },
        Arc::clone(&lifecycle),
        verifier,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        Arc::new(FeedTelemetry::disabled()),
    );

    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("uris", &space_uri)
        .append_pair("uris", stratos_uri)
        .append_pair("uris", &space_uri)
        .finish();
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/xrpc/zone.stratos.feedgen.getPosts?{query}"))
                .header(
                    "authorization",
                    format!(
                        "Bearer {}",
                        jwt_for(&key, expires_at, "zone.stratos.feedgen.getPosts")
                    ),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();

    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    assert_eq!(response.headers()["vary"], "Authorization");
    let body: serde_json::Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let posts = body["posts"].as_array().unwrap();
    assert_eq!(posts.len(), 2);
    assert_eq!(posts[0]["uri"], space_uri);
    assert!(posts[0].get("blobs").is_none());
    assert_eq!(posts[0]["likeCount"], 0);
    assert_eq!(posts[0]["repostCount"], 0);
    assert_eq!(posts[0]["replyCount"], 0);
    assert_eq!(posts[1]["uri"], stratos_uri);
    assert!(posts[1]["blobs"].as_array().is_some_and(|b| b.len() == 1));
    assert_eq!(posts[1]["likeCount"], 0);
    assert_eq!(posts[1]["repostCount"], 0);
    assert_eq!(posts[1]["replyCount"], 0);

    lifecycle.mark_read_unavailable();
    let unready_response = app
        .oneshot(
            Request::builder()
                .uri(format!("/xrpc/zone.stratos.feedgen.getPosts?{query}"))
                .header(
                    "authorization",
                    format!(
                        "Bearer {}",
                        jwt_for(&key, expires_at, "zone.stratos.feedgen.getPosts")
                    ),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unready_response.status(), StatusCode::SERVICE_UNAVAILABLE);
}

#[tokio::test]
async fn get_posts_rejects_invalid_queries_and_enforces_per_route_lxm() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let app = authenticated_router(&key);
    let posts_jwt = format!(
        "Bearer {}",
        jwt_for(&key, expires_at, "zone.stratos.feedgen.getPosts")
    );
    let feed_jwt = format!(
        "Bearer {}",
        jwt_for(&key, expires_at, "zone.stratos.feedgen.getFeed")
    );

    let legacy_uri = "at://did:web:stratos.example.test/space/zone.stratos.space.feed/bebop/did:plc:spike/zone.stratos.feed.post/legacy";
    let too_many_unique = (0..26)
        .map(|i| format!("uris=at://did:plc:spike/zone.stratos.feed.post/{i}"))
        .collect::<Vec<_>>()
        .join("&");
    let too_many_duplicate = std::iter::repeat_n(
        "uris=at://did:plc:spike/zone.stratos.feed.post/swordfish",
        26,
    )
    .collect::<Vec<_>>()
    .join("&");

    for query in [
        "".to_owned(),
        "?".to_owned(),
        "?feed=bebop".to_owned(),
        "?uris=".to_owned(),
        "?uris=not-a-uri".to_owned(),
        format!("?uris={legacy_uri}"),
        format!("?{too_many_unique}"),
        format!("?{too_many_duplicate}"),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/xrpc/zone.stratos.feedgen.getPosts{query}"))
                    .header("authorization", &posts_jwt)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "query={query}");
        assert_eq!(response.headers()["cache-control"], "private, no-store");
    }

    // Wrong lxm on getPosts -> 401 BadJwtLexiconMethod.
    let wrong_on_posts = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getPosts?uris=at://did:plc:spike/zone.stratos.feed.post/a")
                .header("authorization", &feed_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_on_posts.status(), StatusCode::UNAUTHORIZED);
    let wrong_posts_body: serde_json::Value = serde_json::from_slice(
        &wrong_on_posts
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(wrong_posts_body["error"], "BadJwtLexiconMethod");

    // getPosts lxm on getFeed and getBlob -> 401 BadJwtLexiconMethod.
    let wrong_on_feed = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getFeed?feed=bebop")
                .header("authorization", &posts_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_on_feed.status(), StatusCode::UNAUTHORIZED);

    let blobs = Arc::new(
        BlobService::new(
            Arc::new(Mutex::new(
                BlobCache::new(1024, Duration::from_secs(60)).unwrap(),
            )),
            Arc::new(StaticBlobUpstream(b"space cowboy".to_vec())),
            1,
        )
        .unwrap(),
    );
    let blob_app = authenticated_router_with_request_limit(
        &key,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        Some(blobs),
        Vec::new(),
    );
    let wrong_on_blob = blob_app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getBlob?uri=at://did:plc:spike/zone.stratos.feed.post/a&cid=bafy")
                .header("authorization", &posts_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_on_blob.status(), StatusCode::UNAUTHORIZED);
    let wrong_blob_body: serde_json::Value = serde_json::from_slice(
        &wrong_on_blob
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(wrong_blob_body["error"], "BadJwtLexiconMethod");
}

#[tokio::test]
async fn get_post_thread_serves_mixed_custody_tree_with_single_type_keys() {
    use crate::{
        readiness::ReconciliationOutcome,
        space_mac::MacVerifiedCommit,
        space_record::{encode_record, record_cid},
        space_set_hash::{RecordPath, SetHashState, set_hash_element},
        store::{PdsSpaceMember, VerifiedSpaceRecord, VerifiedSpaceTarget},
    };

    let boundary = "did:web:stratos.example.test/bebop";
    let space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;

    let root_uri = "at://did:plc:spike/zone.stratos.feed.post/swordfish";
    let space_reply_uri = format!("{space}/did:plc:jetblack/zone.stratos.feed.post/reply-one");
    let leaf_uri = "at://did:plc:spike/zone.stratos.feed.post/reply-two";
    let blob_cid_val = blob_cid(b"see you space cowboy");

    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
    store
        .apply_actor_page(ActorPage {
            authority_did: "did:web:stratos.example.test".to_owned(),
            actor_did: "did:plc:spike".to_owned(),
            sequence: 1,
            upserts: vec![
                ProjectionPost {
                    uri: root_uri.to_owned(),
                    author_did: "did:plc:spike".to_owned(),
                    cid: "bafyroot".to_owned(),
                    sort_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                    record_json: br#"{"$type":"zone.stratos.feed.post","text":"Root"}"#.to_vec(),
                    blob_refs_json: serde_json::to_vec(&serde_json::json!([
                        { "cid": blob_cid_val, "mimeType": "image/png" }
                    ]))
                    .unwrap(),
                    boundaries: vec![boundary.to_owned()],
                },
                ProjectionPost {
                    uri: leaf_uri.to_owned(),
                    author_did: "did:plc:spike".to_owned(),
                    cid: "bafyleaf".to_owned(),
                    sort_at: "1998-04-03T00:00:03.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:03.000Z".to_owned(),
                    retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "Leaf",
                        "reply": {
                            "parent": { "uri": space_reply_uri, "cid": "bafyspace" },
                            "root": { "uri": root_uri, "cid": "bafyroot" }
                        }
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![boundary.to_owned()],
                },
            ],
            deletes: Vec::new(),
            updated_at: "1998-04-03T00:00:03.000Z".to_owned(),
            interactions: crate::store::InteractionChanges::default(),
        })
        .unwrap();

    let lifecycle = Arc::new(ControlLifecycle::new(
        ProjectionReader::new(store),
        Arc::clone(&readiness),
    ));
    lifecycle
        .replace_pds_space_members(
            boundary,
            vec![PdsSpaceMember {
                did: "did:plc:jetblack".to_owned(),
            }],
            "1998-04-03T00:00:00.000Z",
        )
        .unwrap();
    let mut state = SetHashState::empty();
    let path = RecordPath::parse("zone.stratos.feed.post", "reply-one").unwrap();
    let value = serde_json::json!({
        "$type": "zone.stratos.feed.post",
        "text": "Space reply",
        "createdAt": "1998-04-03T00:00:02.000Z",
        "reply": {
            "parent": { "uri": root_uri, "cid": "bafyroot" },
            "root": { "uri": root_uri, "cid": "bafyroot" }
        }
    });
    let cid = record_cid(&encode_record(&value).unwrap());
    state.add(&set_hash_element(&path, &cid));
    let target = VerifiedSpaceTarget {
        boundary: boundary.to_owned(),
        space_uri: space.to_owned(),
        actor_did: "did:plc:jetblack".to_owned(),
        host: "https://pds.example.test".to_owned(),
        generation: lifecycle
            .pds_member_generation(boundary, "did:plc:jetblack")
            .unwrap()
            .unwrap(),
    };
    let commit =
        MacVerifiedCommit::for_tests("did:plc:jetblack", space, "3jzfcijpj2z2a", state.digest());
    lifecycle
        .replace_verified_space_repo(
            &target,
            &commit,
            &[VerifiedSpaceRecord {
                path,
                cid,
                value: Some(value),
            }],
            "2998-04-04T00:00:00.000Z",
            "1998-04-03T00:00:02.000Z",
        )
        .unwrap();
    lifecycle
        .apply_viewer_authorization(
            crate::authorization::ViewerAuthorization {
                did: "did:plc:faye".to_owned(),
                boundaries: vec![boundary.to_owned()],
                expires_at: u64::MAX,
            },
            1,
        )
        .unwrap();
    lifecycle.session_established();
    lifecycle.mark_labels_current();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        ReconciliationOutcome {
            errors: 0,
            truncated: false,
        },
    ));

    let feeds = FeedRegistry::new([FeedDescription {
        id: "bebop".to_owned(),
        boundary: boundary.to_owned(),
        display_name: Some("Bebop".to_owned()),
        description: None,
    }])
    .unwrap();
    let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(&key)));
    let verifier = FeedRequestVerifier::new(
        "did:web:feedgen.example.test",
        ["zone.stratos.feedgen.getPostThread".to_owned()],
        resolver,
    );
    let app = router_with_feed_with_request_limit(
        ServerState {
            config: config(),
            feeds,
            readiness,
            pds_space_sync: None,
        },
        Arc::clone(&lifecycle),
        verifier,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        Arc::new(FeedTelemetry::disabled()),
    );

    let thread_jwt = format!(
        "Bearer {}",
        jwt_for(&key, expires_at, "zone.stratos.feedgen.getPostThread")
    );
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("uri", &space_reply_uri)
        .finish();
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/xrpc/zone.stratos.feedgen.getPostThread?{query}"))
                .header("authorization", &thread_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    let raw_bytes = response.into_body().collect().await.unwrap().to_bytes();
    let raw_text = std::str::from_utf8(&raw_bytes).unwrap();
    assert_eq!(
        raw_text
            .matches(r#""$type":"zone.stratos.feedgen.getPostThread#threadViewPost""#)
            .count(),
        3
    );
    let body: serde_json::Value = serde_json::from_slice(&raw_bytes).unwrap();
    assert_eq!(body["thread"]["post"]["uri"], space_reply_uri);
    assert_eq!(body["thread"]["post"]["replyCount"], 1);
    assert!(body["thread"]["post"].get("blobs").is_none());
    assert_eq!(body["thread"]["parent"]["post"]["uri"], root_uri);
    assert_eq!(body["thread"]["parent"]["post"]["replyCount"], 1);
    assert!(
        body["thread"]["parent"]["post"]["blobs"]
            .as_array()
            .is_some_and(|b| b.len() == 1)
    );
    assert_eq!(body["thread"]["replies"][0]["post"]["uri"], leaf_uri);
    assert_eq!(body["thread"]["replies"][0]["post"]["replyCount"], 0);

    // Unready feedgen returns 503 FeedNotReady.
    lifecycle.mark_read_unavailable();
    let unready = app
        .oneshot(
            Request::builder()
                .uri(format!("/xrpc/zone.stratos.feedgen.getPostThread?{query}"))
                .header("authorization", &thread_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unready.status(), StatusCode::SERVICE_UNAVAILABLE);
    let unready_body: serde_json::Value =
        serde_json::from_slice(&unready.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(unready_body["error"], "FeedNotReady");
}

#[tokio::test]
async fn get_post_thread_validates_params_hides_missing_posts_and_checks_lxm() {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let app = authenticated_router(&key);
    let thread_jwt = format!(
        "Bearer {}",
        jwt_for(&key, expires_at, "zone.stratos.feedgen.getPostThread")
    );
    let feed_jwt = format!(
        "Bearer {}",
        jwt_for(&key, expires_at, "zone.stratos.feedgen.getFeed")
    );
    let legacy_uri = "at://did:web:stratos.example.test/space/zone.stratos.space.feed/bebop/did:plc:spike/zone.stratos.feed.post/legacy";

    for query in [
        "".to_owned(),
        "?".to_owned(),
        "?uri=".to_owned(),
        "?uri=not-a-uri".to_owned(),
        format!("?uri={legacy_uri}"),
        "?uri=at://did:plc:spike/zone.stratos.feed.post/a&depth=11".to_owned(),
        "?uri=at://did:plc:spike/zone.stratos.feed.post/a&parentHeight=81".to_owned(),
    ] {
        let response = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!("/xrpc/zone.stratos.feedgen.getPostThread{query}"))
                    .header("authorization", &thread_jwt)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(response.status(), StatusCode::BAD_REQUEST, "query={query}");
        assert_eq!(response.headers()["cache-control"], "private, no-store");
        let body: serde_json::Value =
            serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert_eq!(body["error"], "InvalidRequest");
    }

    let missing = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getPostThread?uri=at://did:plc:spike/zone.stratos.feed.post/missing")
                .header("authorization", &thread_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(missing.status(), StatusCode::BAD_REQUEST);
    let missing_body: serde_json::Value =
        serde_json::from_slice(&missing.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(missing_body["error"], "NotFound");

    let wrong_lxm = app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.getPostThread?uri=at://did:plc:spike/zone.stratos.feed.post/missing")
                .header("authorization", &feed_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_lxm.status(), StatusCode::UNAUTHORIZED);
    let wrong_body: serde_json::Value =
        serde_json::from_slice(&wrong_lxm.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(wrong_body["error"], "BadJwtLexiconMethod");
}

#[tokio::test]
async fn get_post_thread_returns_uniform_not_found_for_unauthorized_focal_post() {
    use crate::readiness::ReconciliationOutcome;
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let authority = "did:web:stratos.example.test";
    let secret_boundary = format!("{authority}/red-tail");
    let secret_uri = "at://did:plc:spike/zone.stratos.feed.post/secret";

    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
    store
        .apply_actor_page(ActorPage {
            authority_did: authority.to_owned(),
            actor_did: "did:plc:spike".to_owned(),
            sequence: 1,
            upserts: vec![ProjectionPost {
                uri: secret_uri.to_owned(),
                author_did: "did:plc:spike".to_owned(),
                cid: "bafysecret".to_owned(),
                sort_at: "2026-09-21T01:00:00.000Z".to_owned(),
                indexed_at: "2026-09-21T01:00:00.000Z".to_owned(),
                retained_at: "2098-09-21T01:00:00.000Z".to_owned(),
                record_json: br#"{"text":"Secret"}"#.to_vec(),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec![secret_boundary.clone()],
            }],
            deletes: Vec::new(),
            updated_at: "2026-09-21T01:00:00.000Z".to_owned(),
            interactions: crate::store::InteractionChanges::default(),
        })
        .unwrap();

    let lifecycle = Arc::new(ControlLifecycle::new(
        ProjectionReader::new(store),
        Arc::clone(&readiness),
    ));
    lifecycle
        .apply_viewer_authorization(
            crate::authorization::ViewerAuthorization {
                did: "did:plc:faye".to_owned(),
                boundaries: vec![format!("{authority}/bebop")],
                expires_at: u64::MAX,
            },
            1,
        )
        .unwrap();
    lifecycle.session_established();
    lifecycle.mark_labels_current();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        ReconciliationOutcome {
            errors: 0,
            truncated: false,
        },
    ));
    let feeds = FeedRegistry::new([
        FeedDescription {
            id: "bebop".to_owned(),
            boundary: format!("{authority}/bebop"),
            display_name: None,
            description: None,
        },
        FeedDescription {
            id: "red-tail".to_owned(),
            boundary: secret_boundary,
            display_name: None,
            description: None,
        },
    ])
    .unwrap();
    let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(&key)));
    let verifier = FeedRequestVerifier::new(
        "did:web:feedgen.example.test",
        ["zone.stratos.feedgen.getPostThread".to_owned()],
        resolver,
    );
    let app = router_with_feed_with_request_limit(
        ServerState {
            config: config(),
            feeds,
            readiness,
            pds_space_sync: None,
        },
        lifecycle,
        verifier,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        Arc::new(FeedTelemetry::disabled()),
    );
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("uri", secret_uri)
        .finish();
    let response = app
        .oneshot(
            Request::builder()
                .uri(format!("/xrpc/zone.stratos.feedgen.getPostThread?{query}"))
                .header(
                    "authorization",
                    format!(
                        "Bearer {}",
                        jwt_for(&key, expires_at, "zone.stratos.feedgen.getPostThread")
                    ),
                )
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::BAD_REQUEST);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    let body: serde_json::Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["error"], "NotFound");
}

struct MultiIssuerResolver(std::collections::HashMap<String, String>);

#[async_trait]
impl IdentityKeyResolver for MultiIssuerResolver {
    async fn resolve_atproto_key(
        &self,
        did: &str,
        _force_refresh: bool,
    ) -> Result<String, IdentityResolutionError> {
        self.0
            .get(did)
            .cloned()
            .ok_or(IdentityResolutionError::NotFound)
    }
}

fn jwt_for_issuer(issuer: &str, key: &SigningKey, expires_at: u64, method: &str) -> String {
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"ES256","typ":"JWT"}"#);
    let claims = URL_SAFE_NO_PAD.encode(
        serde_json::to_vec(&serde_json::json!({
            "iss": issuer,
            "aud": "did:web:feedgen.example.test",
            "exp": expires_at,
            "lxm": method,
        }))
        .unwrap(),
    );
    let signed = format!("{header}.{claims}");
    let signature: p256::ecdsa::Signature = key.sign(signed.as_bytes());
    format!("{signed}.{}", URL_SAFE_NO_PAD.encode(signature.to_bytes()))
}

#[tokio::test]
async fn get_moderation_post_thread_serves_mixed_custody_across_served_boundaries() {
    use crate::{
        readiness::ReconciliationOutcome,
        space_mac::MacVerifiedCommit,
        space_record::{encode_record, record_cid},
        space_set_hash::{RecordPath, SetHashState, set_hash_element},
        store::{PdsSpaceMember, VerifiedSpaceRecord, VerifiedSpaceTarget},
    };

    let boundary_bebop = "did:web:stratos.example.test/bebop";
    let boundary_syndicate = "did:web:stratos.example.test/red-dragon";
    let space_syndicate =
        "at:space/did:web:stratos.example.test/zone.stratos.space.feed/red-dragon";
    let mod_did = "did:web:coop.roost.test";
    let mod_key = SigningKey::from_bytes((&[17_u8; 32]).into()).unwrap();
    let member_key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;

    let root_uri = "at://did:plc:spike/zone.stratos.feed.post/jupiter-jazz";
    let space_reply_uri =
        format!("{space_syndicate}/did:plc:vicious/zone.stratos.feed.post/sympathy");
    let leaf_uri = "at://did:plc:spike/zone.stratos.feed.post/real-folk";
    let blob_cid_val = blob_cid(b"bebop-moderation-attachment");

    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
    store
        .apply_actor_page(ActorPage {
            authority_did: "did:web:stratos.example.test".to_owned(),
            actor_did: "did:plc:spike".to_owned(),
            sequence: 1,
            upserts: vec![
                ProjectionPost {
                    uri: root_uri.to_owned(),
                    author_did: "did:plc:spike".to_owned(),
                    cid: "bafyroot".to_owned(),
                    sort_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                    record_json: br#"{"$type":"zone.stratos.feed.post","text":"Root"}"#.to_vec(),
                    blob_refs_json: serde_json::to_vec(&serde_json::json!([
                        { "cid": blob_cid_val, "mimeType": "image/png" }
                    ]))
                    .unwrap(),
                    boundaries: vec![boundary_bebop.to_owned()],
                },
                ProjectionPost {
                    uri: leaf_uri.to_owned(),
                    author_did: "did:plc:spike".to_owned(),
                    cid: "bafyleaf".to_owned(),
                    sort_at: "1998-04-03T00:00:03.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:03.000Z".to_owned(),
                    retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "Leaf",
                        "reply": {
                            "parent": { "uri": space_reply_uri, "cid": "bafyspace" },
                            "root": { "uri": root_uri, "cid": "bafyroot" }
                        }
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![boundary_bebop.to_owned()],
                },
            ],
            deletes: Vec::new(),
            updated_at: "1998-04-03T00:00:03.000Z".to_owned(),
            interactions: crate::store::InteractionChanges::default(),
        })
        .unwrap();

    let lifecycle = Arc::new(
        ControlLifecycle::for_authority(
            ProjectionReader::new(store),
            Arc::clone(&readiness),
            "did:web:stratos.example.test",
        )
        .unwrap(),
    );
    lifecycle
        .replace_pds_space_members(
            boundary_syndicate,
            vec![PdsSpaceMember {
                did: "did:plc:vicious".to_owned(),
            }],
            "1998-04-03T00:00:00.000Z",
        )
        .unwrap();
    let mut state = SetHashState::empty();
    let path = RecordPath::parse("zone.stratos.feed.post", "sympathy").unwrap();
    let value = serde_json::json!({
        "$type": "zone.stratos.feed.post",
        "text": "Syndicate space reply",
        "createdAt": "1998-04-03T00:00:02.000Z",
        "reply": {
            "parent": { "uri": root_uri, "cid": "bafyroot" },
            "root": { "uri": root_uri, "cid": "bafyroot" }
        }
    });
    let cid = record_cid(&encode_record(&value).unwrap());
    state.add(&set_hash_element(&path, &cid));
    let target = VerifiedSpaceTarget {
        boundary: boundary_syndicate.to_owned(),
        space_uri: space_syndicate.to_owned(),
        actor_did: "did:plc:vicious".to_owned(),
        host: "https://pds.example.test".to_owned(),
        generation: lifecycle
            .pds_member_generation(boundary_syndicate, "did:plc:vicious")
            .unwrap()
            .unwrap(),
    };
    let commit = MacVerifiedCommit::for_tests(
        "did:plc:vicious",
        space_syndicate,
        "3jzfcijpj2z2b",
        state.digest(),
    );
    lifecycle
        .replace_verified_space_repo(
            &target,
            &commit,
            &[VerifiedSpaceRecord {
                path,
                cid,
                value: Some(value),
            }],
            "2998-04-04T00:00:00.000Z",
            "1998-04-03T00:00:02.000Z",
        )
        .unwrap();
    // Only enroll a regular member in boundary_bebop; moderation DID has NO viewer enrollment.
    lifecycle
        .apply_viewer_authorization(
            crate::authorization::ViewerAuthorization {
                did: "did:plc:faye".to_owned(),
                boundaries: vec![boundary_bebop.to_owned()],
                expires_at: u64::MAX,
            },
            1,
        )
        .unwrap();
    lifecycle.session_established();
    lifecycle.mark_labels_current();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        ReconciliationOutcome {
            errors: 0,
            truncated: false,
        },
    ));

    let feeds = FeedRegistry::new([
        FeedDescription {
            id: "bebop".to_owned(),
            boundary: boundary_bebop.to_owned(),
            display_name: Some("Bebop".to_owned()),
            description: None,
        },
        FeedDescription {
            id: "red-dragon".to_owned(),
            boundary: boundary_syndicate.to_owned(),
            display_name: Some("Red Dragon".to_owned()),
            description: None,
        },
    ])
    .unwrap();
    let mut cfg = config();
    cfg.moderation_service_dids = std::collections::BTreeSet::from([mod_did.to_owned()]);
    let resolver: Arc<dyn IdentityKeyResolver> =
        Arc::new(MultiIssuerResolver(std::collections::HashMap::from([
            (mod_did.to_owned(), did_key(&mod_key)),
            ("did:plc:faye".to_owned(), did_key(&member_key)),
        ])));
    let verifier = FeedRequestVerifier::new(
        "did:web:feedgen.example.test",
        [
            "zone.stratos.feedgen.getFeed".to_owned(),
            "zone.stratos.feedgen.getBlob".to_owned(),
            "zone.stratos.feedgen.getPosts".to_owned(),
            "zone.stratos.feedgen.getPostThread".to_owned(),
            "zone.stratos.feedgen.listNotifications".to_owned(),
        ],
        resolver,
    );
    let blobs = Arc::new(
        BlobService::new(
            Arc::new(Mutex::new(
                BlobCache::new(1024, Duration::from_secs(60)).unwrap(),
            )),
            Arc::new(StaticBlobUpstream(b"space cowboy".to_vec())),
            1,
        )
        .unwrap(),
    );
    let app = router_with_feed_with_request_limit(
        ServerState {
            config: cfg,
            feeds,
            readiness,
            pds_space_sync: None,
        },
        Arc::clone(&lifecycle),
        verifier,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        Some(blobs),
        None,
        Arc::new(FeedTelemetry::disabled()),
    );

    let mod_jwt = format!(
        "Bearer {}",
        jwt_for_issuer(
            mod_did,
            &mod_key,
            expires_at,
            "zone.stratos.feedgen.getModerationPostThread",
        )
    );
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("uri", &space_reply_uri)
        .finish();
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/xrpc/zone.stratos.feedgen.getModerationPostThread?{query}"
                ))
                .header("authorization", &mod_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers()["cache-control"], "private, no-store");
    assert_eq!(response.headers()["vary"], "Authorization");
    let body: serde_json::Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["thread"]["post"]["uri"], space_reply_uri);
    assert_eq!(
        body["thread"]["post"]["boundaries"],
        serde_json::json!([boundary_syndicate])
    );
    assert_eq!(body["thread"]["post"]["viewer"], serde_json::json!({}));
    assert_eq!(body["thread"]["parent"]["post"]["uri"], root_uri);
    assert_eq!(
        body["thread"]["parent"]["post"]["boundaries"],
        serde_json::json!([boundary_bebop])
    );
    assert_eq!(body["thread"]["replies"][0]["post"]["uri"], leaf_uri);

    // Moderation JWT must be rejected on viewer endpoints.
    for viewer_path in [
        "/xrpc/zone.stratos.feedgen.getFeed?feed=bebop".to_owned(),
        format!("/xrpc/zone.stratos.feedgen.getPosts?uris={root_uri}"),
        format!("/xrpc/zone.stratos.feedgen.getPostThread?{query}"),
        format!("/xrpc/zone.stratos.feedgen.getBlob?uri={root_uri}&cid={blob_cid_val}"),
    ] {
        let rejected = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(&viewer_path)
                    .header("authorization", &mod_jwt)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(
            rejected.status(),
            StatusCode::UNAUTHORIZED,
            "path={viewer_path}"
        );
        let rejected_body: serde_json::Value =
            serde_json::from_slice(&rejected.into_body().collect().await.unwrap().to_bytes())
                .unwrap();
        assert_eq!(rejected_body["error"], "BadJwtLexiconMethod");
    }

    // Taken-down focal post is hard-deleted by feedgen and returns 400 NotFound.
    lifecycle
        .apply_label_page(
            &crate::moderation_label::LabelPage {
                cursor: 1,
                labels: vec![crate::moderation_label::ModerationLabel {
                    seq: 1,
                    subject: crate::moderation_label::LabelSubject::Record {
                        uri: root_uri.to_owned(),
                        author_did: "did:plc:spike".to_owned(),
                    },
                    neg: false,
                }],
                skipped_subjects: 0,
            },
            "2026-11-01T00:00:00.000Z",
        )
        .unwrap();
    let root_query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("uri", root_uri)
        .finish();
    let taken_down = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/xrpc/zone.stratos.feedgen.getModerationPostThread?{root_query}"
                ))
                .header("authorization", &mod_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(taken_down.status(), StatusCode::BAD_REQUEST);
    let taken_down_body: serde_json::Value =
        serde_json::from_slice(&taken_down.into_body().collect().await.unwrap().to_bytes())
            .unwrap();
    assert_eq!(taken_down_body["error"], "NotFound");

    // Unready feedgen returns 503 FeedNotReady.
    lifecycle.mark_read_unavailable();
    let unready = app
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/xrpc/zone.stratos.feedgen.getModerationPostThread?{query}"
                ))
                .header("authorization", &mod_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unready.status(), StatusCode::SERVICE_UNAVAILABLE);
    let unready_body: serde_json::Value =
        serde_json::from_slice(&unready.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(unready_body["error"], "FeedNotReady");
}

#[tokio::test]
async fn get_moderation_post_thread_fails_closed_with_uniform_401_and_validates_params() {
    let mod_did = "did:web:coop.roost.test";
    let mod_key = SigningKey::from_bytes((&[17_u8; 32]).into()).unwrap();
    let member_key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let stranger_did = "did:plc:stranger";
    let stranger_key = SigningKey::from_bytes((&[19_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;

    let build_app = |allowed_mods: std::collections::BTreeSet<String>| {
        let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
        let lifecycle = Arc::new(ControlLifecycle::new(
            ProjectionReader::new(
                EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap(),
            ),
            Arc::clone(&readiness),
        ));
        lifecycle
            .apply_viewer_authorization(
                crate::authorization::ViewerAuthorization {
                    did: "did:plc:faye".to_owned(),
                    boundaries: vec!["bebop".to_owned()],
                    expires_at: u64::MAX,
                },
                1,
            )
            .unwrap();
        lifecycle.session_established();
        lifecycle.mark_labels_current();
        let generation = lifecycle.begin_reconciliation();
        assert!(lifecycle.complete_reconciliation(
            generation,
            crate::readiness::ReconciliationOutcome {
                errors: 0,
                truncated: false,
            },
        ));
        let mut cfg = config();
        cfg.moderation_service_dids = allowed_mods;
        let resolver: Arc<dyn IdentityKeyResolver> =
            Arc::new(MultiIssuerResolver(std::collections::HashMap::from([
                (mod_did.to_owned(), did_key(&mod_key)),
                ("did:plc:faye".to_owned(), did_key(&member_key)),
                (stranger_did.to_owned(), did_key(&stranger_key)),
            ])));
        let verifier = FeedRequestVerifier::new(
            "did:web:feedgen.example.test",
            [
                "zone.stratos.feedgen.getFeed".to_owned(),
                "zone.stratos.feedgen.getPostThread".to_owned(),
            ],
            resolver,
        );
        router_with_feed_with_request_limit(
            ServerState {
                config: cfg,
                feeds: feeds(),
                readiness,
                pds_space_sync: None,
            },
            lifecycle,
            verifier,
            super::MAX_CONCURRENT_FEED_REQUESTS,
            None,
            None,
            Arc::new(FeedTelemetry::disabled()),
        )
    };

    let app = build_app(std::collections::BTreeSet::from([mod_did.to_owned()]));
    let target = "/xrpc/zone.stratos.feedgen.getModerationPostThread?uri=at://did:plc:spike/zone.stratos.feed.post/missing";

    let mod_jwt = format!(
        "Bearer {}",
        jwt_for_issuer(
            mod_did,
            &mod_key,
            expires_at,
            "zone.stratos.feedgen.getModerationPostThread",
        )
    );
    let wrong_lxm_jwt = format!(
        "Bearer {}",
        jwt_for_issuer(
            mod_did,
            &mod_key,
            expires_at,
            "zone.stratos.feedgen.getPostThread",
        )
    );
    let member_jwt = format!(
        "Bearer {}",
        jwt_for_issuer(
            "did:plc:faye",
            &member_key,
            expires_at,
            "zone.stratos.feedgen.getModerationPostThread",
        )
    );
    let stranger_jwt = format!(
        "Bearer {}",
        jwt_for_issuer(
            stranger_did,
            &stranger_key,
            expires_at,
            "zone.stratos.feedgen.getModerationPostThread",
        )
    );

    for (label, auth) in [
        ("missing auth", None),
        ("wrong lxm", Some(wrong_lxm_jwt.as_str())),
        ("enrolled member", Some(member_jwt.as_str())),
        ("stranger", Some(stranger_jwt.as_str())),
    ] {
        let mut req = Request::builder().uri(target);
        if let Some(auth) = auth {
            req = req.header("authorization", auth);
        }
        let res = app
            .clone()
            .oneshot(req.body(Body::empty()).unwrap())
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::UNAUTHORIZED, "{label}");
        let body: serde_json::Value =
            serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(
            body,
            serde_json::json!({ "error": "AuthRequired", "message": "authentication failed" }),
            "{label}"
        );
    }

    // Empty allowlist must fail closed even for mod_did.
    let empty_app = build_app(std::collections::BTreeSet::new());
    let empty_res = empty_app
        .oneshot(
            Request::builder()
                .uri(target)
                .header("authorization", &mod_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(empty_res.status(), StatusCode::UNAUTHORIZED);
    let empty_body: serde_json::Value =
        serde_json::from_slice(&empty_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(
        empty_body,
        serde_json::json!({ "error": "AuthRequired", "message": "authentication failed" })
    );

    // Invalid params check.
    let legacy_uri = "at://did:web:stratos.example.test/space/zone.stratos.space.feed/bebop/did:plc:spike/zone.stratos.feed.post/legacy";
    for query in [
        "".to_owned(),
        "?".to_owned(),
        "?uri=".to_owned(),
        "?uri=not-a-uri".to_owned(),
        format!("?uri={legacy_uri}"),
        "?uri=at://did:plc:spike/zone.stratos.feed.post/a&depth=11".to_owned(),
        "?uri=at://did:plc:spike/zone.stratos.feed.post/a&parentHeight=81".to_owned(),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/xrpc/zone.stratos.feedgen.getModerationPostThread{query}"
                    ))
                    .header("authorization", &mod_jwt)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "query={query}");
        let body: serde_json::Value =
            serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(body["error"], "InvalidRequest");
    }
}

#[tokio::test]
async fn list_notifications_endpoint_serves_notifications_enforces_params_auth_and_readiness() {
    let key = SigningKey::from_bytes(&[17; 32].into()).unwrap();
    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
    let faye_post = "at://did:plc:faye/zone.stratos.feed.post/redtail";
    let spike_reply = "at://did:plc:spike/zone.stratos.feed.post/reply-1";
    let jet_like = "at://did:plc:jet/app.bsky.feed.like/like-1";
    let vicious_reply = "at://did:plc:vicious/zone.stratos.feed.post/syndicate";
    store
        .apply_actor_page(ActorPage {
            authority_did: "did:web:stratos.example.test".to_owned(),
            actor_did: "did:plc:faye".to_owned(),
            sequence: 1,
            upserts: vec![ProjectionPost {
                uri: faye_post.to_owned(),
                author_did: "did:plc:faye".to_owned(),
                cid: "bafyfaye1".to_owned(),
                sort_at: "1998-04-03T00:00:01.000Z".to_owned(),
                indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
                retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                record_json: br#"{"text":"Red Tail"}"#.to_vec(),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec!["bebop".to_owned(), "reddragon".to_owned()],
            }],
            deletes: Vec::new(),
            updated_at: "1998-04-03T00:00:01.000Z".to_owned(),
            interactions: crate::store::InteractionChanges::default(),
        })
        .unwrap();
    store
        .apply_actor_page(ActorPage {
            authority_did: "did:web:stratos.example.test".to_owned(),
            actor_did: "did:plc:spike".to_owned(),
            sequence: 1,
            upserts: vec![ProjectionPost {
                uri: spike_reply.to_owned(),
                author_did: "did:plc:spike".to_owned(),
                cid: "bafyspike1".to_owned(),
                sort_at: "1998-04-03T00:00:03.000Z".to_owned(),
                indexed_at: "1998-04-03T00:00:03.000Z".to_owned(),
                retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                record_json: serde_json::to_vec(&serde_json::json!({
                    "$type": "zone.stratos.feed.post",
                    "text": "Bang",
                    "reply": {
                        "parent": { "uri": faye_post, "cid": "bafyfaye1" },
                        "root": { "uri": faye_post, "cid": "bafyfaye1" }
                    }
                }))
                .unwrap(),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec!["bebop".to_owned()],
            }],
            deletes: Vec::new(),
            updated_at: "1998-04-03T00:00:03.000Z".to_owned(),
            interactions: crate::store::InteractionChanges::default(),
        })
        .unwrap();
    store
        .apply_actor_page(ActorPage {
            authority_did: "did:web:stratos.example.test".to_owned(),
            actor_did: "did:plc:jet".to_owned(),
            sequence: 1,
            upserts: Vec::new(),
            deletes: Vec::new(),
            updated_at: "1998-04-03T00:00:02.000Z".to_owned(),
            interactions: crate::store::InteractionChanges {
                upserts: vec![crate::store::ProjectionInteraction {
                    uri: jet_like.to_owned(),
                    actor_did: "did:plc:jet".to_owned(),
                    kind: crate::store::InteractionKind::Like,
                    subject_uri: faye_post.to_owned(),
                    boundary: "bebop".to_owned(),
                    indexed_at: "1998-04-03T00:00:02.000Z".to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                }],
                deletes: Vec::new(),
            },
        })
        .unwrap();
    store
        .apply_actor_page(ActorPage {
            authority_did: "did:web:stratos.example.test".to_owned(),
            actor_did: "did:plc:vicious".to_owned(),
            sequence: 1,
            upserts: vec![ProjectionPost {
                uri: vicious_reply.to_owned(),
                author_did: "did:plc:vicious".to_owned(),
                cid: "bafyvicious1".to_owned(),
                sort_at: "1998-04-03T00:00:04.000Z".to_owned(),
                indexed_at: "1998-04-03T00:00:04.000Z".to_owned(),
                retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                record_json: serde_json::to_vec(&serde_json::json!({
                    "$type": "zone.stratos.feed.post",
                    "text": "Out of boundary",
                    "reply": {
                        "parent": { "uri": faye_post, "cid": "bafyfaye1" },
                        "root": { "uri": faye_post, "cid": "bafyfaye1" }
                    }
                }))
                .unwrap(),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec!["reddragon".to_owned()],
            }],
            deletes: Vec::new(),
            updated_at: "1998-04-03T00:00:04.000Z".to_owned(),
            interactions: crate::store::InteractionChanges::default(),
        })
        .unwrap();

    let lifecycle = Arc::new(ControlLifecycle::new(
        ProjectionReader::new(store),
        Arc::clone(&readiness),
    ));
    lifecycle
        .apply_viewer_authorization(
            crate::authorization::ViewerAuthorization {
                did: "did:plc:faye".to_owned(),
                boundaries: vec!["bebop".to_owned()],
                expires_at: u64::MAX,
            },
            1,
        )
        .unwrap();
    lifecycle.session_established();
    lifecycle.mark_labels_current();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        crate::readiness::ReconciliationOutcome {
            errors: 0,
            truncated: false,
        },
    ));
    let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(&key)));
    let verifier = FeedRequestVerifier::new(
        "did:web:feedgen.example.test",
        [
            "zone.stratos.feedgen.getFeed".to_owned(),
            "zone.stratos.feedgen.listNotifications".to_owned(),
        ],
        resolver,
    );
    let app = router_with_feed_with_request_limit(
        ServerState {
            config: config(),
            feeds: feeds(),
            readiness: Arc::clone(&readiness),
            pds_space_sync: None,
        },
        Arc::clone(&lifecycle),
        verifier,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        Arc::new(FeedTelemetry::disabled()),
    );
    let exp = time::OffsetDateTime::now_utc().unix_timestamp() as u64 + 60;
    let notif_jwt = format!(
        "Bearer {}",
        jwt_for(&key, exp, "zone.stratos.feedgen.listNotifications")
    );
    let feed_jwt = format!(
        "Bearer {}",
        jwt_for(&key, exp, "zone.stratos.feedgen.getFeed")
    );

    // Both bare path and `?` succeed with defaults and omit out-of-boundary items.
    for path in [
        "/xrpc/zone.stratos.feedgen.listNotifications",
        "/xrpc/zone.stratos.feedgen.listNotifications?",
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(path)
                    .header("authorization", &notif_jwt)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK, "path={path}");
        assert_eq!(res.headers()["cache-control"], "private, no-store");
        let body: serde_json::Value =
            serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(body["notifications"].as_array().unwrap().len(), 2);
        assert_eq!(body["notifications"][0]["uri"], spike_reply);
        assert_eq!(body["notifications"][0]["reason"], "reply");
        assert_eq!(body["notifications"][1]["uri"], jet_like);
        assert_eq!(body["notifications"][1]["reason"], "like");
    }

    // Pagination with limit=1 and cursor.
    let page1_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.listNotifications?limit=1")
                .header("authorization", &notif_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(page1_res.status(), StatusCode::OK);
    let page1_body: serde_json::Value =
        serde_json::from_slice(&page1_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(page1_body["notifications"][0]["uri"], spike_reply);
    let cursor = page1_body["cursor"].as_str().unwrap();

    let page2_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/xrpc/zone.stratos.feedgen.listNotifications?limit=1&cursor={cursor}"
                ))
                .header("authorization", &notif_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(page2_res.status(), StatusCode::OK);
    let page2_body: serde_json::Value =
        serde_json::from_slice(&page2_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(page2_body["notifications"][0]["uri"], jet_like);
    let cursor2 = page2_body["cursor"].as_str().unwrap();

    let page3_res = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/xrpc/zone.stratos.feedgen.listNotifications?limit=1&cursor={cursor2}"
                ))
                .header("authorization", &notif_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(page3_res.status(), StatusCode::OK);
    let page3_body: serde_json::Value =
        serde_json::from_slice(&page3_res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(page3_body["notifications"], serde_json::json!([]));
    assert!(page3_body.get("cursor").is_none());

    // Invalid parameters -> 400 InvalidRequest.
    let huge_cursor = "a".repeat(super::MAX_CURSOR_BYTES + 1);
    for query in [
        "?limit=0".to_owned(),
        "?limit=101".to_owned(),
        "?limit=notanumber".to_owned(),
        format!("?cursor={huge_cursor}"),
    ] {
        let res = app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(format!(
                        "/xrpc/zone.stratos.feedgen.listNotifications{query}"
                    ))
                    .header("authorization", &notif_jwt)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::BAD_REQUEST, "query={query}");
        assert_eq!(res.headers()["cache-control"], "private, no-store");
        let body: serde_json::Value =
            serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
        assert_eq!(body["error"], "InvalidRequest");
    }

    // Wrong lxm -> 401 BadJwtLexiconMethod.
    let wrong_lxm = app
        .clone()
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.listNotifications")
                .header("authorization", &feed_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_lxm.status(), StatusCode::UNAUTHORIZED);
    assert_eq!(wrong_lxm.headers()["cache-control"], "private, no-store");
    let wrong_body: serde_json::Value =
        serde_json::from_slice(&wrong_lxm.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(wrong_body["error"], "BadJwtLexiconMethod");

    // Unready lifecycle -> 503 FeedNotReady.
    lifecycle.begin_reconciliation();
    let unready = app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.listNotifications")
                .header("authorization", &notif_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(unready.status(), StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(unready.headers()["cache-control"], "private, no-store");
    let unready_body: serde_json::Value =
        serde_json::from_slice(&unready.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(unready_body["error"], "FeedNotReady");
}

#[tokio::test]
async fn get_posts_enforces_25_uri_limit_filters_served_boundaries_and_omits_hidden_expired_takedown()
 {
    let key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;
    let bebop = "did:web:stratos.example.test/bebop";
    let red_dragon = "did:web:stratos.example.test/red-dragon";

    let multi_uri = "at://did:plc:spike/zone.stratos.feed.post/swordfish";
    let forbidden_uri = "at://did:plc:spike/zone.stratos.feed.post/jupiter";
    let expired_uri = "at://did:plc:spike/zone.stratos.feed.post/expired";
    let takedown_uri = "at://did:plc:spike/zone.stratos.feed.post/takedown";

    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
    store
        .apply_actor_page(ActorPage {
            authority_did: "did:web:stratos.example.test".to_owned(),
            actor_did: "did:plc:spike".to_owned(),
            sequence: 1,
            upserts: vec![
                ProjectionPost {
                    uri: multi_uri.to_owned(),
                    author_did: "did:plc:spike".to_owned(),
                    cid: "bafymulti".to_owned(),
                    sort_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                    record_json: br#"{"$type":"zone.stratos.feed.post","text":"Both"}"#.to_vec(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned(), red_dragon.to_owned()],
                },
                ProjectionPost {
                    uri: forbidden_uri.to_owned(),
                    author_did: "did:plc:spike".to_owned(),
                    cid: "bafyforbidden".to_owned(),
                    sort_at: "1998-04-03T00:00:02.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:02.000Z".to_owned(),
                    retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                    record_json: br#"{"$type":"zone.stratos.feed.post","text":"Red Dragon"}"#
                        .to_vec(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![red_dragon.to_owned()],
                },
                ProjectionPost {
                    uri: expired_uri.to_owned(),
                    author_did: "did:plc:spike".to_owned(),
                    cid: "bafyexpired".to_owned(),
                    sort_at: "1998-04-03T00:00:03.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:03.000Z".to_owned(),
                    retained_at: "1998-04-03T00:00:00.000Z".to_owned(),
                    record_json: br#"{"$type":"zone.stratos.feed.post","text":"Expired"}"#.to_vec(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                },
                ProjectionPost {
                    uri: takedown_uri.to_owned(),
                    author_did: "did:plc:spike".to_owned(),
                    cid: "bafytakedown".to_owned(),
                    sort_at: "1998-04-03T00:00:04.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:04.000Z".to_owned(),
                    retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                    record_json: br#"{"$type":"zone.stratos.feed.post","text":"Takedown"}"#
                        .to_vec(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                },
            ],
            deletes: Vec::new(),
            updated_at: "1998-04-03T00:00:04.000Z".to_owned(),
            interactions: crate::store::InteractionChanges::default(),
        })
        .unwrap();

    let lifecycle = Arc::new(
        ControlLifecycle::for_authority(
            ProjectionReader::new(store),
            Arc::clone(&readiness),
            "did:web:stratos.example.test",
        )
        .unwrap(),
    );
    lifecycle
        .apply_label_page(
            &crate::moderation_label::LabelPage {
                cursor: 1,
                labels: vec![crate::moderation_label::ModerationLabel {
                    seq: 1,
                    subject: crate::moderation_label::LabelSubject::Record {
                        uri: takedown_uri.to_owned(),
                        author_did: "did:plc:spike".to_owned(),
                    },
                    neg: false,
                }],
                skipped_subjects: 0,
            },
            "2026-11-01T00:00:00.000Z",
        )
        .unwrap();
    lifecycle
        .apply_viewer_authorization(
            crate::authorization::ViewerAuthorization {
                did: "did:plc:faye".to_owned(),
                boundaries: vec![bebop.to_owned()],
                expires_at: u64::MAX,
            },
            1,
        )
        .unwrap();
    lifecycle.session_established();
    lifecycle.mark_labels_current();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        crate::readiness::ReconciliationOutcome {
            errors: 0,
            truncated: false,
        },
    ));

    // Feedgen serves BOTH bebop and red-dragon, while Faye only holds bebop.
    let both_feeds = FeedRegistry::new([
        FeedDescription {
            id: "bebop".to_owned(),
            boundary: bebop.to_owned(),
            display_name: Some("Bebop".to_owned()),
            description: None,
        },
        FeedDescription {
            id: "red-dragon".to_owned(),
            boundary: red_dragon.to_owned(),
            display_name: Some("Red Dragon".to_owned()),
            description: None,
        },
    ])
    .unwrap();
    let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(&key)));
    let verifier = FeedRequestVerifier::new(
        "did:web:feedgen.example.test",
        ["zone.stratos.feedgen.getPosts".to_owned()],
        resolver,
    );
    let app = router_with_feed_with_request_limit(
        ServerState {
            config: config(),
            feeds: both_feeds,
            readiness,
            pds_space_sync: None,
        },
        lifecycle,
        verifier,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        Arc::new(FeedTelemetry::disabled()),
    );

    let mut serializer = url::form_urlencoded::Serializer::new(String::new());
    serializer.append_pair("uris", forbidden_uri);
    serializer.append_pair("uris", expired_uri);
    serializer.append_pair("uris", takedown_uri);
    serializer.append_pair("uris", multi_uri);
    serializer.append_pair("uris", multi_uri);
    for idx in 0..20 {
        serializer.append_pair(
            "uris",
            &format!("at://did:plc:ed/zone.stratos.feed.post/missing-{idx}"),
        );
    }
    let query_25 = serializer.finish();
    let posts_jwt = format!(
        "Bearer {}",
        jwt_for(&key, expires_at, "zone.stratos.feedgen.getPosts")
    );
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!("/xrpc/zone.stratos.feedgen.getPosts?{query_25}"))
                .header("authorization", &posts_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    let body: serde_json::Value =
        serde_json::from_slice(&response.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let posts = body["posts"].as_array().unwrap();
    assert_eq!(posts.len(), 1);
    assert_eq!(posts[0]["uri"], multi_uri);
    assert_eq!(posts[0]["boundaries"], serde_json::json!([bebop]));

    let query_26 = format!("{query_25}&uris=at://did:plc:ed/zone.stratos.feed.post/overflow");
    let overflow = app
        .oneshot(
            Request::builder()
                .uri(format!("/xrpc/zone.stratos.feedgen.getPosts?{query_26}"))
                .header("authorization", &posts_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(overflow.status(), StatusCode::BAD_REQUEST);
}

#[tokio::test]
async fn get_moderation_post_thread_respects_disabled_collections_and_rejects_get_feed_lxm() {
    use crate::{
        config::InteractionPolicy,
        store::{InteractionChanges, InteractionKind, ProjectionInteraction},
    };

    let boundary = "did:web:stratos.example.test/bebop";
    let mod_did = "did:web:coop.roost.test";
    let mod_key = SigningKey::from_bytes((&[17_u8; 32]).into()).unwrap();
    let member_key = SigningKey::from_bytes((&[7_u8; 32]).into()).unwrap();
    let expires_at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_secs()
        + 60;

    let post_uri = "at://did:plc:spike/zone.stratos.feed.post/jupiter-jazz";
    let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
    let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
    store
        .apply_actor_page(ActorPage {
            authority_did: "did:web:stratos.example.test".to_owned(),
            actor_did: "did:plc:spike".to_owned(),
            sequence: 1,
            upserts: vec![ProjectionPost {
                uri: post_uri.to_owned(),
                author_did: "did:plc:spike".to_owned(),
                cid: "bafyspike".to_owned(),
                sort_at: "1998-04-03T00:00:01.000Z".to_owned(),
                indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
                retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                record_json: br#"{"$type":"zone.stratos.feed.post","text":"Bang"}"#.to_vec(),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec![boundary.to_owned()],
            }],
            deletes: Vec::new(),
            updated_at: "1998-04-03T00:00:01.000Z".to_owned(),
            interactions: InteractionChanges {
                upserts: vec![
                    ProjectionInteraction {
                        uri: "at://did:plc:spike/app.bsky.feed.like/like-1".to_owned(),
                        actor_did: "did:plc:spike".to_owned(),
                        kind: InteractionKind::Like,
                        subject_uri: post_uri.to_owned(),
                        boundary: boundary.to_owned(),
                        indexed_at: "1998-04-03T00:00:02.000Z".to_owned(),
                        retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                    },
                    ProjectionInteraction {
                        uri: "at://did:plc:spike/app.bsky.feed.repost/repost-1".to_owned(),
                        actor_did: "did:plc:spike".to_owned(),
                        kind: InteractionKind::Repost,
                        subject_uri: post_uri.to_owned(),
                        boundary: boundary.to_owned(),
                        indexed_at: "1998-04-03T00:00:03.000Z".to_owned(),
                        retained_at: "2998-04-04T00:00:00.000Z".to_owned(),
                    },
                ],
                deletes: Vec::new(),
            },
        })
        .unwrap();

    let policy = InteractionPolicy::new([InteractionKind::Like, InteractionKind::Repost]);
    let lifecycle = Arc::new(
        ControlLifecycle::for_authority(
            ProjectionReader::new(store),
            Arc::clone(&readiness),
            "did:web:stratos.example.test",
        )
        .unwrap()
        .with_interaction_policy(policy.clone()),
    );
    lifecycle.session_established();
    lifecycle.mark_labels_current();
    let generation = lifecycle.begin_reconciliation();
    assert!(lifecycle.complete_reconciliation(
        generation,
        crate::readiness::ReconciliationOutcome {
            errors: 0,
            truncated: false,
        },
    ));

    let feeds = FeedRegistry::new([FeedDescription {
        id: "bebop".to_owned(),
        boundary: boundary.to_owned(),
        display_name: None,
        description: None,
    }])
    .unwrap();
    let mut cfg = config();
    cfg.moderation_service_dids = std::collections::BTreeSet::from([mod_did.to_owned()]);
    cfg.disabled_collections = policy;
    let resolver: Arc<dyn IdentityKeyResolver> =
        Arc::new(MultiIssuerResolver(std::collections::HashMap::from([
            (mod_did.to_owned(), did_key(&mod_key)),
            ("did:plc:faye".to_owned(), did_key(&member_key)),
        ])));
    let verifier = FeedRequestVerifier::new(
        "did:web:feedgen.example.test",
        [
            "zone.stratos.feedgen.getFeed".to_owned(),
            "zone.stratos.feedgen.listNotifications".to_owned(),
        ],
        resolver,
    );
    let app = router_with_feed_with_request_limit(
        ServerState {
            config: cfg,
            feeds,
            readiness,
            pds_space_sync: None,
        },
        lifecycle,
        verifier,
        super::MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        Arc::new(FeedTelemetry::disabled()),
    );

    let mod_jwt = format!(
        "Bearer {}",
        jwt_for_issuer(
            mod_did,
            &mod_key,
            expires_at,
            "zone.stratos.feedgen.getModerationPostThread",
        )
    );
    let mod_get_feed_jwt = format!(
        "Bearer {}",
        jwt_for_issuer(
            mod_did,
            &mod_key,
            expires_at,
            "zone.stratos.feedgen.getFeed",
        )
    );
    let member_mod_jwt = format!(
        "Bearer {}",
        jwt_for_issuer(
            "did:plc:faye",
            &member_key,
            expires_at,
            "zone.stratos.feedgen.getModerationPostThread",
        )
    );

    let ok = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/xrpc/zone.stratos.feedgen.getModerationPostThread?uri={post_uri}"
                ))
                .header("authorization", &mod_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(ok.status(), StatusCode::OK);
    let body: serde_json::Value =
        serde_json::from_slice(&ok.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(body["thread"]["post"]["likeCount"], 0);
    assert_eq!(body["thread"]["post"]["repostCount"], 0);
    assert_eq!(body["thread"]["post"]["viewer"], serde_json::json!({}));

    let wrong_lxm = app
        .clone()
        .oneshot(
            Request::builder()
                .uri(format!(
                    "/xrpc/zone.stratos.feedgen.getModerationPostThread?uri={post_uri}"
                ))
                .header("authorization", &mod_get_feed_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(wrong_lxm.status(), StatusCode::UNAUTHORIZED);
    let wrong_lxm_body: serde_json::Value =
        serde_json::from_slice(&wrong_lxm.into_body().collect().await.unwrap().to_bytes()).unwrap();
    assert_eq!(wrong_lxm_body["error"], "AuthRequired");

    let mod_jwt_on_notifications = app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.listNotifications")
                .header("authorization", &member_mod_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(mod_jwt_on_notifications.status(), StatusCode::UNAUTHORIZED);
    let notif_err: serde_json::Value = serde_json::from_slice(
        &mod_jwt_on_notifications
            .into_body()
            .collect()
            .await
            .unwrap()
            .to_bytes(),
    )
    .unwrap();
    assert_eq!(notif_err["error"], "BadJwtLexiconMethod");
}

#[tokio::test]
async fn list_notifications_http_suppresses_likes_with_policy_and_paginates_ties_deterministically()
{
    use crate::{
        config::InteractionPolicy,
        space_mac::MacVerifiedCommit,
        space_record::{encode_record, record_cid},
        space_set_hash::{RecordPath, SetHashState, set_hash_element},
        store::{
            InteractionChanges, InteractionKind, PdsSpaceMember, ProjectionInteraction,
            VerifiedSpaceRecord, VerifiedSpaceTarget,
        },
    };

    let key = SigningKey::from_bytes(&[17; 32].into()).unwrap();
    let authority = "did:web:stratos.example.test";
    let bebop = "did:web:stratos.example.test/bebop";
    let bebop_space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";
    let faye_post = "at://did:plc:faye/zone.stratos.feed.post/redtail";
    let tie_ts = "1998-04-03T00:05:00.000Z";

    let build_store = || {
        let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
        store
            .apply_actor_page(ActorPage {
                authority_did: authority.to_owned(),
                actor_did: "did:plc:faye".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: faye_post.to_owned(),
                    author_did: "did:plc:faye".to_owned(),
                    cid: "bafyfaye1".to_owned(),
                    sort_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: br#"{"text":"Red Tail"}"#.to_vec(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: "1998-04-03T00:00:01.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        store
            .apply_actor_page(ActorPage {
                authority_did: authority.to_owned(),
                actor_did: "did:plc:spike".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: "at://did:plc:spike/zone.stratos.feed.post/reply-tie".to_owned(),
                    author_did: "did:plc:spike".to_owned(),
                    cid: "bafyspike1".to_owned(),
                    sort_at: tie_ts.to_owned(),
                    indexed_at: tie_ts.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "Bang",
                        "reply": {
                            "parent": { "uri": faye_post, "cid": "bafyfaye1" },
                            "root": { "uri": faye_post, "cid": "bafyfaye1" }
                        }
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: tie_ts.to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![ProjectionInteraction {
                        uri: "at://did:plc:spike/app.bsky.feed.like/like-tie".to_owned(),
                        actor_did: "did:plc:spike".to_owned(),
                        kind: InteractionKind::Like,
                        subject_uri: faye_post.to_owned(),
                        boundary: bebop.to_owned(),
                        indexed_at: tie_ts.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    }],
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        store
            .replace_pds_space_members(
                bebop,
                vec![PdsSpaceMember {
                    did: "did:plc:jet".to_owned(),
                }],
                "1998-04-03T00:00:00.000Z",
            )
            .unwrap();
        let mut state = SetHashState::empty();
        let reply_path = RecordPath::parse("zone.stratos.feed.post", "space-reply").unwrap();
        let reply_val = serde_json::json!({
            "$type": "zone.stratos.feed.post",
            "text": "Space reply",
            "createdAt": tie_ts,
            "reply": {
                "parent": { "uri": faye_post, "cid": "bafyfaye1" },
                "root": { "uri": faye_post, "cid": "bafyfaye1" }
            }
        });
        let reply_cid = record_cid(&encode_record(&reply_val).unwrap());
        state.add(&set_hash_element(&reply_path, &reply_cid));
        let like_path = RecordPath::parse("app.bsky.feed.like", "space-like").unwrap();
        let like_val = serde_json::json!({
            "$type": "app.bsky.feed.like",
            "subject": { "uri": faye_post, "cid": "bafyfaye1" },
            "createdAt": tie_ts
        });
        let like_cid = record_cid(&encode_record(&like_val).unwrap());
        state.add(&set_hash_element(&like_path, &like_cid));
        let target = VerifiedSpaceTarget {
            boundary: bebop.to_owned(),
            space_uri: bebop_space.to_owned(),
            actor_did: "did:plc:jet".to_owned(),
            host: "https://pds.example.test".to_owned(),
            generation: store
                .pds_member_generation(bebop, "did:plc:jet")
                .unwrap()
                .unwrap(),
        };
        let commit = MacVerifiedCommit::for_tests(
            "did:plc:jet",
            bebop_space,
            "3jzfcijpj2z2a",
            state.digest(),
        );
        store
            .replace_verified_space_repo(
                &target,
                &commit,
                &[
                    VerifiedSpaceRecord {
                        path: like_path,
                        cid: like_cid,
                        value: Some(like_val),
                    },
                    VerifiedSpaceRecord {
                        path: reply_path,
                        cid: reply_cid,
                        value: Some(reply_val),
                    },
                ],
                "2098-05-03T00:00:00.000Z",
                tie_ts,
            )
            .unwrap();
        store
    };

    let build_app = |policy: InteractionPolicy| {
        let readiness = Arc::new(Mutex::new(FeedReadinessGate::default()));
        let lifecycle = Arc::new(
            ControlLifecycle::new(ProjectionReader::new(build_store()), Arc::clone(&readiness))
                .with_interaction_policy(policy.clone()),
        );
        lifecycle
            .apply_viewer_authorization(
                crate::authorization::ViewerAuthorization {
                    did: "did:plc:faye".to_owned(),
                    boundaries: vec![bebop.to_owned()],
                    expires_at: u64::MAX,
                },
                1,
            )
            .unwrap();
        lifecycle.session_established();
        lifecycle.mark_labels_current();
        let generation = lifecycle.begin_reconciliation();
        assert!(lifecycle.complete_reconciliation(
            generation,
            crate::readiness::ReconciliationOutcome {
                errors: 0,
                truncated: false,
            },
        ));
        let feeds = FeedRegistry::new([FeedDescription {
            id: "bebop".to_owned(),
            boundary: bebop.to_owned(),
            display_name: None,
            description: None,
        }])
        .unwrap();
        let mut cfg = config();
        cfg.disabled_collections = policy;
        let resolver: Arc<dyn IdentityKeyResolver> = Arc::new(StaticResolver(did_key(&key)));
        let verifier = FeedRequestVerifier::new(
            "did:web:feedgen.example.test",
            ["zone.stratos.feedgen.listNotifications".to_owned()],
            resolver,
        );
        router_with_feed_with_request_limit(
            ServerState {
                config: cfg,
                feeds,
                readiness,
                pds_space_sync: None,
            },
            lifecycle,
            verifier,
            super::MAX_CONCURRENT_FEED_REQUESTS,
            None,
            None,
            Arc::new(FeedTelemetry::disabled()),
        )
    };

    let exp = time::OffsetDateTime::now_utc().unix_timestamp() as u64 + 60;
    let notif_jwt = format!(
        "Bearer {}",
        jwt_for(&key, exp, "zone.stratos.feedgen.listNotifications")
    );

    // Default policy: paginate 4 tied items with limit=1 and verify deterministic tie order without duplicates.
    let open_app = build_app(InteractionPolicy::default());
    let mut collected = Vec::new();
    let mut cursor: Option<String> = None;
    loop {
        let uri = match &cursor {
            Some(c) => format!(
                "/xrpc/zone.stratos.feedgen.listNotifications?limit=1&cursor={}",
                url::form_urlencoded::byte_serialize(c.as_bytes()).collect::<String>()
            ),
            None => "/xrpc/zone.stratos.feedgen.listNotifications?limit=1".to_owned(),
        };
        let res = open_app
            .clone()
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .header("authorization", &notif_jwt)
                    .body(Body::empty())
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let body: serde_json::Value =
            serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
        for item in body["notifications"].as_array().unwrap() {
            collected.push(item["uri"].as_str().unwrap().to_owned());
        }
        cursor = body["cursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    assert_eq!(
        collected,
        vec![
            "at://did:plc:spike/app.bsky.feed.like/like-tie".to_owned(),
            "at://did:plc:spike/zone.stratos.feed.post/reply-tie".to_owned(),
            format!("{bebop_space}/did:plc:jet/app.bsky.feed.like/space-like"),
            format!("{bebop_space}/did:plc:jet/zone.stratos.feed.post/space-reply"),
        ]
    );

    // FEEDGEN_DISABLED_COLLECTIONS=app.bsky.feed.like suppresses both stratos & space like rows.
    let likes_disabled_app = build_app(InteractionPolicy::new([InteractionKind::Like]));
    let res = likes_disabled_app
        .oneshot(
            Request::builder()
                .uri("/xrpc/zone.stratos.feedgen.listNotifications")
                .header("authorization", &notif_jwt)
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert_eq!(res.status(), StatusCode::OK);
    let body: serde_json::Value =
        serde_json::from_slice(&res.into_body().collect().await.unwrap().to_bytes()).unwrap();
    let uris: Vec<&str> = body["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .map(|n| n["uri"].as_str().unwrap())
        .collect();
    assert_eq!(
        uris,
        vec![
            "at://did:plc:spike/zone.stratos.feed.post/reply-tie",
            &format!("{bebop_space}/did:plc:jet/zone.stratos.feed.post/space-reply"),
        ]
    );
}
