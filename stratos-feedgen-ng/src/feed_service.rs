use serde::{Deserialize, Serialize};
use url::Url;

use crate::{
    config::InteractionPolicy,
    cursor::FeedCursor,
    feeds::FeedRegistry,
    identifier::RecordUri,
    service::{
        NotificationsReadRequest, PostsReadRequest, ProjectionReader, ReadRequest,
        ThreadReadRequest,
    },
    store::{
        InteractionKind, NotificationKind, NotificationKinds, StoreError, StoredNotification,
        ThreadAncestor, ThreadData,
    },
};

#[derive(Clone, Copy)]
pub struct ViewerAuthorization<'a> {
    pub did: &'a str,
    pub boundaries: &'a [String],
    pub expires_at: u64,
}

#[derive(Clone, Copy)]
pub struct FeedQuery<'a> {
    pub feed_id: &'a str,
    pub cursor: Option<&'a str>,
    pub limit: u16,
    pub filter: crate::store::FeedFilter,
    pub now: u64,
    pub as_of: &'a str,
    pub blob_base_url: &'a str,
}

#[derive(Serialize)]
pub struct FeedResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub feed: Vec<FeedViewPost>,
}

#[derive(Serialize)]
pub struct FeedViewPost {
    pub post: PostView,
}

#[derive(Clone, Copy)]
pub struct ThreadQuery<'a> {
    pub uri: &'a str,
    pub depth: u16,
    pub parent_height: u16,
    pub now: u64,
    pub as_of: &'a str,
    pub blob_base_url: &'a str,
}

const THREAD_VIEW_POST_TYPE: &str = "zone.stratos.feedgen.getPostThread#threadViewPost";
const NOT_FOUND_POST_TYPE: &str = "zone.stratos.feedgen.getPostThread#notFoundPost";

#[derive(Serialize)]
pub struct PostThreadResponse {
    pub thread: ThreadNode,
}

#[derive(Serialize)]
#[serde(untagged)]
pub enum ThreadNode {
    Post(Box<ThreadViewPost>),
    NotFound(NotFoundPost),
}

#[derive(Serialize)]
pub struct NotFoundPost {
    #[serde(rename = "$type")]
    pub r#type: &'static str,
    pub uri: String,
    #[serde(rename = "notFound")]
    pub not_found: bool,
}

#[derive(Serialize)]
pub struct ThreadViewPost {
    #[serde(rename = "$type")]
    pub r#type: &'static str,
    pub post: PostView,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parent: Option<Box<ThreadNode>>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub replies: Vec<ThreadViewPost>,
}

#[derive(Clone, Copy)]
pub struct NotificationsQuery<'a> {
    pub cursor: Option<&'a str>,
    pub limit: u16,
    pub now: u64,
    pub as_of: &'a str,
}

#[derive(Serialize)]
pub struct NotificationsResponse {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cursor: Option<String>,
    pub notifications: Vec<NotificationView>,
}

#[derive(Serialize)]
pub struct NotificationView {
    pub uri: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cid: Option<String>,
    pub author: AuthorView,
    pub reason: &'static str,
    #[serde(rename = "reasonSubject")]
    pub reason_subject: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub record: Option<serde_json::Value>,
    #[serde(rename = "indexedAt")]
    pub indexed_at: String,
    pub boundaries: Vec<String>,
}

#[derive(Serialize)]
pub struct PostsResponse {
    pub posts: Vec<PostView>,
}

#[derive(Serialize)]
pub struct PostView {
    pub uri: String,
    pub cid: String,
    pub author: AuthorView,
    pub record: serde_json::Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blobs: Option<Vec<BlobView>>,
    #[serde(rename = "indexedAt")]
    pub indexed_at: String,
    pub boundaries: Vec<String>,
    #[serde(rename = "likeCount")]
    pub like_count: u32,
    #[serde(rename = "repostCount")]
    pub repost_count: u32,
    #[serde(rename = "replyCount")]
    pub reply_count: u32,
    pub viewer: ViewerState,
}

#[derive(Serialize)]
pub struct ViewerState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub like: Option<String>,
    #[serde(rename = "likeBoundary", skip_serializing_if = "Option::is_none")]
    pub like_boundary: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub repost: Option<String>,
    #[serde(rename = "repostBoundary", skip_serializing_if = "Option::is_none")]
    pub repost_boundary: Option<String>,
}

impl ViewerState {
    fn from_records(
        like: Option<crate::store::ViewerRecord>,
        repost: Option<crate::store::ViewerRecord>,
    ) -> Self {
        let (like, like_boundary) = like.map(|record| (record.uri, record.boundary)).unzip();
        let (repost, repost_boundary) = repost.map(|record| (record.uri, record.boundary)).unzip();
        Self {
            like,
            like_boundary,
            repost,
            repost_boundary,
        }
    }
}

#[derive(Serialize)]
pub struct BlobView {
    pub cid: String,
    pub url: String,
    #[serde(rename = "mimeType")]
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mime_type: Option<String>,
}

#[derive(Deserialize)]
struct StoredBlobReference {
    cid: String,
    #[serde(rename = "mimeType")]
    mime_type: Option<String>,
}

pub(crate) struct BlobUrlBuilder(Url);

impl BlobUrlBuilder {
    pub(crate) fn new(base_url: &str) -> Result<Self, FeedServiceError> {
        let base_url = Url::parse(base_url).map_err(|_| FeedServiceError::InvalidProjection)?;
        if !matches!(base_url.scheme(), "http" | "https")
            || base_url.host_str().is_none()
            || !base_url.username().is_empty()
            || base_url.password().is_some()
            || base_url.query().is_some()
            || base_url.fragment().is_some()
        {
            return Err(FeedServiceError::InvalidProjection);
        }
        Ok(Self(base_url))
    }

    fn build(&self, uri: &str, cid: &str) -> String {
        let mut url = self.0.clone();
        let base = url.path().trim_end_matches('/');
        url.set_path(&format!("{base}/xrpc/zone.stratos.feedgen.getBlob"));
        url.query_pairs_mut()
            .append_pair("uri", uri)
            .append_pair("cid", cid);
        url.to_string()
    }
}

#[cfg(test)]
pub(crate) fn build_blob_url(
    base_url: &str,
    uri: &str,
    cid: &str,
) -> Result<String, FeedServiceError> {
    Ok(BlobUrlBuilder::new(base_url)?.build(uri, cid))
}

#[derive(Serialize)]
pub struct AuthorView {
    pub did: String,
}

#[derive(Debug)]
pub enum FeedServiceError {
    AuthorizationUnavailable,
    UnknownFeed,
    BoundaryMismatch,
    PostNotFound,
    FeedNotReady,
    InvalidProjection,
    Store(StoreError),
}

impl std::fmt::Display for FeedServiceError {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        formatter.write_str(match self {
            Self::AuthorizationUnavailable => "viewer authorization is unavailable",
            Self::UnknownFeed => "configured feed was not found",
            Self::BoundaryMismatch => "viewer is not authorized for the configured feed",
            Self::PostNotFound => "post was not found",
            Self::FeedNotReady => "feed is unavailable while authorization state is reconciling",
            Self::InvalidProjection => "feed projection contains an invalid record",
            Self::Store(error) => return write!(formatter, "feed projection failed: {error}"),
        })
    }
}

impl std::error::Error for FeedServiceError {}

static DEFAULT_INTERACTION_POLICY: InteractionPolicy = InteractionPolicy::empty();

pub struct FeedService<'a> {
    feeds: &'a FeedRegistry,
    reader: &'a ProjectionReader,
    policy: &'a InteractionPolicy,
}

impl<'a> FeedService<'a> {
    pub fn new(feeds: &'a FeedRegistry, reader: &'a ProjectionReader) -> Self {
        Self::with_policy(feeds, reader, &DEFAULT_INTERACTION_POLICY)
    }

    pub fn with_policy(
        feeds: &'a FeedRegistry,
        reader: &'a ProjectionReader,
        policy: &'a InteractionPolicy,
    ) -> Self {
        Self {
            feeds,
            reader,
            policy,
        }
    }

    #[cfg(test)]
    pub(crate) fn serve(
        &self,
        authorization: ViewerAuthorization<'_>,
        query: FeedQuery<'_>,
    ) -> Result<FeedResponse, FeedServiceError> {
        let (token, response) = self.prepare(authorization, query)?;
        self.reader
            .release(token, response, query.now)
            .ok_or(FeedServiceError::FeedNotReady)
    }

    pub(crate) fn serve_serialized(
        &self,
        authorization: ViewerAuthorization<'_>,
        query: FeedQuery<'_>,
    ) -> Result<(Vec<u8>, usize), FeedServiceError> {
        let (token, response) = self.prepare(authorization, query)?;
        let post_count = response.feed.len();
        let response =
            serde_json::to_vec(&response).map_err(|_| FeedServiceError::InvalidProjection)?;
        self.reader
            .release(token, response, query.now)
            .map(|response| (response, post_count))
            .ok_or(FeedServiceError::FeedNotReady)
    }

    pub(crate) fn serve_posts_serialized(
        &self,
        authorization: ViewerAuthorization<'_>,
        uris: &[String],
        now: u64,
        as_of: &str,
        blob_base_url: &str,
    ) -> Result<(Vec<u8>, usize), FeedServiceError> {
        let blob_urls = BlobUrlBuilder::new(blob_base_url)?;
        let mut visible_boundaries: Vec<String> = self
            .feeds
            .list()
            .filter(|feed| {
                authorization
                    .boundaries
                    .iter()
                    .any(|boundary| boundary == &feed.boundary)
            })
            .map(|feed| feed.boundary.clone())
            .collect();
        visible_boundaries.sort_unstable();
        visible_boundaries.dedup();
        let Some((token, posts, mut summaries)) = self
            .reader
            .prepare_posts(PostsReadRequest {
                viewer: authorization.did,
                boundaries: &visible_boundaries,
                uris,
                authority_expires_at: authorization.expires_at,
                now,
                as_of,
            })
            .map_err(FeedServiceError::Store)?
        else {
            return Err(FeedServiceError::FeedNotReady);
        };
        let response = PostsResponse {
            posts: posts
                .into_iter()
                .map(|post| {
                    let summary = summaries.remove(&post.uri).unwrap_or_default();
                    to_post_view(post, summary, &visible_boundaries, &blob_urls, self.policy)
                })
                .collect::<Result<_, _>>()?,
        };
        let post_count = response.posts.len();
        let response =
            serde_json::to_vec(&response).map_err(|_| FeedServiceError::InvalidProjection)?;
        self.reader
            .release(token, response, now)
            .map(|response| (response, post_count))
            .ok_or(FeedServiceError::FeedNotReady)
    }

