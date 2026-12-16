use super::*;

const MAX_URI_PARAM_BYTES: usize = 2_048;

#[derive(Deserialize)]
struct GetPostThreadParameters {
    uri: String,
    depth: Option<u16>,
    #[serde(rename = "parentHeight")]
    parent_height: Option<u16>,
}

pub(super) async fn get_post_thread(
    State(state): State<Arc<FeedServerState>>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok());
    let now = OffsetDateTime::now_utc().unix_timestamp().max(0) as u64;
    let verified = match timeout(
        FEED_REQUEST_TIMEOUT,
        state.verifier.verify_method_authorization(
            authorization,
            "zone.stratos.feedgen.getPostThread",
            now,
        ),
    )
    .await
    {
        Ok(Ok(verified)) => verified,
        Ok(Err(error)) => {
            return xrpc_error(
                StatusCode::UNAUTHORIZED,
                error.code(),
                "authentication failed",
            );
        }
        Err(_) => {
            return xrpc_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "FeedNotReady",
                "feed is unavailable",
            );
        }
    };
    let Some(raw_query) = raw_query else {
        return xrpc_error(
            StatusCode::BAD_REQUEST,
            "InvalidRequest",
            "thread request parameters are invalid",
        );
    };
    if raw_query.len() > MAX_GET_FEED_QUERY_BYTES {
        return xrpc_error(
            StatusCode::BAD_REQUEST,
            "InvalidRequest",
            "thread request parameters are invalid",
        );
    }
    let parameters: GetPostThreadParameters = match serde_urlencoded::from_str(&raw_query) {
        Ok(parameters) => parameters,
        Err(_) => {
            return xrpc_error(
                StatusCode::BAD_REQUEST,
                "InvalidRequest",
                "thread request parameters are invalid",
            );
        }
    };
    let depth = parameters
        .depth
        .unwrap_or(crate::store::DEFAULT_THREAD_DEPTH);
    let parent_height = parameters
        .parent_height
        .unwrap_or(crate::store::DEFAULT_PARENT_HEIGHT);
    if parameters.uri.is_empty()
        || parameters.uri.len() > MAX_URI_PARAM_BYTES
        || crate::identifier::RecordUri::parse(&parameters.uri).is_err()
        || depth > crate::store::MAX_THREAD_DEPTH
        || parent_height > crate::store::MAX_PARENT_HEIGHT
    {
        return xrpc_error(
            StatusCode::BAD_REQUEST,
            "InvalidRequest",
            "thread request parameters are invalid",
        );
    }
    let permit = match Arc::clone(&state.request_permits).try_acquire_owned() {
        Ok(permit) => permit,
        Err(_) => {
            return xrpc_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "FeedNotReady",
                "feed is unavailable",
            );
        }
    };
    if let Err(error) = ensure_viewer_authorization(&state, &verified.viewer_did, now).await {
        return feed_error(error);
    }
    let as_of = current_timestamp();
    let lifecycle = Arc::clone(&state.lifecycle);
    let server = Arc::clone(&state.server);
    let viewer_did = verified.viewer_did;
    let uri = parameters.uri;
    let response = timeout(
        FEED_REQUEST_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            lifecycle.serve_viewer_thread(
                &viewer_did,
                &server.feeds,
                crate::feed_service::ThreadQuery {
                    uri: &uri,
                    depth,
                    parent_height,
                    now,
                    as_of: &as_of,
                    blob_base_url: &server.config.public_url,
                },
            )
        }),
    )
    .await;
    match response {
        Ok(Ok(Ok((body, _)))) => private_json(StatusCode::OK, body),
        Ok(Ok(Err(error))) => feed_error(error),
        Ok(Err(_)) => xrpc_error(
            StatusCode::SERVICE_UNAVAILABLE,
            "FeedNotReady",
            "feed is unavailable",
        ),
        Err(_) => {
            state.lifecycle.interrupt_feed_work();
            state.lifecycle.mark_read_unavailable();
            xrpc_error(
                StatusCode::SERVICE_UNAVAILABLE,
                "FeedNotReady",
                "feed is unavailable",
            )
        }
    }
}
