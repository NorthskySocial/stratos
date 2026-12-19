use super::*;

const MAX_URI_PARAM_BYTES: usize = 2_048;

#[derive(Deserialize)]
struct ThreadParameters {
    uri: String,
    depth: Option<u16>,
    #[serde(rename = "parentHeight")]
    parent_height: Option<u16>,
}

/// The validated query of a thread read, for the viewer and the moderation endpoint alike.
pub(super) struct ThreadRequest {
    pub(super) uri: String,
    pub(super) depth: u16,
    pub(super) parent_height: u16,
}

pub(super) fn parse_thread_request(raw_query: Option<String>) -> Option<ThreadRequest> {
    let raw_query = raw_query.filter(|raw_query| raw_query.len() <= MAX_GET_FEED_QUERY_BYTES)?;
    let parameters = serde_urlencoded::from_str::<ThreadParameters>(&raw_query).ok()?;
    let depth = parameters
        .depth
        .unwrap_or(crate::store::DEFAULT_THREAD_DEPTH);
    let parent_height = parameters
        .parent_height
        .unwrap_or(crate::store::DEFAULT_PARENT_HEIGHT);
    let valid = !parameters.uri.is_empty()
        && parameters.uri.len() <= MAX_URI_PARAM_BYTES
        && crate::identifier::RecordUri::parse(&parameters.uri).is_ok()
        && depth <= crate::store::MAX_THREAD_DEPTH
        && parent_height <= crate::store::MAX_PARENT_HEIGHT;
    valid.then_some(ThreadRequest {
        uri: parameters.uri,
        depth,
        parent_height,
    })
}

pub(super) async fn get_post_thread(
    State(state): State<Arc<FeedServerState>>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let call = match verify_viewer(&state, &headers, "zone.stratos.feedgen.getPostThread").await {
        Ok(call) => call,
        Err(response) => return *response,
    };
    let Some(request) = parse_thread_request(raw_query) else {
        return invalid_request("thread request parameters are invalid");
    };
    serve_viewer_read(&state, call, move |lifecycle, server, call| {
        lifecycle
            .serve_viewer_thread(
                &call.viewer_did,
                &server.feeds,
                crate::feed_service::ThreadQuery {
                    uri: &request.uri,
                    depth: request.depth,
                    parent_height: request.parent_height,
                    now: call.now,
                    as_of: &current_timestamp(),
                    blob_base_url: &server.config.public_url,
                },
            )
            .map(|(body, _)| body)
    })
    .await
}
