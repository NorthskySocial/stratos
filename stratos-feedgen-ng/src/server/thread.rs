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
    let call = match verify_viewer(&state, &headers, "zone.stratos.feedgen.getPostThread").await {
        Ok(call) => call,
        Err(response) => return *response,
    };
    let Some(parameters) = raw_query
        .filter(|raw_query| raw_query.len() <= MAX_GET_FEED_QUERY_BYTES)
        .and_then(|raw_query| {
            serde_urlencoded::from_str::<GetPostThreadParameters>(&raw_query).ok()
        })
    else {
        return invalid_request("thread request parameters are invalid");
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
        return invalid_request("thread request parameters are invalid");
    }
    let uri = parameters.uri;
    serve_viewer_read(&state, call, move |read| {
        read.lifecycle
            .serve_viewer_thread(
                &read.viewer_did,
                &read.server.feeds,
                crate::feed_service::ThreadQuery {
                    uri: &uri,
                    depth,
                    parent_height,
                    now: read.now,
                    as_of: &read.as_of,
                    blob_base_url: &read.server.config.public_url,
                },
            )
            .map(|(body, _)| body)
    })
    .await
}
