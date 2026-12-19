use super::*;

/// The caller of one authenticated XRPC read.
pub(super) struct VerifiedCall {
    pub(super) viewer_did: String,
    pub(super) now: u64,
}

/// What a blocking read may use. It owns everything it needs so it can leave the async task.
pub(super) struct ViewerRead {
    pub(super) lifecycle: Arc<ControlLifecycle>,
    pub(super) server: Arc<ServerState>,
    pub(super) viewer_did: String,
    pub(super) now: u64,
    pub(super) as_of: String,
}

fn feed_unavailable() -> Response {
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

/// Runs `read` on the blocking pool once the viewer holds a request permit and a current authorization.
pub(super) async fn serve_viewer_read<Read>(
    state: &Arc<FeedServerState>,
    call: VerifiedCall,
    read: Read,
) -> Response
where
    Read: FnOnce(ViewerRead) -> Result<Vec<u8>, FeedServiceError> + Send + 'static,
{
    let Ok(permit) = Arc::clone(&state.request_permits).try_acquire_owned() else {
        return feed_unavailable();
    };
    if let Err(error) = ensure_viewer_authorization(state, &call.viewer_did, call.now).await {
        return feed_error(error);
    }
    let context = ViewerRead {
        lifecycle: Arc::clone(&state.lifecycle),
        server: Arc::clone(&state.server),
        viewer_did: call.viewer_did,
        now: call.now,
        as_of: current_timestamp(),
    };
    let response = timeout(
        FEED_REQUEST_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            read(context)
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
