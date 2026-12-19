use super::*;

const GET_MODERATION_POST_THREAD_LXM: &str = "zone.stratos.feedgen.getModerationPostThread";

pub(super) async fn get_moderation_post_thread(
    State(state): State<Arc<FeedServerState>>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let authorization = headers
        .get(header::AUTHORIZATION)
        .and_then(|value| value.to_str().ok());
    let now = OffsetDateTime::now_utc().unix_timestamp().max(0) as u64;
    if state.server.config.moderation_service_dids.is_empty() {
        return xrpc_error(
            StatusCode::UNAUTHORIZED,
            "AuthRequired",
            "authentication failed",
        );
    }
    match timeout(
        FEED_REQUEST_TIMEOUT,
        state.verifier.verify_moderation_authorization(
            authorization,
            GET_MODERATION_POST_THREAD_LXM,
            &state.server.config.moderation_service_dids,
            now,
        ),
    )
    .await
    {
        Ok(Ok(_verified)) => {}
        Ok(Err(_)) => {
            // Uniform 401 so callers cannot distinguish non-allowlisted issuers from wrong lxm.
            return xrpc_error(
                StatusCode::UNAUTHORIZED,
                "AuthRequired",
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
    }

    let Some(request) = parse_thread_request(raw_query) else {
        return invalid_request("thread request parameters are invalid");
    };
    let permit = match admit_request(&state) {
        Ok(permit) => permit,
        Err(response) => return *response,
    };
    run_blocking_read(&state, permit, move |lifecycle, server| {
        lifecycle
            .serve_moderation_thread(
                &server.feeds,
                crate::feed_service::ThreadQuery {
                    uri: &request.uri,
                    depth: request.depth,
                    parent_height: request.parent_height,
                    now,
                    as_of: &current_timestamp(),
                    blob_base_url: &server.config.public_url,
                },
            )
            .map(|(body, _)| body)
    })
    .await
}
