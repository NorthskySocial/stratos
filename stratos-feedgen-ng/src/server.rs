use std::sync::{Arc, Mutex};

use axum::{
    Json, Router,
    body::Body,
    extract::{RawQuery, Request, State},
    http::{HeaderMap, HeaderValue, StatusCode, header},
    middleware::{self, Next},
    response::{IntoResponse, Response},
    routing::get,
};
use serde::{Deserialize, Serialize};
use time::OffsetDateTime;
use tokio::{sync::Semaphore, time::timeout};

use crate::{
    auth::{FeedRequestVerifier, IdentityKeyResolver},
    authority::AuthorityClient,
    blob_service::{BlobService, BlobServiceError},
    config::FeedgenConfig,
    feed_service::{FeedQuery, FeedServiceError},
    feeds::{FeedDescription, FeedRegistry},
    lifecycle::ControlLifecycle,
    pds_space_scheduler::{PdsSpacePass, PdsSpaceSyncStatus},
    readiness::FeedReadinessGate,
    telemetry::FeedTelemetry,
};

mod authorization;
mod blob;
mod feed;
mod identity;
mod moderation;
mod notifications;
mod posts;
mod response;
mod thread;
mod viewer_request;

use authorization::ensure_viewer_authorization;
#[cfg(test)]
use blob::blob_mime;
use blob::get_blob;
use feed::{feed_error, get_feed};
use identity::{
    describe_feed, did_document, feed_describe_feed, feed_did_document, feed_health, health,
};
use moderation::get_moderation_post_thread;
use notifications::list_notifications;
use posts::get_posts;
use response::{current_timestamp, private_bytes, private_json, xrpc_error};
use thread::{get_post_thread, parse_thread_request};
use viewer_request::{
    admit_request, invalid_request, run_blocking_read, serve_viewer_read, verify_viewer,
};

pub(super) struct ServerState {
    pub(super) config: FeedgenConfig,
    pub(super) feeds: FeedRegistry,
    pub(super) readiness: Arc<Mutex<FeedReadinessGate>>,
    pub(super) pds_space_sync: Option<Arc<Mutex<PdsSpaceSyncStatus>>>,
}

pub type RuntimeVerifier = FeedRequestVerifier<Arc<dyn IdentityKeyResolver>>;

pub struct FeedRuntime {
    pub lifecycle: Arc<ControlLifecycle>,
    pub verifier: RuntimeVerifier,
    pub authority: Arc<dyn AuthorityClient>,
    pub pds_space_sync: Arc<Mutex<PdsSpaceSyncStatus>>,
    pub blobs: Arc<BlobService>,
    pub telemetry: Arc<FeedTelemetry>,
}

const MAX_FEED_ID_BYTES: usize = 256;
const MAX_CURSOR_BYTES: usize = 4 * 1024;
const MAX_GET_FEED_QUERY_BYTES: usize = 8 * 1024;
const MAX_CONCURRENT_FEED_REQUESTS: usize = 4;
const FEED_REQUEST_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(2);
const BOUNDARY_AUTHORIZATION_TTL_SECONDS: u64 = 300;

pub(super) struct FeedServerState {
    pub(super) server: Arc<ServerState>,
    pub(super) lifecycle: Arc<ControlLifecycle>,
    pub(super) verifier: RuntimeVerifier,
    pub(super) request_permits: Arc<Semaphore>,
    pub(super) blobs: Option<Arc<BlobService>>,
    pub(super) authority: Option<Arc<dyn AuthorityClient>>,
    pub(super) telemetry: Arc<FeedTelemetry>,
}

pub fn router(
    config: FeedgenConfig,
    feeds: FeedRegistry,
    readiness: Arc<Mutex<FeedReadinessGate>>,
) -> Router {
    let state = Arc::new(ServerState {
        config,
        feeds,
        readiness,
        pds_space_sync: None,
    });
    Router::new()
        .route("/health", get(health))
        .route("/.well-known/did.json", get(did_document))
        .route(
            "/xrpc/zone.stratos.feedgen.describeFeed",
            get(describe_feed),
        )
        .with_state(state)
        .layer(middleware::from_fn_with_state(
            Arc::new(FeedTelemetry::disabled()),
            record_http_request,
        ))
}

pub fn router_with_feed(
    config: FeedgenConfig,
    feeds: FeedRegistry,
    readiness: Arc<Mutex<FeedReadinessGate>>,
    lifecycle: Arc<ControlLifecycle>,
    verifier: RuntimeVerifier,
) -> Router {
    router_with_feed_with_request_limit(
        ServerState {
            config,
            feeds,
            readiness,
            pds_space_sync: None,
        },
        lifecycle,
        verifier,
        MAX_CONCURRENT_FEED_REQUESTS,
        None,
        None,
        Arc::new(FeedTelemetry::disabled()),
    )
}

