use super::*;

#[derive(Deserialize)]
struct ListNotificationsParameters {
    limit: Option<u16>,
    cursor: Option<String>,
}

pub(super) async fn list_notifications(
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
            "zone.stratos.feedgen.listNotifications",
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
    let raw_query = raw_query.unwrap_or_default();
    if raw_query.len() > MAX_GET_FEED_QUERY_BYTES {
        return xrpc_error(
            StatusCode::BAD_REQUEST,
            "InvalidRequest",
            "notifications request parameters are invalid",
        );
    }
    let parameters: ListNotificationsParameters = match serde_urlencoded::from_str(&raw_query) {
        Ok(parameters) => parameters,
        Err(_) => {
            return xrpc_error(
                StatusCode::BAD_REQUEST,
                "InvalidRequest",
                "notifications request parameters are invalid",
            );
        }
    };
    let limit = parameters.limit.unwrap_or(50);
    if limit == 0 || limit > crate::cursor::MAX_FEED_LIMIT {
        return xrpc_error(
            StatusCode::BAD_REQUEST,
            "InvalidRequest",
            "notifications request parameters are invalid",
        );
    }
    if parameters
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.len() > MAX_CURSOR_BYTES)
    {
        return xrpc_error(
            StatusCode::BAD_REQUEST,
            "InvalidRequest",
            "notifications request parameters are invalid",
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
    let cursor = parameters.cursor;
    let response = timeout(
        FEED_REQUEST_TIMEOUT,
        tokio::task::spawn_blocking(move || {
            let _permit = permit;
            lifecycle.serve_viewer_notifications(
                &viewer_did,
                &server.feeds,
                crate::feed_service::NotificationsQuery {
                    cursor: cursor.as_deref(),
                    limit,
                    now,
                    as_of: &as_of,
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
