use super::*;

#[derive(Deserialize)]
struct ListNotificationsParameters {
    limit: Option<u16>,
    cursor: Option<String>,
}

/// The limit and cursor of a notifications query, or `None` when the query is not valid.
fn parse_notifications_parameters(raw_query: &str) -> Option<(u16, Option<String>)> {
    if raw_query.len() > MAX_GET_FEED_QUERY_BYTES {
        return None;
    }
    let parameters: ListNotificationsParameters = serde_urlencoded::from_str(raw_query).ok()?;
    let limit = parameters.limit.unwrap_or(50);
    let cursor_too_long = parameters
        .cursor
        .as_ref()
        .is_some_and(|cursor| cursor.len() > MAX_CURSOR_BYTES);
    let valid = (1..=crate::cursor::MAX_FEED_LIMIT).contains(&limit) && !cursor_too_long;
    valid.then_some((limit, parameters.cursor))
}

pub(super) async fn list_notifications(
    State(state): State<Arc<FeedServerState>>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let call = match verify_viewer(&state, &headers, "zone.stratos.feedgen.listNotifications").await
    {
        Ok(call) => call,
        Err(response) => return *response,
    };
    let Some((limit, cursor)) = parse_notifications_parameters(&raw_query.unwrap_or_default())
    else {
        return invalid_request("notifications request parameters are invalid");
    };
    serve_viewer_read(&state, call, move |lifecycle, server, call| {
        lifecycle
            .serve_viewer_notifications(
                &call.viewer_did,
                &server.feeds,
                crate::feed_service::NotificationsQuery {
                    cursor: cursor.as_deref(),
                    limit,
                    now: call.now,
                    as_of: &current_timestamp(),
                },
            )
            .map(|(body, _)| body)
    })
    .await
}