pub fn router_with_feed_with_pds_space_sync(
    config: FeedgenConfig,
    feeds: FeedRegistry,
    readiness: Arc<Mutex<FeedReadinessGate>>,
    runtime: FeedRuntime,
) -> Router {
    router_with_feed_with_request_limit(
        ServerState {
            config,
            feeds,
            readiness,
            pds_space_sync: Some(runtime.pds_space_sync),
        },
        runtime.lifecycle,
        runtime.verifier,
        MAX_CONCURRENT_FEED_REQUESTS,
        Some(runtime.blobs),
        Some(runtime.authority),
        runtime.telemetry,
    )
}

fn router_with_feed_with_request_limit(
    server: ServerState,
    lifecycle: Arc<ControlLifecycle>,
    verifier: RuntimeVerifier,
    request_limit: usize,
    blobs: Option<Arc<BlobService>>,
    authority: Option<Arc<dyn AuthorityClient>>,
    telemetry: Arc<FeedTelemetry>,
) -> Router {
    let server = Arc::new(server);
    let state = feed_server_state(
        server,
        lifecycle,
        verifier,
        request_limit,
        blobs,
        authority,
        Arc::clone(&telemetry),
    );
    Router::new()
        .route("/health", get(feed_health))
        .route("/.well-known/did.json", get(feed_did_document))
        .route(
            "/xrpc/zone.stratos.feedgen.describeFeed",
            get(feed_describe_feed),
        )
        .route("/xrpc/zone.stratos.feedgen.getFeed", get(get_feed))
        .route("/xrpc/zone.stratos.feedgen.getBlob", get(get_blob))
        .route("/xrpc/zone.stratos.feedgen.getPosts", get(get_posts))
        .route(
            "/xrpc/zone.stratos.feedgen.getPostThread",
            get(get_post_thread),
        )
        .route(
            "/xrpc/zone.stratos.feedgen.getModerationPostThread",
            get(get_moderation_post_thread),
        )
        .route(
            "/xrpc/zone.stratos.feedgen.listNotifications",
            get(list_notifications),
        )
        .with_state(state)
        .layer(middleware::from_fn_with_state(
            telemetry,
            record_http_request,
        ))
}

async fn record_http_request(
    State(telemetry): State<Arc<FeedTelemetry>>,
    request: Request,
    next: Next,
) -> Response {
    let method = match request.method().as_str() {
        "GET" => "GET",
        "POST" => "POST",
        "PUT" => "PUT",
        "DELETE" => "DELETE",
        _ => "OTHER",
    };
    let route = match request.uri().path() {
        "/health" => "/health",
        "/.well-known/did.json" => "/.well-known/did.json",
        "/xrpc/zone.stratos.feedgen.describeFeed" => "/xrpc/zone.stratos.feedgen.describeFeed",
        "/xrpc/zone.stratos.feedgen.getFeed" => "/xrpc/zone.stratos.feedgen.getFeed",
        "/xrpc/zone.stratos.feedgen.getBlob" => "/xrpc/zone.stratos.feedgen.getBlob",
        "/xrpc/zone.stratos.feedgen.getPosts" => "/xrpc/zone.stratos.feedgen.getPosts",
        "/xrpc/zone.stratos.feedgen.getPostThread" => "/xrpc/zone.stratos.feedgen.getPostThread",
        "/xrpc/zone.stratos.feedgen.getModerationPostThread" => {
            "/xrpc/zone.stratos.feedgen.getModerationPostThread"
        }
        "/xrpc/zone.stratos.feedgen.listNotifications" => {
            "/xrpc/zone.stratos.feedgen.listNotifications"
        }
        _ => "/unmatched",
    };
    let timer = telemetry.begin_http_request();
    let response = next.run(request).await;
    timer.complete(method, route, response.status().as_u16());
    response
}

fn feed_server_state(
    server: Arc<ServerState>,
    lifecycle: Arc<ControlLifecycle>,
    verifier: RuntimeVerifier,
    request_limit: usize,
    blobs: Option<Arc<BlobService>>,
    authority: Option<Arc<dyn AuthorityClient>>,
    telemetry: Arc<FeedTelemetry>,
) -> Arc<FeedServerState> {
    Arc::new(FeedServerState {
        server,
        lifecycle,
        verifier,
        request_permits: Arc::new(Semaphore::new(request_limit)),
        blobs,
        authority,
        telemetry,
    })
}

#[cfg(test)]
mod tests;