    pub(crate) fn serve_thread_serialized(
        &self,
        authorization: ViewerAuthorization<'_>,
        query: ThreadQuery<'_>,
    ) -> Result<(Vec<u8>, usize), FeedServiceError> {
        let blob_urls = BlobUrlBuilder::new(query.blob_base_url)?;
        let mut visible_boundaries: Vec<String> = self
            .feeds
            .list()
            .filter(|feed| {
                authorization
                    .boundaries
                    .iter()
                    .any(|boundary| boundary == &feed.boundary)
            })
            .map(|feed| feed.boundary.clone())
            .collect();
        visible_boundaries.sort_unstable();
        visible_boundaries.dedup();
        let Some((token, maybe_data)) = self
            .reader
            .prepare_thread(ThreadReadRequest {
                viewer: Some(authorization.did),
                boundaries: &visible_boundaries,
                uri: query.uri,
                depth: query.depth,
                parent_height: query.parent_height,
                authority_expires_at: authorization.expires_at,
                now: query.now,
                as_of: query.as_of,
            })
            .map_err(FeedServiceError::Store)?
        else {
            return Err(FeedServiceError::FeedNotReady);
        };
        let Some(data) = maybe_data else {
            return Err(FeedServiceError::PostNotFound);
        };
        let response =
            assemble_thread_response(data, &visible_boundaries, &blob_urls, self.policy)?;
        let bytes =
            serde_json::to_vec(&response).map_err(|_| FeedServiceError::InvalidProjection)?;
        self.reader
            .release(token, bytes, query.now)
            .map(|bytes| (bytes, 1))
            .ok_or(FeedServiceError::FeedNotReady)
    }

    pub(crate) fn serve_moderation_thread_serialized(
        &self,
        query: ThreadQuery<'_>,
    ) -> Result<(Vec<u8>, usize), FeedServiceError> {
        let blob_urls = BlobUrlBuilder::new(query.blob_base_url)?;
        let mut allowed_boundaries: Vec<String> = self
            .feeds
            .list()
            .map(|feed| feed.boundary.clone())
            .collect();
        allowed_boundaries.sort_unstable();
        allowed_boundaries.dedup();
        let Some((token, maybe_data)) = self
            .reader
            .prepare_thread(ThreadReadRequest {
                viewer: None,
                boundaries: &allowed_boundaries,
                uri: query.uri,
                depth: query.depth,
                parent_height: query.parent_height,
                authority_expires_at: query.now.saturating_add(60),
                now: query.now,
                as_of: query.as_of,
            })
            .map_err(FeedServiceError::Store)?
        else {
            return Err(FeedServiceError::FeedNotReady);
        };
        let Some(data) = maybe_data else {
            return Err(FeedServiceError::PostNotFound);
        };
        let response =
            assemble_thread_response(data, &allowed_boundaries, &blob_urls, self.policy)?;
        let bytes =
            serde_json::to_vec(&response).map_err(|_| FeedServiceError::InvalidProjection)?;
        self.reader
            .release(token, bytes, query.now)
            .map(|bytes| (bytes, 1))
            .ok_or(FeedServiceError::FeedNotReady)
    }

    pub(crate) fn serve_notifications_serialized(
        &self,
        authorization: ViewerAuthorization<'_>,
        query: NotificationsQuery<'_>,
    ) -> Result<(Vec<u8>, usize), FeedServiceError> {
        let mut visible_boundaries: Vec<String> = self
            .feeds
            .list()
            .filter(|feed| {
                authorization
                    .boundaries
                    .iter()
                    .any(|boundary| boundary == &feed.boundary)
            })
            .map(|feed| feed.boundary.clone())
            .collect();
        visible_boundaries.sort_unstable();
        visible_boundaries.dedup();
        let cursor = query.cursor.and_then(FeedCursor::decode);
        let kinds = if self.policy.allows_kind(InteractionKind::Like) {
            NotificationKinds::RepliesAndLikes
        } else {
            NotificationKinds::RepliesOnly
        };
        let Some((token, page)) = self
            .reader
            .prepare_notifications(NotificationsReadRequest {
                viewer: authorization.did,
                boundaries: &visible_boundaries,
                kinds,
                authority_expires_at: authorization.expires_at,
                now: query.now,
                cursor: cursor.as_ref(),
                limit: query.limit,
                as_of: query.as_of,
            })
            .map_err(FeedServiceError::Store)?
        else {
            return Err(FeedServiceError::FeedNotReady);
        };
        let notifications = page
            .notifications
            .into_iter()
            .map(|notification| to_notification_view(notification, &visible_boundaries))
            .collect::<Result<Vec<_>, _>>()?;
        let count = notifications.len();
        let response = NotificationsResponse {
            cursor: page.cursor.map(|cursor| cursor.encode()),
            notifications,
        };
        let bytes =
            serde_json::to_vec(&response).map_err(|_| FeedServiceError::InvalidProjection)?;
        self.reader
            .release(token, bytes, query.now)
            .map(|bytes| (bytes, count))
            .ok_or(FeedServiceError::FeedNotReady)
    }

    fn prepare(
        &self,
        authorization: ViewerAuthorization<'_>,
        query: FeedQuery<'_>,
    ) -> Result<(crate::admission::ReadToken, FeedResponse), FeedServiceError> {
        let feed = self
            .feeds
            .get(query.feed_id)
            .ok_or(FeedServiceError::UnknownFeed)?;
        if !authorization
            .boundaries
            .iter()
            .any(|boundary| boundary == &feed.boundary)
        {
            return Err(FeedServiceError::BoundaryMismatch);
        }
        let cursor = query.cursor.and_then(FeedCursor::decode);
        let blob_urls = BlobUrlBuilder::new(query.blob_base_url)?;
        let Some((token, page)) = self
            .reader
            .prepare_filtered(
                ReadRequest {
                    viewer: authorization.did,
                    boundary: &feed.boundary,
                    authority_expires_at: authorization.expires_at,
                    now: query.now,
                    cursor: cursor.as_ref(),
                    limit: query.limit,
                    as_of: query.as_of,
                },
                query.filter,
            )
            .map_err(FeedServiceError::Store)?
        else {
            return Err(FeedServiceError::FeedNotReady);
        };
        let mut summaries = page.summaries;
        let response = FeedResponse {
            cursor: page.cursor.map(|cursor| cursor.encode()),
            feed: page
                .posts
                .into_iter()
                .map(|post| {
                    let summary = summaries.remove(&post.uri).unwrap_or_default();
                    to_feed_view_post(
                        post,
                        summary,
                        authorization.boundaries,
                        &blob_urls,
                        self.policy,
                    )
                })
                .collect::<Result<_, _>>()?,
        };
        Ok((token, response))
    }
}

fn to_feed_view_post(
    post: crate::store::FeedPost,
    summary: crate::store::InteractionSummary,
    viewer_boundaries: &[String],
    blob_urls: &BlobUrlBuilder,
    policy: &InteractionPolicy,
) -> Result<FeedViewPost, FeedServiceError> {
    Ok(FeedViewPost {
        post: to_post_view(post, summary, viewer_boundaries, blob_urls, policy)?,
    })
}

fn to_notification_view(
    notification: StoredNotification,
    visible_boundaries: &[String],
) -> Result<NotificationView, FeedServiceError> {
    let record = notification
        .record_json
        .as_deref()
        .map(serde_json::from_slice)
        .transpose()
        .map_err(|_| FeedServiceError::InvalidProjection)?;
    let reason = match notification.kind {
        NotificationKind::Reply => "reply",
        NotificationKind::Like => "like",
    };
    Ok(NotificationView {
        uri: notification.uri,
        cid: notification.cid,
        author: AuthorView {
            did: notification.author_did,
        },
        reason,
        reason_subject: notification.reason_subject,
        record,
        indexed_at: notification.indexed_at,
        boundaries: notification
            .boundaries
            .into_iter()
            .filter(|boundary| visible_boundaries.contains(boundary))
            .collect(),
    })
}

pub(crate) fn to_post_view(
    post: crate::store::FeedPost,
    summary: crate::store::InteractionSummary,
    visible_boundaries: &[String],
    blob_urls: &BlobUrlBuilder,
    policy: &InteractionPolicy,
) -> Result<PostView, FeedServiceError> {
    let blobs = blob_views(&post, blob_urls);
    let allow_like = policy.allows_kind(InteractionKind::Like);
    let allow_repost = policy.allows_kind(InteractionKind::Repost);
    Ok(PostView {
        uri: post.uri,
        cid: post.cid,
        author: AuthorView {
            did: post.author_did,
        },
        record: serde_json::from_slice(&post.record_json)
            .map_err(|_| FeedServiceError::InvalidProjection)?,
        blobs,
        indexed_at: post.indexed_at,
        boundaries: post
            .boundaries
            .into_iter()
            .filter(|boundary| visible_boundaries.contains(boundary))
            .collect(),
        like_count: if allow_like { summary.like_count } else { 0 },
        repost_count: if allow_repost {
            summary.repost_count
        } else {
            0
        },
        reply_count: summary.reply_count,
        viewer: ViewerState::from_records(
            summary.viewer_like.filter(|_| allow_like),
            summary.viewer_repost.filter(|_| allow_repost),
        ),
    })
}

pub(crate) fn assemble_thread_response(
    data: ThreadData,
    visible_boundaries: &[String],
    blob_urls: &BlobUrlBuilder,
    policy: &InteractionPolicy,
) -> Result<PostThreadResponse, FeedServiceError> {
    let mut summaries = data.summaries;
    let mut children_by_parent = data.children_by_parent;
    let mut parent_node: Option<Box<ThreadNode>> = None;
    for ancestor in data.ancestors.into_iter().rev() {
        parent_node = Some(Box::new(match ancestor {
            ThreadAncestor::NotFound(uri) => ThreadNode::NotFound(NotFoundPost {
                r#type: NOT_FOUND_POST_TYPE,
                uri,
                not_found: true,
            }),
            ThreadAncestor::Post(post) => {
                let summary = summaries.remove(&post.uri).unwrap_or_default();
                let view = to_post_view(post, summary, visible_boundaries, blob_urls, policy)?;
                ThreadNode::Post(Box::new(ThreadViewPost {
                    r#type: THREAD_VIEW_POST_TYPE,
                    post: view,
                    parent: parent_node,
                    replies: Vec::new(),
                }))
            }
        }));
    }
    let focal_uri = data.focal.uri.clone();
    let focal_summary = summaries.remove(&focal_uri).unwrap_or_default();
    let focal_view = to_post_view(
        data.focal,
        focal_summary,
        visible_boundaries,
        blob_urls,
        policy,
    )?;
    let replies = build_thread_replies(
        &focal_uri,
        &mut children_by_parent,
        &mut summaries,
        visible_boundaries,
        blob_urls,
        policy,
    )?;
    Ok(PostThreadResponse {
        thread: ThreadNode::Post(Box::new(ThreadViewPost {
            r#type: THREAD_VIEW_POST_TYPE,
            post: focal_view,
            parent: parent_node,
            replies,
        })),
    })
}

