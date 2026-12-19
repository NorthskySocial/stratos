use std::collections::HashSet;

use super::*;

const MAX_GET_POSTS_QUERY_BYTES: usize = 64 * 1024;
const MAX_URI_PARAM_BYTES: usize = 2_048;

pub(super) async fn get_posts(
    State(state): State<Arc<FeedServerState>>,
    headers: HeaderMap,
    RawQuery(raw_query): RawQuery,
) -> Response {
    let call = match verify_viewer(&state, &headers, "zone.stratos.feedgen.getPosts").await {
        Ok(call) => call,
        Err(response) => return *response,
    };
    let Some(uris) = parse_get_posts_uris(raw_query.as_deref()) else {
        return invalid_request("posts request parameters are invalid");
    };
    serve_viewer_read(&state, call, move |lifecycle, server, call| {
        lifecycle
            .serve_viewer_posts(
                &call.viewer_did,
                &server.feeds,
                &uris,
                call.now,
                &current_timestamp(),
                &server.config.public_url,
            )
            .map(|(body, _)| body)
    })
    .await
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
