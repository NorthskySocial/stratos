use super::*;

/// The caller of one authenticated XRPC read.
pub(super) struct VerifiedCall {
    pub(super) viewer_did: String,
    pub(super) now: u64,
}

pub(super) fn feed_unavailable() -> Response {
    xrpc_error(
        StatusCode::SERVICE_UNAVAILABLE,
        "FeedNotReady",
        "feed is unavailable",
    )
}

pub(super) fn invalid_request(message: &'static str) -> Response {
    xrpc_error(StatusCode::BAD_REQUEST, "InvalidRequest", message)
}

pub(super) async fn verify_viewer(
    state: &FeedServerState,
    headers: &HeaderMap,
    method: &str,
) -> Result<VerifiedCall, Box<Response>> {
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok());
    let now = OffsetDateTime::now_utc().unix_timestamp().max(0) as u64;
    match timeout(
        FEED_REQUEST_TIMEOUT,
        state
            .verifier
            .verify_method_authorization(authorization, method, now),
    )
    .await
    {
        Ok(Ok(verified)) => Ok(VerifiedCall {
            viewer_did: verified.viewer_did,
            now,
        }),
        Ok(Err(error)) => Err(Box::new(xrpc_error(
            StatusCode::UNAUTHORIZED,
            error.code(),
            "authentication failed",
        ))),
        Err(_) => Err(Box::new(feed_unavailable())),
    }
}

/// Takes a request permit, or answers that the feed is unavailable.
pub(super) fn admit_request(
    state: &FeedServerState,
) -> Result<tokio::sync::OwnedSemaphorePermit, Box<Response>> {
    Arc::clone(&state.request_permits)
        .try_acquire_owned()
        .map_err(|_| Box::new(feed_unavailable()))
}

/// Runs `read` on the blocking pool under `permit`. A read that outlives the request timeout closes feed reads.
pub(super) async fn run_blocking_read<Read>(
    state: &FeedServerState,
    permit: tokio::sync::OwnedSemaphorePermit,
    read: Read,
) -> Response
where
    Read: FnOnce(&ControlLifecycle, &ServerState) -> Result<Vec<u8>, FeedServiceError>
        + Send
        + 'static,
{
    let lifecycle = Arc::clone(&state.lifecycle);
    let server = Arc::clone(&state.server);
    let response = timeout(
        FEED_REQUEST_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            read(&lifecycle, &server)
        }),
    )
    .await;
    match response {
        Ok(Ok(Ok(body))) => private_json(StatusCode::OK, body),
        Ok(Ok(Err(error))) => feed_error(error),
        Ok(Err(_)) => feed_unavailable(),
        Err(_) => {
            state.lifecycle.interrupt_feed_work();
            state.lifecycle.mark_read_unavailable();
            feed_unavailable()
        }
    }
}

/// Runs `read` for a verified viewer once they hold a request permit and a current authorization.
pub(super) async fn serve_viewer_read<Read>(
    state: &FeedServerState,
    call: VerifiedCall,
    read: Read,
) -> Response
where
    Read: FnOnce(&ControlLifecycle, &ServerState, VerifiedCall) -> Result<Vec<u8>, FeedServiceError>
        + Send
        + 'static,
{
    let permit = match admit_request(state) {
        Ok(permit) => permit,
        Err(response) => return *response,
    };
    if let Err(error) = ensure_viewer_authorization(state, &call.viewer_did, call.now).await {
        return feed_error(error);
    }
    run_blocking_read(state, permit, move |lifecycle, server| {
        read(lifecycle, server, call)
    })
    .await
}