fn build_thread_replies(
    parent_uri: &str,
    children_by_parent: &mut std::collections::BTreeMap<String, Vec<crate::store::FeedPost>>,
    summaries: &mut std::collections::BTreeMap<String, crate::store::InteractionSummary>,
    visible_boundaries: &[String],
    blob_urls: &BlobUrlBuilder,
    policy: &InteractionPolicy,
) -> Result<Vec<ThreadViewPost>, FeedServiceError> {
    let Some(children) = children_by_parent.remove(parent_uri) else {
        return Ok(Vec::new());
    };
    let mut nodes = Vec::with_capacity(children.len());
    for child in children {
        let child_uri = child.uri.clone();
        let summary = summaries.remove(&child_uri).unwrap_or_default();
        let post = to_post_view(child, summary, visible_boundaries, blob_urls, policy)?;
        let replies = build_thread_replies(
            &child_uri,
            children_by_parent,
            summaries,
            visible_boundaries,
            blob_urls,
            policy,
        )?;
        nodes.push(ThreadViewPost {
            r#type: THREAD_VIEW_POST_TYPE,
            post,
            parent: None,
            replies,
        });
    }
    Ok(nodes)
}

fn blob_views(post: &crate::store::FeedPost, urls: &BlobUrlBuilder) -> Option<Vec<BlobView>> {
    if !matches!(RecordUri::parse(&post.uri), Ok(RecordUri::Repo { .. })) {
        return None;
    }
    let references =
        serde_json::from_slice::<Vec<StoredBlobReference>>(&post.blob_refs_json).ok()?;
    let blobs = references
        .into_iter()
        .filter(|reference| cid::Cid::try_from(reference.cid.as_str()).is_ok())
        .map(|reference| BlobView {
            url: urls.build(&post.uri, &reference.cid),
            cid: reference.cid,
            mime_type: reference.mime_type,
        })
        .collect::<Vec<_>>();
    (!blobs.is_empty()).then_some(blobs)
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use super::{FeedQuery, FeedService, FeedServiceError, ViewerAuthorization};
    use crate::{
        authorization::ViewerAuthorization as AuthorityGrant,
        feeds::{FeedDescription, FeedRegistry},
        lifecycle::ControlLifecycle,
        readiness::{FeedReadinessGate, ReconciliationOutcome},
        service::ProjectionReader,
        store::{
            ActorPage, EncryptedStore, InteractionChanges, InteractionKind, ProjectionInteraction,
            ProjectionPost, StorageKey,
        },
    };

    const NOW: u64 = 1_790_000_000;
    const AS_OF: &str = "2026-09-21T00:00:00.000Z";

    fn registry() -> FeedRegistry {
        FeedRegistry::new([
            FeedDescription {
                id: "bebop".to_owned(),
                boundary: "bebop".to_owned(),
                display_name: Some("Bebop".to_owned()),
                description: None,
            },
            FeedDescription {
                id: "red-tail".to_owned(),
                boundary: "red-tail".to_owned(),
                display_name: None,
                description: None,
            },
        ])
        .unwrap()
    }

    fn reader_with_post() -> ProjectionReader {
        let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:plc:stratos".to_owned(),
                actor_did: "did:plc:spike".to_owned(),
                sequence: 1,
                upserts: vec![reader_post()],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:00:00.000Z".to_owned(),
                interactions: crate::store::InteractionChanges::default(),
            })
            .unwrap();
        let mut reader = ProjectionReader::new(store);
        reader.establish_session();
        reader
    }

    fn reader_post() -> ProjectionPost {
        ProjectionPost {
            uri: "at://did:plc:spike/zone.stratos.feed.post/see-you".to_owned(),
            author_did: "did:plc:spike".to_owned(),
            cid: "bafyreia".to_owned(),
            sort_at: "2026-09-21T01:00:00.000Z".to_owned(),
            indexed_at: "2026-09-21T01:00:00.000Z".to_owned(),
            retained_at: "2026-09-22T01:00:00.000Z".to_owned(),
            record_json: br#"{"$type":"zone.stratos.feed.post","text":"Bang"}"#.to_vec(),
            blob_refs_json: b"[]".to_vec(),
            boundaries: vec!["bebop".to_owned(), "red-tail".to_owned()],
        }
    }

    fn query<'a>(feed_id: &'a str, cursor: Option<&'a str>) -> FeedQuery<'a> {
        FeedQuery {
            feed_id,
            cursor,
            limit: 50,
            filter: crate::store::FeedFilter::PostsWithReplies,
            now: NOW,
            as_of: AS_OF,
            blob_base_url: "https://feedgen.example.test/service/",
        }
    }

    #[test]
    fn serves_a_configured_boundary_and_preserves_the_post_contract() {
        let feeds = registry();
        let reader = reader_with_post();
        let service = FeedService::new(&feeds, &reader);
        let boundaries = ["bebop".to_owned()];

        let response = service
            .serve(
                ViewerAuthorization {
                    did: "did:plc:faye",
                    boundaries: &boundaries,
                    expires_at: NOW + 60,
                },
                query("bebop", None),
            )
            .unwrap();

        assert_eq!(response.feed.len(), 1);
        let post = &response.feed[0].post;
        assert_eq!(post.author.did, "did:plc:spike");
        assert_eq!(post.record["text"], "Bang");
        assert_eq!(post.boundaries, ["bebop"]);
    }

    #[test]
    fn rejects_unknown_or_unauthorized_configured_feeds() {
        let feeds = registry();
        let reader = reader_with_post();
        let service = FeedService::new(&feeds, &reader);
        let boundaries = ["bebop".to_owned()];
        let authorization = ViewerAuthorization {
            did: "did:plc:faye",
            boundaries: &boundaries,
            expires_at: NOW + 60,
        };

        assert!(matches!(
            service.serve(authorization, query("unknown", None)),
            Err(FeedServiceError::UnknownFeed)
        ));
        assert!(matches!(
            service.serve(authorization, query("red-tail", None)),
            Err(FeedServiceError::BoundaryMismatch)
        ));
    }

    #[test]
    fn serializes_before_releasing_the_admitted_page() {
        let feeds = registry();
        let reader = reader_with_post();
        let service = FeedService::new(&feeds, &reader);
        let boundaries = ["bebop".to_owned()];

        let (response, post_count) = service
            .serve_serialized(
                ViewerAuthorization {
                    did: "did:plc:faye",
                    boundaries: &boundaries,
                    expires_at: NOW + 60,
                },
                query("bebop", None),
            )
            .unwrap();

        assert_eq!(post_count, 1);
        let response: serde_json::Value = serde_json::from_slice(&response).unwrap();
        assert_eq!(response["feed"][0]["post"]["record"]["text"], "Bang");
    }

    #[test]
    fn exposes_only_verified_repository_blob_urls() {
        let feeds = registry();
        let mut reader = reader_with_post();
        let cid = cid::Cid::new_v1(
            0x55,
            multihash::Multihash::<64>::wrap(0x12, &[7; 32]).unwrap(),
        )
        .to_string();
        reader
            .apply_actor_page(ActorPage {
                authority_did: "did:plc:stratos".to_owned(),
                actor_did: "did:plc:spike".to_owned(),
                sequence: 2,
                upserts: vec![ProjectionPost {
                    blob_refs_json: serde_json::to_vec(&serde_json::json!([
                        { "cid": cid, "mimeType": "image/png" },
                        { "cid": "not-a-cid" }
                    ]))
                    .unwrap(),
                    ..reader_post()
                }],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:00:01.000Z".to_owned(),
                interactions: crate::store::InteractionChanges::default(),
            })
            .unwrap();
        let service = FeedService::new(&feeds, &reader);
        let boundaries = ["bebop".to_owned()];

        let response = service
            .serve(
                ViewerAuthorization {
                    did: "did:plc:faye",
                    boundaries: &boundaries,
                    expires_at: NOW + 60,
                },
                query("bebop", None),
            )
            .unwrap();

        let blob = &response.feed[0].post.blobs.as_ref().unwrap()[0];
        assert_eq!(blob.mime_type.as_deref(), Some("image/png"));
        assert!(
            blob.url
                .starts_with("https://feedgen.example.test/service/xrpc/")
        );
        assert!(blob.url.contains("uri=at%3A%2F%2Fdid%3Aplc%3Aspike"));
    }

    #[test]
    fn treats_a_malformed_cursor_as_the_first_page() {
        let feeds = registry();
        let reader = reader_with_post();
        let service = FeedService::new(&feeds, &reader);
        let boundaries = ["bebop".to_owned()];

        let response = service
            .serve(
                ViewerAuthorization {
                    did: "did:plc:faye",
                    boundaries: &boundaries,
                    expires_at: NOW + 60,
                },
                query("bebop", Some("not-a-cursor")),
            )
            .unwrap();

        assert_eq!(response.feed.len(), 1);
    }

    #[test]
    fn fails_closed_without_an_authoritative_session() {
        let feeds = registry();
        let store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();
        let reader = ProjectionReader::new(store);
        let service = FeedService::new(&feeds, &reader);
        let boundaries = ["bebop".to_owned()];

        assert!(matches!(
            service.serve(
                ViewerAuthorization {
                    did: "did:plc:faye",
                    boundaries: &boundaries,
                    expires_at: NOW + 60,
                },
                query("bebop", None),
            ),
            Err(FeedServiceError::FeedNotReady)
        ));
    }

    const AUTHORITY: &str = "did:web:stratos.example.test";
    const FAYE: &str = "did:plc:faye";
    const JET: &str = "did:plc:jetblack";
    const ED: &str = "did:plc:ed";
    const SPIKE: &str = "did:plc:spike";
    const SPIKE_POST: &str = "at://did:plc:spike/zone.stratos.feed.post/see-you";
    const LIVE_UNTIL: &str = "2026-09-22T00:00:00.000Z";
    const EXPIRED_AT: &str = "2026-09-20T00:00:00.000Z";

    fn serving_lifecycle(viewers: &[&str]) -> ControlLifecycle {
        let lifecycle = ControlLifecycle::for_authority(
            ProjectionReader::new(
                EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap(),
            ),
            Arc::new(Mutex::new(FeedReadinessGate::default())),
            AUTHORITY,
        )
        .unwrap();
        for viewer in viewers {
            lifecycle
                .apply_viewer_authorization(
                    AuthorityGrant {
                        did: (*viewer).to_owned(),
                        boundaries: vec!["bebop".to_owned()],
                        expires_at: NOW + 60,
                    },
                    NOW,
                )
                .unwrap();
        }
        lifecycle.session_established();
        lifecycle.mark_labels_current();
        let generation = lifecycle.begin_reconciliation();
        assert!(lifecycle.complete_reconciliation(
            generation,
            ReconciliationOutcome {
                errors: 0,
                truncated: false,
            },
        ));
        lifecycle
    }

    fn publish_post(lifecycle: &ControlLifecycle, sequence: u64) {
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: SPIKE.to_owned(),
                sequence,
                upserts: vec![reader_post()],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:00:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
    }

    fn interaction(
        kind: InteractionKind,
        actor: &str,
        rkey: &str,
        subject: &str,
        boundary: &str,
        retained_at: &str,
    ) -> ProjectionInteraction {
        ProjectionInteraction {
            uri: format!("at://{actor}/{}/{rkey}", kind.collection()),
            actor_did: actor.to_owned(),
            kind,
            subject_uri: subject.to_owned(),
            boundary: boundary.to_owned(),
            indexed_at: "2026-09-21T01:00:00.000Z".to_owned(),
            retained_at: retained_at.to_owned(),
        }
    }

    fn like(actor: &str, rkey: &str) -> ProjectionInteraction {
        interaction(
            InteractionKind::Like,
            actor,
            rkey,
            SPIKE_POST,
            "bebop",
            LIVE_UNTIL,
        )
    }

    fn repost(actor: &str, rkey: &str) -> ProjectionInteraction {
        interaction(
            InteractionKind::Repost,
            actor,
            rkey,
            SPIKE_POST,
            "bebop",
            LIVE_UNTIL,
        )
    }

    fn apply_interactions(
        lifecycle: &ControlLifecycle,
        actor: &str,
        sequence: u64,
        changes: InteractionChanges,
    ) {
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: actor.to_owned(),
                sequence,
                upserts: Vec::new(),
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:00:00.000Z".to_owned(),
                interactions: changes,
            })
            .unwrap();
    }

    fn upserting(upserts: Vec<ProjectionInteraction>) -> InteractionChanges {
        InteractionChanges {
            upserts,
            deletes: Vec::new(),
        }
    }

    fn serve_as(lifecycle: &ControlLifecycle, viewer: &str) -> (serde_json::Value, String) {
        let (bytes, _) = lifecycle
            .serve_viewer_feed(viewer, &registry(), query("bebop", None))
            .unwrap();
        let body = String::from_utf8(bytes).unwrap();
        (serde_json::from_str(&body).unwrap(), body)
    }

    fn first_post(page: &serde_json::Value) -> &serde_json::Value {
        &page["feed"][0]["post"]
    }

    #[test]
    fn a_served_post_carries_its_counts_and_the_viewers_own_records() {
        let lifecycle = serving_lifecycle(&[FAYE]);
        publish_post(&lifecycle, 1);
        apply_interactions(
            &lifecycle,
            FAYE,
            1,
            upserting(vec![like(FAYE, "one"), repost(FAYE, "two")]),
        );
        apply_interactions(&lifecycle, JET, 1, upserting(vec![like(JET, "three")]));
        apply_interactions(&lifecycle, ED, 1, upserting(vec![like(ED, "four")]));

        let (page, _) = serve_as(&lifecycle, FAYE);

        let post = first_post(&page);
        assert_eq!(post["likeCount"], 3);
        assert_eq!(post["repostCount"], 1);
        assert_eq!(
            post["viewer"],
            serde_json::json!({
                "like": like(FAYE, "one").uri,
                "likeBoundary": "bebop",
                "repost": repost(FAYE, "two").uri,
                "repostBoundary": "bebop",
            })
        );
    }

    #[test]
    fn a_post_nobody_touched_serves_zero_counts_and_an_empty_viewer() {
        let lifecycle = serving_lifecycle(&[FAYE]);
        publish_post(&lifecycle, 1);

        let (page, _) = serve_as(&lifecycle, FAYE);

        let post = first_post(&page);
        assert_eq!(post.get("likeCount"), Some(&serde_json::json!(0)));
        assert_eq!(post.get("repostCount"), Some(&serde_json::json!(0)));
        assert_eq!(post.get("replyCount"), Some(&serde_json::json!(0)));
        assert_eq!(post.get("viewer"), Some(&serde_json::json!({})));
    }

    #[test]
    fn likes_in_another_boundary_of_likes_and_in_the_other_uri_form_count_for_nothing() {
        let lifecycle = serving_lifecycle(&[FAYE]);
        publish_post(&lifecycle, 1);
        let space_form = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop/did:plc:spike/zone.stratos.feed.post/see-you";
        apply_interactions(&lifecycle, JET, 1, upserting(vec![like(JET, "counted")]));
        apply_interactions(
            &lifecycle,
            ED,
            1,
            upserting(vec![interaction(
                InteractionKind::Like,
                ED,
                "elsewhere",
                SPIKE_POST,
                "red-tail",
                LIVE_UNTIL,
            )]),
        );
        apply_interactions(
            &lifecycle,
            FAYE,
            1,
            upserting(vec![
                interaction(
                    InteractionKind::Like,
                    FAYE,
                    "of-a-like",
                    &like(ED, "x").uri,
                    "bebop",
                    LIVE_UNTIL,
                ),
                interaction(
                    InteractionKind::Repost,
                    FAYE,
                    "other-form",
                    space_form,
                    "bebop",
                    LIVE_UNTIL,
                ),
            ]),
        );

        let (page, _) = serve_as(&lifecycle, FAYE);

        let post = first_post(&page);
        assert_eq!(post["likeCount"], 1);
        assert_eq!(post["repostCount"], 0);
    }

    #[test]
    fn two_likes_by_one_actor_count_once_and_deleting_one_leaves_one() {
        let lifecycle = serving_lifecycle(&[FAYE]);
        publish_post(&lifecycle, 1);
        apply_interactions(
            &lifecycle,
            JET,
            1,
            upserting(vec![
                like(JET, "one"),
                like(JET, "two"),
                repost(JET, "three"),
                repost(JET, "four"),
            ]),
        );
        let (page, _) = serve_as(&lifecycle, FAYE);
        assert_eq!(first_post(&page)["likeCount"], 1);
        assert_eq!(first_post(&page)["repostCount"], 1);

        apply_interactions(
            &lifecycle,
            JET,
            2,
            InteractionChanges {
                upserts: Vec::new(),
                deletes: vec![like(JET, "one").uri, repost(JET, "three").uri],
            },
        );

        let (page, _) = serve_as(&lifecycle, FAYE);
        assert_eq!(first_post(&page)["likeCount"], 1);
        assert_eq!(first_post(&page)["repostCount"], 1);
    }

    #[test]
    fn a_viewer_never_sees_another_viewers_record_uris() {
        let lifecycle = serving_lifecycle(&[FAYE, JET, ED]);
        publish_post(&lifecycle, 1);
        apply_interactions(
            &lifecycle,
            FAYE,
            1,
            upserting(vec![like(FAYE, "one"), repost(FAYE, "two")]),
        );
        apply_interactions(
            &lifecycle,
            JET,
            1,
            upserting(vec![like(JET, "three"), repost(JET, "four")]),
        );

        let (faye_page, faye_body) = serve_as(&lifecycle, FAYE);
        let (jet_page, jet_body) = serve_as(&lifecycle, JET);
        let (ed_page, ed_body) = serve_as(&lifecycle, ED);

        assert_eq!(
            first_post(&faye_page)["viewer"]["like"],
            like(FAYE, "one").uri
        );
        assert_eq!(
            first_post(&jet_page)["viewer"]["like"],
            like(JET, "three").uri
        );
        assert_eq!(
            first_post(&jet_page)["viewer"]["repost"],
            repost(JET, "four").uri
        );
        assert_eq!(first_post(&ed_page)["viewer"], serde_json::json!({}));
        assert!(!faye_body.contains(JET) && !jet_body.contains(FAYE));
        assert!(!ed_body.contains(FAYE) && !ed_body.contains(JET));
    }

    #[test]
    fn a_like_that_arrives_before_its_post_counts_once_the_post_arrives() {
        let lifecycle = serving_lifecycle(&[FAYE]);
        apply_interactions(&lifecycle, JET, 1, upserting(vec![like(JET, "early")]));
        let (page, _) = serve_as(&lifecycle, FAYE);
        assert!(page["feed"].as_array().unwrap().is_empty());

        publish_post(&lifecycle, 1);

        let (page, _) = serve_as(&lifecycle, FAYE);
        assert_eq!(first_post(&page)["likeCount"], 1);
    }

    #[test]
    fn an_expired_like_is_not_counted_and_no_liker_is_named() {
        let lifecycle = serving_lifecycle(&[ED]);
        publish_post(&lifecycle, 1);
        let expired = interaction(
            InteractionKind::Like,
            FAYE,
            "old",
            SPIKE_POST,
            "bebop",
            EXPIRED_AT,
        );
        apply_interactions(&lifecycle, FAYE, 1, upserting(vec![expired]));
        apply_interactions(&lifecycle, JET, 1, upserting(vec![like(JET, "live")]));
        let before_expiry = FeedQuery {
            as_of: "2026-09-19T00:00:00.000Z",
            ..query("bebop", None)
        };
        let (earlier, _) = lifecycle
            .serve_viewer_feed(ED, &registry(), before_expiry)
            .unwrap();
        let earlier: serde_json::Value = serde_json::from_slice(&earlier).unwrap();
        assert_eq!(
            first_post(&earlier)["likeCount"],
            2,
            "the expired row is still stored"
        );

        let (page, body) = serve_as(&lifecycle, ED);

        assert_eq!(first_post(&page)["likeCount"], 1);
        assert!(!body.contains(FAYE) && !body.contains(JET));
    }

    fn fifty_posts() -> Vec<ProjectionPost> {
        (0..50)
            .map(|index| ProjectionPost {
                uri: format!("at://did:plc:spike/zone.stratos.feed.post/bang-{index:02}"),
                sort_at: format!("2026-09-21T01:{index:02}:00.000Z"),
                boundaries: vec!["bebop".to_owned()],
                ..reader_post()
            })
            .collect()
    }

    fn median_and_worst(
        mut samples: Vec<std::time::Duration>,
    ) -> (std::time::Duration, std::time::Duration) {
        samples.sort();
        (samples[samples.len() / 2], samples[samples.len() - 1])
    }

    #[test]
    fn a_fifty_post_page_with_ten_likes_each_serves_every_count() {
        const SAMPLES: usize = 25;
        let lifecycle = serving_lifecycle(&[FAYE]);
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: SPIKE.to_owned(),
                sequence: 1,
                upserts: fifty_posts(),
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:00:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        let measure = || {
            (0..SAMPLES)
                .map(|_| {
                    let started = std::time::Instant::now();
                    let served = serve_as(&lifecycle, FAYE);
                    let elapsed = started.elapsed();
                    assert_eq!(served.0["feed"].as_array().unwrap().len(), 50);
                    elapsed
                })
                .collect::<Vec<_>>()
        };
        let (bare_median, bare_worst) = median_and_worst(measure());

        for liker in 0..10 {
            let did = format!("did:plc:crew-{liker}");
            let likes = fifty_posts()
                .iter()
                .map(|post| {
                    interaction(
                        InteractionKind::Like,
                        &did,
                        post.uri.rsplit('/').next().unwrap(),
                        &post.uri,
                        "bebop",
                        LIVE_UNTIL,
                    )
                })
                .collect();
            apply_interactions(&lifecycle, &did, 1, upserting(likes));
        }
        let (liked_median, liked_worst) = median_and_worst(measure());

        let (page, _) = serve_as(&lifecycle, FAYE);
        assert!(
            page["feed"]
                .as_array()
                .unwrap()
                .iter()
                .all(|entry| entry["post"]["likeCount"] == 10)
        );
        eprintln!(
            "page_timing posts=50 samples={SAMPLES} without_interactions_median_us={} without_interactions_worst_us={} likes_per_post=10 with_interactions_median_us={} with_interactions_worst_us={}",
            bare_median.as_micros(),
            bare_worst.as_micros(),
            liked_median.as_micros(),
            liked_worst.as_micros(),
        );
    }

    #[test]
    fn serves_reply_count_and_filters_replies_when_requested() {
        let lifecycle = serving_lifecycle(&[FAYE, JET]);
        let reply_uri = "at://did:plc:jetblack/zone.stratos.feed.post/reply-one";
        let cross_boundary_reply = "at://did:plc:faye/zone.stratos.feed.post/red-tail-reply";
        publish_post(&lifecycle, 1);
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: JET.to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: reply_uri.to_owned(),
                    author_did: JET.to_owned(),
                    cid: "bafyjetreply".to_owned(),
                    sort_at: "2026-09-21T02:00:00.000Z".to_owned(),
                    indexed_at: "2026-09-21T02:00:00.000Z".to_owned(),
                    retained_at: LIVE_UNTIL.to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "Carry that weight",
                        "createdAt": "2026-09-21T02:00:00.000Z",
                        "reply": {
                            "parent": { "uri": SPIKE_POST, "cid": "bafyreia" },
                            "root": { "uri": SPIKE_POST, "cid": "bafyreia" }
                        }
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec!["bebop".to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: "2026-09-21T02:00:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: FAYE.to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: cross_boundary_reply.to_owned(),
                    author_did: FAYE.to_owned(),
                    cid: "bafyfayereply".to_owned(),
                    sort_at: "2026-09-21T02:01:00.000Z".to_owned(),
                    indexed_at: "2026-09-21T02:01:00.000Z".to_owned(),
                    retained_at: LIVE_UNTIL.to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "Red tail only",
                        "createdAt": "2026-09-21T02:01:00.000Z",
                        "reply": {
                            "parent": { "uri": SPIKE_POST, "cid": "bafyreia" },
                            "root": { "uri": SPIKE_POST, "cid": "bafyreia" }
                        }
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec!["red-tail".to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: "2026-09-21T02:01:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let (all, _) = serve_as(&lifecycle, FAYE);
        assert_eq!(all["feed"].as_array().unwrap().len(), 2);
        assert_eq!(all["feed"][0]["post"]["uri"], reply_uri);
        assert_eq!(all["feed"][0]["post"]["replyCount"], 0);
        assert_eq!(all["feed"][1]["post"]["uri"], SPIKE_POST);
        assert_eq!(all["feed"][1]["post"]["replyCount"], 1);

        let (top_only_bytes, top_count) = lifecycle
            .serve_viewer_feed(
                FAYE,
                &registry(),
                FeedQuery {
                    filter: crate::store::FeedFilter::PostsNoReplies,
                    ..query("bebop", None)
                },
            )
            .unwrap();
        assert_eq!(top_count, 1);
        let top_only: serde_json::Value = serde_json::from_slice(&top_only_bytes).unwrap();
        assert_eq!(top_only["feed"].as_array().unwrap().len(), 1);
        assert_eq!(top_only["feed"][0]["post"]["uri"], SPIKE_POST);
        assert_eq!(top_only["feed"][0]["post"]["replyCount"], 1);

        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: JET.to_owned(),
                sequence: 2,
                upserts: Vec::new(),
                deletes: vec![reply_uri.to_owned()],
                updated_at: "2026-09-21T02:02:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        let (after_delete, _) = serve_as(&lifecycle, FAYE);
        assert_eq!(after_delete["feed"].as_array().unwrap().len(), 1);
        assert_eq!(after_delete["feed"][0]["post"]["replyCount"], 0);
    }

    #[test]
    fn serve_posts_filters_boundaries_takedowns_and_readiness() {
        let lifecycle = serving_lifecycle(&[FAYE, JET]);
        let feeds = FeedRegistry::new([
            FeedDescription {
                id: "bebop".to_owned(),
                boundary: "bebop".to_owned(),
                display_name: None,
                description: None,
            },
            FeedDescription {
                id: "swordfish".to_owned(),
                boundary: "swordfish".to_owned(),
                display_name: None,
                description: None,
            },
        ])
        .unwrap();
        let stratos_uri = "at://did:plc:spike/zone.stratos.feed.post/see-you";
        let unserved_uri = "at://did:plc:spike/zone.stratos.feed.post/red-tail-only";
        let takedown_uri = "at://did:plc:spike/zone.stratos.feed.post/taken-down";

        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: SPIKE.to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: stratos_uri.to_owned(),
                        boundaries: vec!["bebop".to_owned(), "red-tail".to_owned()],
                        blob_refs_json: serde_json::to_vec(&serde_json::json!([
                            {
                                "cid": "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku",
                                "mimeType": "image/png"
                            }
                        ]))
                        .unwrap(),
                        ..reader_post()
                    },
                    ProjectionPost {
                        uri: unserved_uri.to_owned(),
                        cid: "bafyunserved".to_owned(),
                        sort_at: "2026-09-21T01:05:00.000Z".to_owned(),
                        boundaries: vec!["red-tail".to_owned()],
                        ..reader_post()
                    },
                    ProjectionPost {
                        uri: takedown_uri.to_owned(),
                        cid: "bafytakedown".to_owned(),
                        sort_at: "2026-09-21T01:06:00.000Z".to_owned(),
                        boundaries: vec!["bebop".to_owned()],
                        ..reader_post()
                    },
                ],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:06:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        lifecycle
            .apply_label_page(
                &crate::moderation_label::LabelPage {
                    cursor: 1,
                    skipped_subjects: 0,
                    labels: vec![crate::moderation_label::ModerationLabel {
                        seq: 1,
                        subject: crate::moderation_label::LabelSubject::Record {
                            uri: takedown_uri.to_owned(),
                            author_did: SPIKE.to_owned(),
                        },
                        neg: false,
                    }],
                },
                "2026-09-21T01:07:00.000Z",
            )
            .unwrap();
        lifecycle.mark_labels_current();

        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: JET.to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: "at://did:plc:jetblack/zone.stratos.feed.post/reply-both".to_owned(),
                    author_did: JET.to_owned(),
                    cid: "bafyjet".to_owned(),
                    sort_at: "2026-09-21T02:00:00.000Z".to_owned(),
                    indexed_at: "2026-09-21T02:00:00.000Z".to_owned(),
                    retained_at: LIVE_UNTIL.to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "Both",
                        "reply": {
                            "parent": { "uri": stratos_uri, "cid": "bafyreia" },
                            "root": { "uri": stratos_uri, "cid": "bafyreia" }
                        }
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec!["bebop".to_owned(), "swordfish".to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: "2026-09-21T02:00:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        lifecycle
            .apply_viewer_authorization(
                AuthorityGrant {
                    did: FAYE.to_owned(),
                    boundaries: vec![
                        "bebop".to_owned(),
                        "swordfish".to_owned(),
                        "red-tail".to_owned(),
                    ],
                    expires_at: NOW + 60,
                },
                NOW,
            )
            .unwrap();

        let missing_uri = "at://did:plc:ed/zone.stratos.feed.post/none";
        let (bytes, count) = lifecycle
            .serve_viewer_posts(
                FAYE,
                &feeds,
                &[
                    missing_uri.to_owned(),
                    unserved_uri.to_owned(),
                    takedown_uri.to_owned(),
                    stratos_uri.to_owned(),
                ],
                NOW,
                AS_OF,
                "https://feedgen.example.test",
            )
            .unwrap();
        assert_eq!(count, 1);
        let response: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let posts = response["posts"].as_array().unwrap();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0]["uri"], stratos_uri);
        assert_eq!(posts[0]["boundaries"], serde_json::json!(["bebop"]));
        assert_eq!(posts[0]["likeCount"], 0);
        assert_eq!(posts[0]["repostCount"], 0);
        assert_eq!(posts[0]["replyCount"], 1);
        assert!(posts[0]["blobs"].as_array().is_some_and(|b| b.len() == 1));

        // Ready viewer with empty overlap gets { "posts": [] }.
        lifecycle
            .apply_viewer_authorization(
                AuthorityGrant {
                    did: ED.to_owned(),
                    boundaries: vec!["red-tail".to_owned()],
                    expires_at: NOW + 60,
                },
                NOW,
            )
            .unwrap();
        let (empty_bytes, empty_count) = lifecycle
            .serve_viewer_posts(
                ED,
                &feeds,
                &[stratos_uri.to_owned()],
                NOW,
                AS_OF,
                "https://feedgen.example.test",
            )
            .unwrap();
        assert_eq!(empty_count, 0);
        let empty_json: serde_json::Value = serde_json::from_slice(&empty_bytes).unwrap();
        assert_eq!(empty_json, serde_json::json!({ "posts": [] }));

        lifecycle.mark_read_unavailable();
        assert!(matches!(
            lifecycle.serve_viewer_posts(
                ED,
                &feeds,
                &[stratos_uri.to_owned()],
                NOW,
                AS_OF,
                "https://feedgen.example.test",
            ),
            Err(FeedServiceError::FeedNotReady)
        ));
    }

    #[test]
    fn serve_posts_strips_unauthorized_served_boundaries_from_post_view() {
        let lifecycle = serving_lifecycle(&[FAYE]);
        let feeds = FeedRegistry::new([
            FeedDescription {
                id: "bebop".to_owned(),
                boundary: "bebop".to_owned(),
                display_name: None,
                description: None,
            },
            FeedDescription {
                id: "swordfish".to_owned(),
                boundary: "swordfish".to_owned(),
                display_name: None,
                description: None,
            },
        ])
        .unwrap();
        let multi_uri = "at://did:plc:spike/zone.stratos.feed.post/multi-boundary";

        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: SPIKE.to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: multi_uri.to_owned(),
                    boundaries: vec![
                        "bebop".to_owned(),
                        "swordfish".to_owned(),
                        "red-tail".to_owned(),
                    ],
                    ..reader_post()
                }],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:06:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        lifecycle.mark_labels_current();

        lifecycle
            .apply_viewer_authorization(
                AuthorityGrant {
                    did: FAYE.to_owned(),
                    boundaries: vec!["bebop".to_owned()],
                    expires_at: NOW + 60,
                },
                NOW,
            )
            .unwrap();

        let (bytes, count) = lifecycle
            .serve_viewer_posts(
                FAYE,
                &feeds,
                &[multi_uri.to_owned()],
                NOW,
                AS_OF,
                "https://feedgen.example.test",
            )
            .unwrap();
        assert_eq!(count, 1);
        let response: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            response["posts"][0]["boundaries"],
            serde_json::json!(["bebop"])
        );
    }

    #[test]
    fn serve_posts_returns_interaction_counts_and_viewer_state_in_order() {
        let lifecycle = serving_lifecycle(&[FAYE, JET]);
        let feeds = FeedRegistry::new([FeedDescription {
            id: "bebop".to_owned(),
            boundary: "bebop".to_owned(),
            display_name: None,
            description: None,
        }])
        .unwrap();
        let first_uri = "at://did:plc:spike/zone.stratos.feed.post/first";
        let second_uri = "at://did:plc:spike/zone.stratos.feed.post/second";
        let like_uri = "at://did:plc:faye/app.bsky.feed.like/l1";
        let repost_uri = "at://did:plc:faye/app.bsky.feed.repost/r1";

        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: SPIKE.to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: first_uri.to_owned(),
                        cid: "bafyfirst".to_owned(),
                        sort_at: "2026-09-21T01:00:00.000Z".to_owned(),
                        boundaries: vec!["bebop".to_owned()],
                        ..reader_post()
                    },
                    ProjectionPost {
                        uri: second_uri.to_owned(),
                        cid: "bafysecond".to_owned(),
                        sort_at: "2026-09-21T01:05:00.000Z".to_owned(),
                        boundaries: vec!["bebop".to_owned()],
                        ..reader_post()
                    },
                ],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:05:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: FAYE.to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: "at://did:plc:faye/zone.stratos.feed.post/reply1".to_owned(),
                    author_did: FAYE.to_owned(),
                    cid: "bafyreply".to_owned(),
                    sort_at: "2026-09-21T01:10:00.000Z".to_owned(),
                    indexed_at: "2026-09-21T01:10:00.000Z".to_owned(),
                    retained_at: LIVE_UNTIL.to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "Reply",
                        "reply": {
                            "parent": { "uri": first_uri, "cid": "bafyfirst" },
                            "root": { "uri": first_uri, "cid": "bafyfirst" }
                        }
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec!["bebop".to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:10:00.000Z".to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![
                        ProjectionInteraction {
                            uri: like_uri.to_owned(),
                            actor_did: FAYE.to_owned(),
                            kind: InteractionKind::Like,
                            subject_uri: first_uri.to_owned(),
                            boundary: "bebop".to_owned(),
                            indexed_at: "2026-09-21T01:10:00.000Z".to_owned(),
                            retained_at: LIVE_UNTIL.to_owned(),
                        },
                        ProjectionInteraction {
                            uri: repost_uri.to_owned(),
                            actor_did: FAYE.to_owned(),
                            kind: InteractionKind::Repost,
                            subject_uri: second_uri.to_owned(),
                            boundary: "bebop".to_owned(),
                            indexed_at: "2026-09-21T01:10:00.000Z".to_owned(),
                            retained_at: LIVE_UNTIL.to_owned(),
                        },
                    ],
                    deletes: Vec::new(),
                },
            })
            .unwrap();
        lifecycle.mark_labels_current();
        lifecycle
            .apply_viewer_authorization(
                AuthorityGrant {
                    did: FAYE.to_owned(),
                    boundaries: vec!["bebop".to_owned()],
                    expires_at: NOW + 60,
                },
                NOW,
            )
            .unwrap();

        let (bytes, count) = lifecycle
            .serve_viewer_posts(
                FAYE,
                &feeds,
                &[second_uri.to_owned(), first_uri.to_owned()],
                NOW,
                AS_OF,
                "https://feedgen.example.test",
            )
            .unwrap();
        assert_eq!(count, 2);
        let response: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        let posts = response["posts"].as_array().unwrap();
        assert_eq!(posts[0]["uri"], second_uri);
        assert_eq!(posts[0]["repostCount"], 1);
        assert_eq!(posts[0]["viewer"]["repost"], repost_uri);
        assert_eq!(posts[1]["uri"], first_uri);
        assert_eq!(posts[1]["likeCount"], 1);
        assert_eq!(posts[1]["replyCount"], 1);
        assert_eq!(posts[1]["viewer"]["like"], like_uri);
        assert_eq!(posts[1]["viewer"]["likeBoundary"], "bebop");
    }

    #[test]
    fn serve_thread_handles_not_found_parent_hidden_children_and_deep_iterative_fold() {
        let lifecycle = serving_lifecycle(&[FAYE, JET]);
        let feeds = FeedRegistry::new([FeedDescription {
            id: "bebop".to_owned(),
            boundary: "bebop".to_owned(),
            display_name: None,
            description: None,
        }])
        .unwrap();

        let mut spike_posts = Vec::new();
        for idx in 0..=80 {
            let uri = format!("at://did:plc:spike/zone.stratos.feed.post/chain-{idx:02}");
            let mut value = serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": format!("Chain {idx}"),
                "createdAt": format!("2026-09-21T01:{:02}:00.000Z", idx % 60),
            });
            if idx > 0 {
                let parent = format!(
                    "at://did:plc:spike/zone.stratos.feed.post/chain-{:02}",
                    idx - 1
                );
                value["reply"] = serde_json::json!({
                    "parent": { "uri": parent, "cid": "bafyp" },
                    "root": { "uri": "at://did:plc:spike/zone.stratos.feed.post/chain-00", "cid": "bafy0" }
                });
            }
            spike_posts.push(ProjectionPost {
                uri,
                author_did: SPIKE.to_owned(),
                cid: format!("bafyc{idx:02}"),
                sort_at: format!("2026-09-21T01:{:02}:{:02}.000Z", idx / 60, idx % 60),
                indexed_at: "2026-09-21T01:00:00.000Z".to_owned(),
                retained_at: LIVE_UNTIL.to_owned(),
                record_json: serde_json::to_vec(&value).unwrap(),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec!["bebop".to_owned()],
            });
        }
        let unserved_parent = "at://did:plc:spike/zone.stratos.feed.post/red-tail-parent";
        let orphan_focal = "at://did:plc:spike/zone.stratos.feed.post/orphan-focal";
        let hidden_child = "at://did:plc:spike/zone.stratos.feed.post/hidden-child";
        let chain_80 = "at://did:plc:spike/zone.stratos.feed.post/chain-80";
        spike_posts.push(ProjectionPost {
            uri: unserved_parent.to_owned(),
            boundaries: vec!["red-tail".to_owned()],
            ..reader_post()
        });
        spike_posts.push(ProjectionPost {
            uri: orphan_focal.to_owned(),
            record_json: serde_json::to_vec(&serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": "Orphan",
                "reply": {
                    "parent": { "uri": unserved_parent, "cid": "bafyp" },
                    "root": { "uri": unserved_parent, "cid": "bafyp" }
                }
            }))
            .unwrap(),
            boundaries: vec!["bebop".to_owned()],
            ..reader_post()
        });
        spike_posts.push(ProjectionPost {
            uri: hidden_child.to_owned(),
            record_json: serde_json::to_vec(&serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": "Hidden",
                "reply": {
                    "parent": { "uri": chain_80, "cid": "bafyc80" },
                    "root": { "uri": chain_80, "cid": "bafyc80" }
                }
            }))
            .unwrap(),
            boundaries: vec!["red-tail".to_owned()],
            ..reader_post()
        });

        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: SPIKE.to_owned(),
                sequence: 1,
                upserts: spike_posts,
                deletes: Vec::new(),
                updated_at: "2026-09-21T02:00:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let (chain_bytes, _) = lifecycle
            .serve_viewer_thread(
                FAYE,
                &feeds,
                crate::feed_service::ThreadQuery {
                    uri: chain_80,
                    depth: 6,
                    parent_height: 80,
                    now: NOW,
                    as_of: AS_OF,
                    blob_base_url: "https://feedgen.example.test",
                },
            )
            .unwrap();
        let chain_json: serde_json::Value = serde_json::from_slice(&chain_bytes).unwrap();
        assert_eq!(
            chain_json["thread"]["$type"],
            "zone.stratos.feedgen.getPostThread#threadViewPost"
        );
        assert!(chain_json["thread"].get("replies").is_none());
        let mut cursor = &chain_json["thread"];
        for expected_idx in (0..=80).rev() {
            assert_eq!(
                cursor["post"]["uri"],
                format!("at://did:plc:spike/zone.stratos.feed.post/chain-{expected_idx:02}")
            );
            if expected_idx > 0 {
                cursor = &cursor["parent"];
            }
        }
        assert!(cursor.get("parent").is_none());

        let (orphan_bytes, _) = lifecycle
            .serve_viewer_thread(
                FAYE,
                &feeds,
                crate::feed_service::ThreadQuery {
                    uri: orphan_focal,
                    depth: 6,
                    parent_height: 80,
                    now: NOW,
                    as_of: AS_OF,
                    blob_base_url: "https://feedgen.example.test",
                },
            )
            .unwrap();
        let orphan_json: serde_json::Value = serde_json::from_slice(&orphan_bytes).unwrap();
        assert_eq!(
            orphan_json["thread"]["parent"],
            serde_json::json!({
                "$type": "zone.stratos.feedgen.getPostThread#notFoundPost",
                "uri": unserved_parent,
                "notFound": true,
            })
        );

        assert!(matches!(
            lifecycle.serve_viewer_thread(
                FAYE,
                &feeds,
                crate::feed_service::ThreadQuery {
                    uri: unserved_parent,
                    depth: 6,
                    parent_height: 80,
                    now: NOW,
                    as_of: AS_OF,
                    blob_base_url: "https://feedgen.example.test",
                },
            ),
            Err(FeedServiceError::PostNotFound)
        ));
    }

    #[test]
    fn serve_thread_hides_taken_down_parent_and_omits_taken_down_child() {
        let lifecycle = serving_lifecycle(&[FAYE, JET]);
        let feeds = FeedRegistry::new([FeedDescription {
            id: "bebop".to_owned(),
            boundary: "bebop".to_owned(),
            display_name: None,
            description: None,
        }])
        .unwrap();
        let parent_uri = "at://did:plc:spike/zone.stratos.feed.post/td-parent";
        let focal_uri = "at://did:plc:spike/zone.stratos.feed.post/td-focal";
        let child_uri = "at://did:plc:jetblack/zone.stratos.feed.post/td-child";

        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: SPIKE.to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: parent_uri.to_owned(),
                        boundaries: vec!["bebop".to_owned()],
                        ..reader_post()
                    },
                    ProjectionPost {
                        uri: focal_uri.to_owned(),
                        record_json: serde_json::to_vec(&serde_json::json!({
                            "$type": "zone.stratos.feed.post",
                            "text": "Middle",
                            "reply": {
                                "parent": { "uri": parent_uri, "cid": "bafyp" },
                                "root": { "uri": parent_uri, "cid": "bafyp" }
                            }
                        }))
                        .unwrap(),
                        boundaries: vec!["bebop".to_owned()],
                        ..reader_post()
                    },
                ],
                deletes: Vec::new(),
                updated_at: "2026-09-21T02:00:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: JET.to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: child_uri.to_owned(),
                    author_did: JET.to_owned(),
                    cid: "bafyjc".to_owned(),
                    sort_at: "2026-09-21T02:01:00.000Z".to_owned(),
                    indexed_at: "2026-09-21T02:01:00.000Z".to_owned(),
                    retained_at: LIVE_UNTIL.to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "Child",
                        "reply": {
                            "parent": { "uri": focal_uri, "cid": "bafyf" },
                            "root": { "uri": parent_uri, "cid": "bafyp" }
                        }
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec!["bebop".to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: "2026-09-21T02:01:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        lifecycle
            .apply_label_page(
                &crate::moderation_label::LabelPage {
                    cursor: 1,
                    skipped_subjects: 0,
                    labels: vec![
                        crate::moderation_label::ModerationLabel {
                            seq: 1,
                            subject: crate::moderation_label::LabelSubject::Record {
                                uri: parent_uri.to_owned(),
                                author_did: SPIKE.to_owned(),
                            },
                            neg: false,
                        },
                        crate::moderation_label::ModerationLabel {
                            seq: 2,
                            subject: crate::moderation_label::LabelSubject::Record {
                                uri: child_uri.to_owned(),
                                author_did: JET.to_owned(),
                            },
                            neg: false,
                        },
                    ],
                },
                "2026-09-21T02:02:00.000Z",
            )
            .unwrap();
        lifecycle.mark_labels_current();

        let (bytes, _) = lifecycle
            .serve_viewer_thread(
                FAYE,
                &feeds,
                crate::feed_service::ThreadQuery {
                    uri: focal_uri,
                    depth: 6,
                    parent_height: 80,
                    now: NOW,
                    as_of: AS_OF,
                    blob_base_url: "https://feedgen.example.test",
                },
            )
            .unwrap();
        let json: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(
            json["thread"]["parent"],
            serde_json::json!({
                "$type": "zone.stratos.feedgen.getPostThread#notFoundPost",
                "uri": parent_uri,
                "notFound": true,
            })
        );
        assert!(json["thread"].get("replies").is_none());
    }

    #[test]
    fn interaction_policy_suppresses_disabled_interactions_across_feed_posts_and_thread() {
        use crate::config::InteractionPolicy;

        let policy = InteractionPolicy::new([InteractionKind::Repost]);
        let lifecycle = serving_lifecycle(&[FAYE]).with_interaction_policy(policy.clone());
        let feeds = FeedRegistry::new([FeedDescription {
            id: "bebop".to_owned(),
            boundary: "bebop".to_owned(),
            display_name: None,
            description: None,
        }])
        .unwrap();

        let parent_uri = "at://did:plc:spike/zone.stratos.feed.post/parent";
        let focal_uri = SPIKE_POST;
        let child_uri = "at://did:plc:spike/zone.stratos.feed.post/child";
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: SPIKE.to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: parent_uri.to_owned(),
                        boundaries: vec!["bebop".to_owned()],
                        ..reader_post()
                    },
                    ProjectionPost {
                        uri: focal_uri.to_owned(),
                        record_json: serde_json::to_vec(&serde_json::json!({
                            "$type": "zone.stratos.feed.post",
                            "text": "Bang",
                            "reply": {
                                "parent": { "uri": parent_uri, "cid": "bafyp" },
                                "root": { "uri": parent_uri, "cid": "bafyp" }
                            }
                        }))
                        .unwrap(),
                        boundaries: vec!["bebop".to_owned()],
                        ..reader_post()
                    },
                    ProjectionPost {
                        uri: child_uri.to_owned(),
                        record_json: serde_json::to_vec(&serde_json::json!({
                            "$type": "zone.stratos.feed.post",
                            "text": "Reply",
                            "reply": {
                                "parent": { "uri": focal_uri, "cid": "bafyreia" },
                                "root": { "uri": parent_uri, "cid": "bafyp" }
                            }
                        }))
                        .unwrap(),
                        boundaries: vec!["bebop".to_owned()],
                        ..reader_post()
                    },
                ],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:00:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        // Pre-existing like + repost rows in SQLite from before reposts were disabled.
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: FAYE.to_owned(),
                sequence: 1,
                upserts: Vec::new(),
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:01:00.000Z".to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![
                        ProjectionInteraction {
                            uri: format!("at://{FAYE}/app.bsky.feed.like/like-1"),
                            actor_did: FAYE.to_owned(),
                            kind: InteractionKind::Like,
                            subject_uri: focal_uri.to_owned(),
                            boundary: "bebop".to_owned(),
                            indexed_at: "2026-09-21T01:01:00.000Z".to_owned(),
                            retained_at: LIVE_UNTIL.to_owned(),
                        },
                        ProjectionInteraction {
                            uri: format!("at://{FAYE}/app.bsky.feed.repost/repost-1"),
                            actor_did: FAYE.to_owned(),
                            kind: InteractionKind::Repost,
                            subject_uri: focal_uri.to_owned(),
                            boundary: "bebop".to_owned(),
                            indexed_at: "2026-09-21T01:01:00.000Z".to_owned(),
                            retained_at: LIVE_UNTIL.to_owned(),
                        },
                    ],
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        let (feed_bytes, _) = lifecycle
            .serve_viewer_feed(FAYE, &feeds, query("bebop", None))
            .unwrap();
        let feed_json: serde_json::Value = serde_json::from_slice(&feed_bytes).unwrap();
        let feed_post = feed_json["feed"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["post"]["uri"] == focal_uri)
            .unwrap()["post"]
            .clone();
        assert_eq!(feed_post["likeCount"], 1);
        assert_eq!(
            feed_post["viewer"]["like"],
            format!("at://{FAYE}/app.bsky.feed.like/like-1")
        );
        assert_eq!(feed_post["repostCount"], 0);
        assert!(feed_post["viewer"].get("repost").is_none());

        let (posts_bytes, _) = lifecycle
            .serve_viewer_posts(
                FAYE,
                &feeds,
                &[focal_uri.to_owned()],
                NOW,
                AS_OF,
                "https://feedgen.example.test",
            )
            .unwrap();
        let posts_json: serde_json::Value = serde_json::from_slice(&posts_bytes).unwrap();
        assert_eq!(posts_json["posts"][0]["likeCount"], 1);
        assert_eq!(
            posts_json["posts"][0]["viewer"]["like"],
            format!("at://{FAYE}/app.bsky.feed.like/like-1")
        );
        assert_eq!(posts_json["posts"][0]["repostCount"], 0);
        assert!(posts_json["posts"][0]["viewer"].get("repost").is_none());

        let (thread_bytes, _) = lifecycle
            .serve_viewer_thread(
                FAYE,
                &feeds,
                crate::feed_service::ThreadQuery {
                    uri: focal_uri,
                    depth: 2,
                    parent_height: 2,
                    now: NOW,
                    as_of: AS_OF,
                    blob_base_url: "https://feedgen.example.test",
                },
            )
            .unwrap();
        let thread_json: serde_json::Value = serde_json::from_slice(&thread_bytes).unwrap();
        let focal_thread_post = &thread_json["thread"]["post"];
        assert_eq!(focal_thread_post["likeCount"], 1);
        assert_eq!(
            focal_thread_post["viewer"]["like"],
            format!("at://{FAYE}/app.bsky.feed.like/like-1")
        );
        assert_eq!(focal_thread_post["repostCount"], 0);
        assert!(focal_thread_post["viewer"].get("repost").is_none());

        // Direct FeedService::with_policy check disabling likes instead.
        let like_disabled = InteractionPolicy::new([InteractionKind::Like]);
        lifecycle.read(|reader| {
            let service = FeedService::with_policy(&feeds, reader, &like_disabled);
            let response = service
                .serve(
                    ViewerAuthorization {
                        did: FAYE,
                        boundaries: &["bebop".to_owned()],
                        expires_at: NOW + 60,
                    },
                    query("bebop", None),
                )
                .unwrap();
            let post = &response
                .feed
                .iter()
                .find(|item| item.post.uri == focal_uri)
                .unwrap()
                .post;
            assert_eq!(post.like_count, 0);
            assert_eq!(post.viewer.like, None);
            assert_eq!(post.repost_count, 1);
            assert_eq!(
                post.viewer.repost.as_deref(),
                Some(format!("at://{FAYE}/app.bsky.feed.repost/repost-1").as_str())
            );
        });
    }

    #[test]
    fn serve_notifications_serialized_returns_mixed_custody_notifications_and_respects_policy() {
        use crate::config::InteractionPolicy;

        let feeds = registry();
        let lifecycle = serving_lifecycle(&[SPIKE]);
        let root_uri = SPIKE_POST;
        let reply_uri = format!("at://{FAYE}/zone.stratos.feed.post/reply-1");
        let like_uri = format!("at://{FAYE}/app.bsky.feed.like/like-1");

        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: SPIKE.to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: root_uri.to_owned(),
                    boundaries: vec!["bebop".to_owned(), "red-tail".to_owned()],
                    ..reader_post()
                }],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:00:00.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        lifecycle
            .apply_actor_page(ActorPage {
                authority_did: AUTHORITY.to_owned(),
                actor_did: FAYE.to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: reply_uri.clone(),
                    author_did: FAYE.to_owned(),
                    cid: "bafyreireply".to_owned(),
                    sort_at: "2026-09-21T02:00:00.000Z".to_owned(),
                    indexed_at: "2026-09-21T02:00:00.000Z".to_owned(),
                    retained_at: "2026-09-22T01:00:00.000Z".to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "Bell peppers and beef",
                        "reply": {
                            "parent": { "uri": root_uri, "cid": "bafyreia" },
                            "root": { "uri": root_uri, "cid": "bafyreia" },
                        }
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec!["bebop".to_owned(), "reddragon".to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: "2026-09-21T02:00:00.000Z".to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![ProjectionInteraction {
                        uri: like_uri.clone(),
                        actor_did: FAYE.to_owned(),
                        kind: InteractionKind::Like,
                        subject_uri: root_uri.to_owned(),
                        boundary: "bebop".to_owned(),
                        indexed_at: "2026-09-21T01:30:00.000Z".to_owned(),
                        retained_at: "2026-09-22T01:00:00.000Z".to_owned(),
                    }],
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        let notif_query = super::NotificationsQuery {
            cursor: None,
            limit: 50,
            now: NOW,
            as_of: AS_OF,
        };
        let (bytes, count) = lifecycle
            .serve_viewer_notifications(SPIKE, &feeds, notif_query)
            .unwrap();
        assert_eq!(count, 2);
        let parsed: serde_json::Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(parsed["notifications"][0]["uri"], reply_uri);
        assert_eq!(parsed["notifications"][0]["reason"], "reply");
        assert_eq!(parsed["notifications"][0]["reasonSubject"], root_uri);
        assert_eq!(parsed["notifications"][0]["cid"], "bafyreireply");
        assert_eq!(
            parsed["notifications"][0]["record"]["text"],
            "Bell peppers and beef"
        );
        // Boundaries filtered to Spike's visible feed boundaries (reddragon omitted).
        assert_eq!(
            parsed["notifications"][0]["boundaries"],
            serde_json::json!(["bebop"])
        );
        assert_eq!(parsed["notifications"][1]["uri"], like_uri);
        assert_eq!(parsed["notifications"][1]["reason"], "like");
        assert!(parsed["notifications"][1].get("cid").is_none());
        assert!(parsed["notifications"][1].get("record").is_none());

        // InteractionPolicy disabling likes suppresses like notifications.
        let like_disabled = InteractionPolicy::new([InteractionKind::Like]);
        lifecycle.read(|reader| {
            let service = FeedService::with_policy(&feeds, reader, &like_disabled);
            let (filtered_bytes, filtered_count) = service
                .serve_notifications_serialized(
                    ViewerAuthorization {
                        did: SPIKE,
                        boundaries: &["bebop".to_owned()],
                        expires_at: NOW + 60,
                    },
                    notif_query,
                )
                .unwrap();
            assert_eq!(filtered_count, 1);
            let filtered_json: serde_json::Value = serde_json::from_slice(&filtered_bytes).unwrap();
            assert_eq!(filtered_json["notifications"].as_array().unwrap().len(), 1);
            assert_eq!(filtered_json["notifications"][0]["reason"], "reply");

            // Empty visible_boundaries returns empty array while ready.
            let (empty_bytes, empty_count) = service
                .serve_notifications_serialized(
                    ViewerAuthorization {
                        did: SPIKE,
                        boundaries: &["nonexistent".to_owned()],
                        expires_at: NOW + 60,
                    },
                    notif_query,
                )
                .unwrap();
            assert_eq!(empty_count, 0);
            let empty_json: serde_json::Value = serde_json::from_slice(&empty_bytes).unwrap();
            assert_eq!(empty_json, serde_json::json!({ "notifications": [] }));

            // Malformed cursor falls back to the first page.
            let (malformed_bytes, malformed_count) = service
                .serve_notifications_serialized(
                    ViewerAuthorization {
                        did: SPIKE,
                        boundaries: &["bebop".to_owned()],
                        expires_at: NOW + 60,
                    },
                    crate::feed_service::NotificationsQuery {
                        cursor: Some("not-a-valid-cursor"),
                        ..notif_query
                    },
                )
                .unwrap();
            assert_eq!(malformed_count, 1);
            let malformed_json: serde_json::Value =
                serde_json::from_slice(&malformed_bytes).unwrap();
            assert_eq!(malformed_json["notifications"][0]["reason"], "reply");
        });

        // Unready lifecycle with empty visible_boundaries still fails closed with FeedNotReady.
        lifecycle
            .apply_viewer_authorization(
                AuthorityGrant {
                    did: ED.to_owned(),
                    boundaries: vec!["nonexistent".to_owned()],
                    expires_at: NOW + 60,
                },
                NOW,
            )
            .unwrap();
        lifecycle.begin_reconciliation();
        assert!(matches!(
            lifecycle.serve_viewer_notifications(ED, &feeds, notif_query),
            Err(FeedServiceError::FeedNotReady)
        ));

        // Corrupt record_json fails closed with InvalidProjection.
        let bad_view = super::to_notification_view(
            crate::store::StoredNotification {
                uri: reply_uri,
                cid: Some("bafyreireply".to_owned()),
                author_did: FAYE.to_owned(),
                kind: crate::store::NotificationKind::Reply,
                reason_subject: root_uri.to_owned(),
                record_json: Some(b"{not-valid-json".to_vec()),
                indexed_at: "2026-09-21T02:00:00.000Z".to_owned(),
                boundaries: vec!["bebop".to_owned()],
            },
            &["bebop".to_owned()],
        );
        assert!(matches!(bad_view, Err(FeedServiceError::InvalidProjection)));
    }

    #[test]
    fn preserves_public_quote_embeds_verbatim_for_both_custodies() {
        let boundary = "did:web:stratos.example.test/bebop";
        let feeds = FeedRegistry::new([FeedDescription {
            id: "bebop".to_owned(),
            boundary: boundary.to_owned(),
            display_name: Some("Bebop".to_owned()),
            description: None,
        }])
        .unwrap();
        let mut store = EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap();

        let record_embed = serde_json::json!({
            "$type": "zone.stratos.feed.post",
            "text": "Quote public post",
            "createdAt": "2026-09-21T01:00:00.000Z",
            "embed": {
                "$type": "app.bsky.embed.record",
                "record": {
                    "uri": "at://did:plc:spikespiegel/app.bsky.feed.post/3kpublic",
                    "cid": "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku"
                }
            }
        });
        let record_with_media_embed = serde_json::json!({
            "$type": "zone.stratos.feed.post",
            "text": "Quote public post with media",
            "createdAt": "2026-09-21T01:01:00.000Z",
            "embed": {
                "$type": "app.bsky.embed.recordWithMedia",
                "record": {
                    "$type": "app.bsky.embed.record",
                    "record": {
                        "uri": "at://did:plc:spikespiegel/app.bsky.feed.post/3kpublic",
                        "cid": "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku"
                    }
                },
                "media": {
                    "$type": "app.bsky.embed.external",
                    "external": {
                        "uri": "https://bebop.example",
                        "title": "Bebop",
                        "description": "Space cowboy"
                    }
                }
            }
        });

        let repo_uri_quote = "at://did:plc:spike/zone.stratos.feed.post/quote-repo";
        let repo_uri_media = "at://did:plc:spike/zone.stratos.feed.post/quote-media-repo";
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:plc:stratos".to_owned(),
                actor_did: "did:plc:spike".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: repo_uri_quote.to_owned(),
                        author_did: "did:plc:spike".to_owned(),
                        cid: "bafyreia0".to_owned(),
                        sort_at: "2026-09-21T01:00:00.000Z".to_owned(),
                        indexed_at: "2026-09-21T01:00:00.000Z".to_owned(),
                        retained_at: "2026-09-22T01:00:00.000Z".to_owned(),
                        record_json: serde_json::to_vec(&record_embed).unwrap(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![boundary.to_owned()],
                    },
                    ProjectionPost {
                        uri: repo_uri_media.to_owned(),
                        author_did: "did:plc:spike".to_owned(),
                        cid: "bafyreia1".to_owned(),
                        sort_at: "2026-09-21T01:01:00.000Z".to_owned(),
                        indexed_at: "2026-09-21T01:01:00.000Z".to_owned(),
                        retained_at: "2026-09-22T01:00:00.000Z".to_owned(),
                        record_json: serde_json::to_vec(&record_with_media_embed).unwrap(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![boundary.to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: "2026-09-21T01:02:00.000Z".to_owned(),
                interactions: crate::store::InteractionChanges::default(),
            })
            .unwrap();

        let space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";
        store
            .replace_pds_space_members(
                boundary,
                vec![crate::store::PdsSpaceMember {
                    did: "did:plc:jetblack".to_owned(),
                }],
                "2026-09-21T00:00:00.000Z",
            )
            .unwrap();
        let generation = store
            .pds_member_generation(boundary, "did:plc:jetblack")
            .unwrap()
            .unwrap();
        let target = crate::store::VerifiedSpaceTarget {
            boundary: boundary.to_owned(),
            space_uri: space.to_owned(),
            actor_did: "did:plc:jetblack".to_owned(),
            host: "https://pds.example.test".to_owned(),
            generation,
        };
        let mut state = crate::space_set_hash::SetHashState::empty();
        let mut make_space_record = |rkey: &str, value: serde_json::Value| {
            let path =
                crate::space_set_hash::RecordPath::parse("zone.stratos.feed.post", rkey).unwrap();
            let bytes = crate::space_record::encode_record(&value).unwrap();
            let cid = crate::space_record::record_cid(&bytes);
            state.add(&crate::space_set_hash::set_hash_element(&path, &cid));
            crate::store::VerifiedSpaceRecord {
                path,
                cid,
                value: Some(value),
            }
        };
        let space_records = vec![
            make_space_record("quote-media-space", record_with_media_embed.clone()),
            make_space_record("quote-space", record_embed.clone()),
        ];
        let commit = crate::space_mac::MacVerifiedCommit::for_tests(
            "did:plc:jetblack",
            space,
            "3jzfcijpj2z2a",
            state.digest(),
        );
        store
            .replace_verified_space_repo(
                &target,
                &commit,
                &space_records,
                "2026-09-22T01:00:00.000Z",
                "2026-09-21T01:03:00.000Z",
            )
            .unwrap();

        let mut reader = ProjectionReader::new(store);
        reader.establish_session();
        let service = FeedService::new(&feeds, &reader);
        let boundaries = [boundary.to_owned()];

        let response = service
            .serve(
                ViewerAuthorization {
                    did: "did:plc:faye",
                    boundaries: &boundaries,
                    expires_at: NOW + 60,
                },
                query("bebop", None),
            )
            .unwrap();

        let expected = [
            (repo_uri_quote, &record_embed),
            (repo_uri_media, &record_with_media_embed),
            (
                "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop/did:plc:jetblack/zone.stratos.feed.post/quote-space",
                &record_embed,
            ),
            (
                "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop/did:plc:jetblack/zone.stratos.feed.post/quote-media-space",
                &record_with_media_embed,
            ),
        ];
        assert_eq!(response.feed.len(), 4);
        for (uri, expected_record) in expected {
            let item = response
                .feed
                .iter()
                .find(|entry| entry.post.uri == uri)
                .expect("post present in feed");
            assert_eq!(&item.post.record, expected_record);
        }
    }
}
