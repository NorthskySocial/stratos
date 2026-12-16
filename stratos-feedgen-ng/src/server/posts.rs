use std::collections::HashSet;

use super::*;

const MAX_GET_POSTS_QUERY_BYTES: usize = 64 * 1024;
const MAX_URI_PARAM_BYTES: usize = 2_048;

pub(super) async fn get_posts(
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
            "zone.stratos.feedgen.getPosts",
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
    let Some(uris) = parse_get_posts_uris(raw_query.as_deref()) else {
        return xrpc_error(
            StatusCode::BAD_REQUEST,
            "InvalidRequest",
            "posts request parameters are invalid",
        );
    };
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
    let response = timeout(
        FEED_REQUEST_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            lifecycle.serve_viewer_posts(
                &viewer_did,
                &server.feeds,
                &uris,
                now,
                &as_of,
                &server.config.public_url,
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

fn parse_get_posts_uris(raw_query: Option<&str>) -> Option<Vec<String>> {
    let raw_query = raw_query?;
    if raw_query.len() > MAX_GET_POSTS_QUERY_BYTES {
        return None;
    }
    let mut raw_count = 0usize;
    let mut seen = HashSet::new();
    let mut uris = Vec::new();
    for (key, value) in url::form_urlencoded::parse(raw_query.as_bytes()) {
        if key != "uris" || value.is_empty() || value.len() > MAX_URI_PARAM_BYTES {
            return None;
        }
        raw_count += 1;
        if raw_count > crate::store::MAX_GET_POSTS_URIS {
            return None;
        }
        let uri = value.into_owned();
        if crate::identifier::RecordUri::parse(&uri).is_err() {
            return None;
        }
        if seen.insert(uri.clone()) {
            uris.push(uri);
        }
    }
    (!uris.is_empty()).then_some(uris)
}
