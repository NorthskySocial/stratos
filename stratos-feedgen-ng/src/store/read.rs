use super::*;

pub const MAX_GET_POSTS_URIS: usize = 25;

macro_rules! notifications_reply_cte_sql {
    () => {
        "
      SELECT reply.uri AS uri,
             reply.cid AS cid,
             reply.author_did AS author_did,
             'reply' AS reason,
             subject.uri AS reason_subject,
             reply.record_json AS record_json,
             reply.indexed_at AS indexed_at,
             COALESCE(
               (SELECT json_group_array(rb.boundary)
                FROM post_boundary rb
                WHERE rb.uri = reply.uri
                  AND rb.boundary IN (SELECT value FROM json_each(?2))),
               '[]'
             ) AS boundaries_json
      FROM post subject
      JOIN post reply ON reply.reply_parent_uri = subject.uri
      WHERE subject.author_did = ?1
        AND subject.retained_at > ?3
        AND reply.reply_parent_uri IS NOT NULL
        AND reply.author_did != ?1
        AND reply.retained_at > ?3
        AND EXISTS (
          SELECT 1
          FROM post_boundary rb
          JOIN post_boundary sb ON sb.boundary = rb.boundary
          WHERE rb.uri = reply.uri
            AND sb.uri = subject.uri
            AND rb.boundary IN (SELECT value FROM json_each(?2))
        )"
    };
}

macro_rules! notifications_outer_sql {
    () => {
        "
    )
    SELECT uri, cid, author_did, reason, reason_subject, record_json, indexed_at, boundaries_json
    FROM notifications
    WHERE (?4 IS NULL OR indexed_at < ?4 OR (indexed_at = ?4 AND uri > ?5))
    ORDER BY indexed_at DESC, uri ASC
    LIMIT ?6"
    };
}

const NOTIFICATIONS_WITH_LIKES_SQL: &str = concat!(
    "
    WITH notifications AS (",
    notifications_reply_cte_sql!(),
    "
      UNION ALL
      SELECT i.uri AS uri,
             NULL AS cid,
             i.actor_did AS author_did,
             'like' AS reason,
             subject.uri AS reason_subject,
             NULL AS record_json,
             i.indexed_at AS indexed_at,
             json_array(i.boundary) AS boundaries_json
      FROM post subject
      JOIN interaction i ON i.subject_uri = subject.uri
      WHERE subject.author_did = ?1
        AND subject.retained_at > ?3
        AND i.kind = 'like'
        AND i.actor_did != ?1
        AND i.retained_at > ?3
        AND i.boundary IN (SELECT value FROM json_each(?2))
        AND EXISTS (
          SELECT 1 FROM post_boundary sb
          WHERE sb.uri = subject.uri AND sb.boundary = i.boundary
        )",
    notifications_outer_sql!(),
);

const NOTIFICATIONS_REPLIES_ONLY_SQL: &str = concat!(
    "
    WITH notifications AS (",
    notifications_reply_cte_sql!(),
    notifications_outer_sql!(),
);

impl EncryptedStore {
    pub fn list_posts_by_boundary(
        &self,
        boundary: &str,
        cursor: Option<&crate::cursor::FeedCursor>,
        limit: u16,
        as_of: &str,
    ) -> Result<FeedPage, StoreError> {
        self.list_posts_by_boundary_filtered(
            boundary,
            FeedFilter::PostsWithReplies,
            cursor,
            limit,
            as_of,
        )
    }

    pub fn list_posts_by_boundary_filtered(
        &self,
        boundary: &str,
        filter: FeedFilter,
        cursor: Option<&crate::cursor::FeedCursor>,
        limit: u16,
        as_of: &str,
    ) -> Result<FeedPage, StoreError> {
        if !is_utc_timestamp(as_of) {
            return Err(StoreError::InvalidProjectionMutation);
        }
        let limit = i64::from(limit.clamp(1, crate::cursor::MAX_FEED_LIMIT));
        let posts = match cursor {
            Some(cursor) => self.list_posts_after_cursor(boundary, filter, cursor, limit, as_of)?,
            None => self.list_initial_posts(boundary, filter, limit, as_of)?,
        };
        let cursor = if posts.len() == limit as usize {
            posts.last().map(|post| crate::cursor::FeedCursor {
                sort_at: post.sort_at.clone(),
                uri: post.uri.clone(),
            })
        } else {
            None
        };
        Ok(FeedPage {
            posts,
            cursor,
            summaries: std::collections::BTreeMap::new(),
        })
    }

    /// Counts and the viewer's own record URIs for the posts of one served
    /// page. Only the feed's own boundary, exact subjects and unexpired rows
    /// count, and no other actor's DID or record URI leaves the query.
    pub fn interaction_summaries(
        &self,
        boundary: &str,
        viewer: &str,
        uris: &[String],
        as_of: &str,
    ) -> Result<std::collections::BTreeMap<String, InteractionSummary>, StoreError> {
        if !is_utc_timestamp(as_of) || uris.len() > usize::from(crate::cursor::MAX_FEED_LIMIT) {
            return Err(StoreError::InvalidProjectionMutation);
        }
        if uris.is_empty() {
            return Ok(std::collections::BTreeMap::new());
        }
        let subjects =
            serde_json::to_string(uris).map_err(|_| StoreError::InvalidProjectionMutation)?;
        let mut statement = self
            .connection
            .prepare(
                "SELECT subject_uri,
                   COUNT(DISTINCT CASE WHEN kind = 'like' THEN actor_did END),
                   COUNT(DISTINCT CASE WHEN kind = 'repost' THEN actor_did END),
                   MIN(CASE WHEN kind = 'like' AND actor_did = ?2 THEN uri END),
                   MIN(CASE WHEN kind = 'repost' AND actor_did = ?2 THEN uri END)
                 FROM interaction
                 WHERE boundary = ?1 AND retained_at > ?3
                   AND subject_uri IN (SELECT value FROM json_each(?4))
                 GROUP BY subject_uri",
            )
            .map_err(StoreError::Open)?;
        statement
            .query_map(params![boundary, viewer, as_of, subjects], |row| {
                Ok((
                    row.get::<_, String>(0)?,
                    InteractionSummary {
                        like_count: row.get(1)?,
                        repost_count: row.get(2)?,
                        reply_count: 0,
                        viewer_like: ViewerRecord::in_boundary(row.get(3)?, boundary),
                        viewer_repost: ViewerRecord::in_boundary(row.get(4)?, boundary),
                    },
                ))
            })
            .map_err(StoreError::Open)?
            .collect::<Result<_, _>>()
            .map_err(StoreError::Open)
    }

    pub fn reply_counts(
        &self,
        boundary: &str,
        uris: &[String],
        as_of: &str,
    ) -> Result<std::collections::BTreeMap<String, u32>, StoreError> {
        if !is_utc_timestamp(as_of) || uris.len() > usize::from(crate::cursor::MAX_FEED_LIMIT) {
            return Err(StoreError::InvalidProjectionMutation);
        }
        if uris.is_empty() {
            return Ok(std::collections::BTreeMap::new());
        }
        let parents =
            serde_json::to_string(uris).map_err(|_| StoreError::InvalidProjectionMutation)?;
        let mut statement = self
            .connection
            .prepare(
                "SELECT p.reply_parent_uri, COUNT(*)
                 FROM post p
                 JOIN post_boundary b ON b.uri = p.uri
                 WHERE b.boundary = ?1
                   AND p.retained_at > ?2
                   AND p.reply_parent_uri IS NOT NULL
                   AND p.reply_parent_uri IN (SELECT value FROM json_each(?3))
                 GROUP BY p.reply_parent_uri",
            )
            .map_err(StoreError::Open)?;
        statement
            .query_map(params![boundary, as_of, parents], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?))
            })
            .map_err(StoreError::Open)?
            .collect::<Result<_, _>>()
            .map_err(StoreError::Open)
    }

    pub fn get_posts_by_uris(
        &self,
        uris: &[String],
        allowed_boundaries: &[String],
        as_of: &str,
    ) -> Result<Vec<FeedPost>, StoreError> {
        if !is_utc_timestamp(as_of) || uris.len() > MAX_GET_POSTS_URIS {
            return Err(StoreError::InvalidProjectionMutation);
        }
        if uris.is_empty() || allowed_boundaries.is_empty() {
            return Ok(Vec::new());
        }
        let uris_json =
            serde_json::to_string(uris).map_err(|_| StoreError::InvalidProjectionMutation)?;
        let boundaries_json = serde_json::to_string(allowed_boundaries)
            .map_err(|_| StoreError::InvalidProjectionMutation)?;
        let mut statement = self
            .connection
            .prepare(
                "SELECT p.uri, p.author_did, p.cid, p.sort_at, p.indexed_at, p.record_json, p.blob_refs_json,
                  COALESCE((SELECT json_group_array(boundary) FROM post_boundary WHERE uri = p.uri), '[]')
                 FROM post p
                 WHERE p.uri IN (SELECT value FROM json_each(?1))
                   AND p.retained_at > ?2
                   AND EXISTS (
                     SELECT 1 FROM post_boundary b
                     WHERE b.uri = p.uri
                       AND b.boundary IN (SELECT value FROM json_each(?3))
                   )",
            )
            .map_err(StoreError::Open)?;
        let rows = statement
            .query_map(
                params![uris_json, as_of, boundaries_json],
                feed_post_from_row,
            )
            .map_err(StoreError::Open)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::Open)?;
        let mut by_uri: std::collections::HashMap<String, FeedPost> = rows
            .into_iter()
            .map(|post| (post.uri.clone(), post))
            .collect();
        let mut ordered = Vec::with_capacity(by_uri.len());
        for uri in uris {
            if let Some(post) = by_uri.remove(uri) {
                ordered.push(post);
            }
        }
        Ok(ordered)
    }

    /// Like `interaction_summaries`, across several boundaries. A row counts
    /// only in a boundary that still holds its subject, so a claim made in
    /// another boundary, or left behind when the subject leaves one, does not.
    pub fn interaction_summaries_for_boundaries(
        &self,
        boundaries: &[String],
        viewer: Option<&str>,
        uris: &[String],
        as_of: &str,
    ) -> Result<std::collections::BTreeMap<String, InteractionSummary>, StoreError> {
        if !is_utc_timestamp(as_of) || uris.len() > usize::from(crate::cursor::MAX_FEED_LIMIT) {
            return Err(StoreError::InvalidProjectionMutation);
        }
        if boundaries.is_empty() || uris.is_empty() {
            return Ok(std::collections::BTreeMap::new());
        }
        let boundaries_json =
            serde_json::to_string(boundaries).map_err(|_| StoreError::InvalidProjectionMutation)?;
        let subjects_json =
            serde_json::to_string(uris).map_err(|_| StoreError::InvalidProjectionMutation)?;
        let mut statement = self
            .connection
            .prepare(
                "SELECT s.subject_uri, s.like_count, s.repost_count,
                   s.viewer_like, (SELECT boundary FROM interaction WHERE uri = s.viewer_like),
                   s.viewer_repost, (SELECT boundary FROM interaction WHERE uri = s.viewer_repost)
                 FROM (
                   SELECT i.subject_uri,
                     COUNT(DISTINCT CASE WHEN i.kind = 'like' THEN i.actor_did END) AS like_count,
                     COUNT(DISTINCT CASE WHEN i.kind = 'repost' THEN i.actor_did END) AS repost_count,
                     MIN(CASE WHEN i.kind = 'like' AND i.actor_did = ?2 THEN i.uri END) AS viewer_like,
                     MIN(CASE WHEN i.kind = 'repost' AND i.actor_did = ?2 THEN i.uri END) AS viewer_repost
                   FROM interaction i
                   JOIN post_boundary subject_b
                     ON subject_b.uri = i.subject_uri AND subject_b.boundary = i.boundary
                   WHERE i.boundary IN (SELECT value FROM json_each(?1))
                     AND i.retained_at > ?3
                     AND i.subject_uri IN (SELECT value FROM json_each(?4))
                   GROUP BY i.subject_uri
                 ) s",
            )
            .map_err(StoreError::Open)?;
        statement
            .query_map(
                params![boundaries_json, viewer, as_of, subjects_json],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        InteractionSummary {
                            like_count: row.get(1)?,
                            repost_count: row.get(2)?,
                            reply_count: 0,
                            viewer_like: ViewerRecord::from_columns(row.get(3)?, row.get(4)?),
                            viewer_repost: ViewerRecord::from_columns(row.get(5)?, row.get(6)?),
                        },
                    ))
                },
            )
            .map_err(StoreError::Open)?
            .collect::<Result<_, _>>()
            .map_err(StoreError::Open)
    }

    pub fn reply_counts_for_boundaries(
        &self,
        boundaries: &[String],
        uris: &[String],
        as_of: &str,
    ) -> Result<std::collections::BTreeMap<String, u32>, StoreError> {
        if !is_utc_timestamp(as_of) || uris.len() > usize::from(crate::cursor::MAX_FEED_LIMIT) {
            return Err(StoreError::InvalidProjectionMutation);
        }
        if boundaries.is_empty() || uris.is_empty() {
            return Ok(std::collections::BTreeMap::new());
        }
        let boundaries_json =
            serde_json::to_string(boundaries).map_err(|_| StoreError::InvalidProjectionMutation)?;
        let parents_json =
            serde_json::to_string(uris).map_err(|_| StoreError::InvalidProjectionMutation)?;
        let mut statement = self
            .connection
            .prepare(
                "SELECT p.reply_parent_uri, COUNT(DISTINCT p.uri)
                 FROM post p
                 JOIN post_boundary b ON b.uri = p.uri
                 JOIN post_boundary parent_b
                   ON parent_b.uri = p.reply_parent_uri AND parent_b.boundary = b.boundary
                 WHERE b.boundary IN (SELECT value FROM json_each(?1))
                   AND p.retained_at > ?2
                   AND p.reply_parent_uri IS NOT NULL
                   AND p.reply_parent_uri IN (SELECT value FROM json_each(?3))
                 GROUP BY p.reply_parent_uri",
            )
            .map_err(StoreError::Open)?;
        statement
            .query_map(params![boundaries_json, as_of, parents_json], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, u32>(1)?))
            })
            .map_err(StoreError::Open)?
            .collect::<Result<_, _>>()
            .map_err(StoreError::Open)
    }

    pub fn load_thread(
        &self,
        focal_uri: &str,
        allowed_boundaries: &[String],
        viewer: Option<&str>,
        depth: u16,
        parent_height: u16,
        as_of: &str,
    ) -> Result<Option<ThreadData>, StoreError> {
        if !is_utc_timestamp(as_of) || depth > MAX_THREAD_DEPTH || parent_height > MAX_PARENT_HEIGHT
        {
            return Err(StoreError::InvalidProjectionMutation);
        }
        if allowed_boundaries.is_empty() {
            return Ok(None);
        }
        let boundaries_json = serde_json::to_string(allowed_boundaries)
            .map_err(|_| StoreError::InvalidProjectionMutation)?;
        let mut load_node_stmt = self
            .connection
            .prepare(
                "SELECT p.uri, p.author_did, p.cid, p.sort_at, p.indexed_at, p.record_json, p.blob_refs_json,
                  COALESCE((SELECT json_group_array(boundary) FROM post_boundary WHERE uri = p.uri), '[]'),
                  p.reply_parent_uri
                 FROM post p
                 WHERE p.uri = ?1
                   AND p.retained_at > ?2
                   AND EXISTS (
                     SELECT 1 FROM post_boundary b
                     WHERE b.uri = p.uri
                       AND b.boundary IN (SELECT value FROM json_each(?3))
                   )",
            )
            .map_err(StoreError::Open)?;
        let mut load_node = |uri: &str| -> Result<Option<ThreadPost>, StoreError> {
            load_node_stmt
                .query_row(params![uri, as_of, &boundaries_json], |row| {
                    Ok(ThreadPost {
                        post: feed_post_from_row(row)?,
                        reply_parent_uri: row.get(8)?,
                    })
                })
                .optional()
                .map_err(StoreError::Open)
        };

        let Some(focal) = load_node(focal_uri)? else {
            return Ok(None);
        };
        let mut visited = std::collections::HashSet::from([focal.post.uri.clone()]);
        let mut ancestors = Vec::new();
        let mut visible_ancestors_count = 0usize;
        let mut current_parent_uri = focal.reply_parent_uri;
        for _ in 0..parent_height {
            let Some(parent_uri) = current_parent_uri.take() else {
                break;
            };
            if !visited.insert(parent_uri.clone()) {
                break;
            }
            if let Some(parent) = load_node(&parent_uri)? {
                visible_ancestors_count += 1;
                current_parent_uri = parent.reply_parent_uri;
                ancestors.push(ThreadAncestor::Post(parent.post));
            } else {
                ancestors.push(ThreadAncestor::NotFound(parent_uri));
                break;
            }
        }

        let mut children_by_parent: std::collections::BTreeMap<String, Vec<FeedPost>> =
            std::collections::BTreeMap::new();
        let mut total_loaded = 1 + visible_ancestors_count;
        if depth > 0 && total_loaded < MAX_THREAD_TOTAL_POSTS {
            let mut children_stmt = self
                .connection
                .prepare(
                    "SELECT p.uri, p.author_did, p.cid, p.sort_at, p.indexed_at, p.record_json, p.blob_refs_json,
                      COALESCE((SELECT json_group_array(boundary) FROM post_boundary WHERE uri = p.uri), '[]')
                     FROM post p
                     WHERE p.reply_parent_uri = ?1
                       AND p.reply_parent_uri IS NOT NULL
                       AND p.retained_at > ?2
                       AND EXISTS (
                         SELECT 1 FROM post_boundary b
                         WHERE b.uri = p.uri
                           AND b.boundary IN (SELECT value FROM json_each(?3))
                       )
                     ORDER BY p.sort_at ASC, p.uri ASC
                     LIMIT ?4",
                )
                .map_err(StoreError::Open)?;
            let mut frontier = vec![focal.post.uri.clone()];
            for _ in 0..depth {
                if frontier.is_empty() || total_loaded >= MAX_THREAD_TOTAL_POSTS {
                    break;
                }
                let mut next_frontier = Vec::new();
                for parent_uri in frontier {
                    if total_loaded >= MAX_THREAD_TOTAL_POSTS {
                        break;
                    }
                    let remaining = MAX_THREAD_TOTAL_POSTS - total_loaded;
                    let limit = remaining.min(MAX_THREAD_REPLIES_PER_NODE) as i64;
                    let rows = children_stmt
                        .query_map(
                            params![&parent_uri, as_of, &boundaries_json, limit],
                            feed_post_from_row,
                        )
                        .map_err(StoreError::Open)?
                        .collect::<Result<Vec<_>, _>>()
                        .map_err(StoreError::Open)?;
                    let mut accepted = Vec::with_capacity(rows.len());
                    for child in rows {
                        if total_loaded >= MAX_THREAD_TOTAL_POSTS {
                            break;
                        }
                        if visited.insert(child.uri.clone()) {
                            total_loaded += 1;
                            next_frontier.push(child.uri.clone());
                            accepted.push(child);
                        }
                    }
                    if !accepted.is_empty() {
                        children_by_parent.insert(parent_uri, accepted);
                    }
                }
                frontier = next_frontier;
            }
        }

        let mut all_uris = Vec::with_capacity(total_loaded);
        all_uris.push(focal.post.uri.clone());
        for ancestor in &ancestors {
            if let ThreadAncestor::Post(post) = ancestor {
                all_uris.push(post.uri.clone());
            }
        }
        for children in children_by_parent.values() {
            for child in children {
                all_uris.push(child.uri.clone());
            }
        }

        let chunk_size = usize::from(crate::cursor::MAX_FEED_LIMIT);
        let mut summaries = std::collections::BTreeMap::<String, InteractionSummary>::new();
        for chunk in all_uris.chunks(chunk_size) {
            for (uri, summary) in
                self.interaction_summaries_for_boundaries(allowed_boundaries, viewer, chunk, as_of)?
            {
                summaries.insert(uri, summary);
            }
            for (uri, count) in
                self.reply_counts_for_boundaries(allowed_boundaries, chunk, as_of)?
            {
                summaries.entry(uri).or_default().reply_count = count;
            }
        }

        Ok(Some(ThreadData {
            focal: focal.post,
            ancestors,
            children_by_parent,
            summaries,
        }))
    }

    pub fn list_notifications(
        &self,
        viewer: &str,
        allowed_boundaries: &[String],
        kinds: NotificationKinds,
        cursor: Option<&crate::cursor::FeedCursor>,
        limit: u16,
        as_of: &str,
    ) -> Result<NotificationPage, StoreError> {
        if !is_utc_timestamp(as_of) {
            return Err(StoreError::InvalidProjectionMutation);
        }
        let limit = i64::from(limit.clamp(1, crate::cursor::MAX_FEED_LIMIT));
        if allowed_boundaries.is_empty() {
            return Ok(NotificationPage {
                notifications: Vec::new(),
                cursor: None,
            });
        }
        let boundaries_json = serde_json::to_string(allowed_boundaries)
            .map_err(|_| StoreError::InvalidProjectionMutation)?;
        let sql = match kinds {
            NotificationKinds::RepliesAndLikes => NOTIFICATIONS_WITH_LIKES_SQL,
            NotificationKinds::RepliesOnly => NOTIFICATIONS_REPLIES_ONLY_SQL,
        };
        let mut statement = self.connection.prepare(sql).map_err(StoreError::Open)?;
        let cursor_sort_at = cursor.map(|cursor| cursor.sort_at.as_str());
        let cursor_uri = cursor.map(|cursor| cursor.uri.as_str());
        let notifications = statement
            .query_map(
                params![
                    viewer,
                    boundaries_json,
                    as_of,
                    cursor_sort_at,
                    cursor_uri,
                    limit,
                ],
                |row| {
                    let kind = match row.get::<_, String>(3)?.as_str() {
                        "reply" => NotificationKind::Reply,
                        "like" => NotificationKind::Like,
                        _ => return Err(rusqlite::Error::InvalidQuery),
                    };
                    Ok(StoredNotification {
                        uri: row.get(0)?,
                        cid: row.get(1)?,
                        author_did: row.get(2)?,
                        kind,
                        reason_subject: row.get(4)?,
                        record_json: row.get(5)?,
                        indexed_at: row.get(6)?,
                        boundaries: serde_json::from_str(&row.get::<_, String>(7)?)
                            .map_err(|_| rusqlite::Error::InvalidQuery)?,
                    })
                },
            )
            .map_err(StoreError::Open)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::Open)?;
        let next_cursor = if notifications.len() == limit as usize {
            notifications
                .last()
                .map(|notification| crate::cursor::FeedCursor {
                    sort_at: notification.indexed_at.clone(),
                    uri: notification.uri.clone(),
                })
        } else {
            None
        };
        Ok(NotificationPage {
            notifications,
            cursor: next_cursor,
        })
    }

    pub fn blob_post(&self, uri: &str, as_of: &str) -> Result<Option<BlobPost>, StoreError> {
        if !is_utc_timestamp(as_of) {
            return Err(StoreError::InvalidProjectionMutation);
        }
        self.connection
            .query_row(
                "SELECT p.uri, p.author_did, p.blob_refs_json,
                 COALESCE((SELECT json_group_array(boundary) FROM post_boundary WHERE uri = p.uri), '[]')
                 FROM post p WHERE p.uri = ?1 AND p.retained_at > ?2",
                params![uri, as_of],
                |row| Ok(BlobPost {
                    uri: row.get(0)?,
                    author_did: row.get(1)?,
                    blob_refs_json: row.get(2)?,
                    boundaries: serde_json::from_str(&row.get::<_, String>(3)?)
                        .map_err(|_| rusqlite::Error::InvalidQuery)?,
                }),
            )
            .optional()
            .map_err(StoreError::Open)
    }

    fn list_initial_posts(
        &self,
        boundary: &str,
        filter: FeedFilter,
        limit: i64,
        as_of: &str,
    ) -> Result<Vec<FeedPost>, StoreError> {
        let include_replies = filter == FeedFilter::PostsWithReplies;
        let mut statement = self
            .connection
            .prepare(
                "SELECT p.uri, p.author_did, p.cid, p.sort_at, p.indexed_at, p.record_json, p.blob_refs_json,
                  COALESCE((SELECT json_group_array(boundary) FROM post_boundary WHERE uri = p.uri), '[]')
                 FROM post_boundary b JOIN post p ON p.uri = b.uri
                 WHERE b.boundary = ?1 AND p.retained_at > ?2 AND (?3 OR p.is_reply = 0)
                 ORDER BY b.sort_at DESC, b.uri ASC LIMIT ?4",
            )
            .map_err(StoreError::Open)?;
        statement
            .query_map(
                params![boundary, as_of, include_replies, limit],
                feed_post_from_row,
            )
            .map_err(StoreError::Open)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::Open)
    }

    fn list_posts_after_cursor(
        &self,
        boundary: &str,
        filter: FeedFilter,
        cursor: &crate::cursor::FeedCursor,
        limit: i64,
        as_of: &str,
    ) -> Result<Vec<FeedPost>, StoreError> {
        let include_replies = filter == FeedFilter::PostsWithReplies;
        let mut statement = self
            .connection
            .prepare(
                "SELECT p.uri, p.author_did, p.cid, p.sort_at, p.indexed_at, p.record_json, p.blob_refs_json,
                  COALESCE((SELECT json_group_array(boundary) FROM post_boundary WHERE uri = p.uri), '[]')
                 FROM post_boundary b JOIN post p ON p.uri = b.uri
                 WHERE b.boundary = ?1 AND p.retained_at > ?2 AND (?3 OR p.is_reply = 0)
                   AND (b.sort_at < ?4 OR (b.sort_at = ?4 AND b.uri > ?5))
                 ORDER BY b.sort_at DESC, b.uri ASC LIMIT ?6",
            )
            .map_err(StoreError::Open)?;
        statement
            .query_map(
                params![
                    boundary,
                    as_of,
                    include_replies,
                    cursor.sort_at,
                    cursor.uri,
                    limit
                ],
                feed_post_from_row,
            )
            .map_err(StoreError::Open)?
            .collect::<Result<Vec<_>, _>>()
            .map_err(StoreError::Open)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn open_store() -> EncryptedStore {
        EncryptedStore::open_memory(StorageKey::from_bytes([7; 32])).unwrap()
    }

    #[test]
    fn a_summary_request_for_more_than_a_page_of_posts_is_refused() {
        let store = open_store();
        let uris = (0..=crate::cursor::MAX_FEED_LIMIT)
            .map(|index| format!("at://did:plc:spikespiegel/zone.stratos.feed.post/{index}"))
            .collect::<Vec<_>>();

        assert!(matches!(
            store.interaction_summaries("bebop", "did:plc:faye", &uris, "1998-04-03T00:00:00.000Z"),
            Err(StoreError::InvalidProjectionMutation)
        ));
        assert!(
            store
                .interaction_summaries(
                    "bebop",
                    "did:plc:faye",
                    &uris[..usize::from(crate::cursor::MAX_FEED_LIMIT)],
                    "1998-04-03T00:00:00.000Z",
                )
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn a_summary_request_needs_a_utc_time() {
        let store = open_store();

        assert!(matches!(
            store.interaction_summaries("bebop", "did:plc:faye", &[], "yesterday"),
            Err(StoreError::InvalidProjectionMutation)
        ));
    }

    #[test]
    fn a_summary_covers_only_the_requested_posts() {
        let mut store = open_store();
        let liked = "at://did:plc:spikespiegel/zone.stratos.feed.post/swordfish";
        let unrequested = "at://did:plc:spikespiegel/zone.stratos.feed.post/bebop";
        let interactions = [liked, unrequested]
            .into_iter()
            .enumerate()
            .map(|(index, subject)| ProjectionInteraction {
                uri: format!("at://did:plc:fayevalentine/app.bsky.feed.like/{index}"),
                actor_did: "did:plc:fayevalentine".to_owned(),
                kind: InteractionKind::Like,
                subject_uri: subject.to_owned(),
                boundary: "bebop".to_owned(),
                indexed_at: "1998-04-03T00:00:00.000Z".to_owned(),
                retained_at: "1998-04-05T00:00:00.000Z".to_owned(),
            })
            .collect();
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: Vec::new(),
                deletes: Vec::new(),
                updated_at: "1998-04-03T00:00:00.000Z".to_owned(),
                interactions: InteractionChanges {
                    upserts: interactions,
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        let summaries = store
            .interaction_summaries(
                "bebop",
                "did:plc:jetblack",
                &[liked.to_owned()],
                "1998-04-04T00:00:00.000Z",
            )
            .unwrap();

        assert_eq!(summaries.keys().collect::<Vec<_>>(), [liked]);
        assert_eq!(summaries[liked].like_count, 1);
    }

    const NEWEST: &str = "1998-04-03T00:00:03.000Z";
    const MIDDLE: &str = "1998-04-03T00:00:02.000Z";
    const OLDEST: &str = "1998-04-03T00:00:01.000Z";
    const READ_AT: &str = "1998-04-03T12:00:00.000Z";

    fn space_post_uri(rkey: &str) -> String {
        format!(
            "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop/did:plc:spikespiegel/zone.stratos.feed.post/{rkey}"
        )
    }

    fn insert_post(store: &EncryptedStore, uri: &str, sort_at: &str) {
        store
            .connection
            .execute(
                "INSERT INTO post (uri, author_did, cid, sort_at, indexed_at, retained_at, projection_bytes, record_json, blob_refs_json, row_version)
                 VALUES (?1, 'did:plc:spikespiegel', 'bafyreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
                         ?2, ?2, '1998-05-03T00:00:00.000Z', 100, x'7b7d', x'5b5d', 1)",
                rusqlite::params![uri, sort_at],
            )
            .unwrap();
        store
            .connection
            .execute(
                "INSERT INTO post_boundary (uri, boundary, sort_at) VALUES (?1, 'bebop', ?2)",
                rusqlite::params![uri, sort_at],
            )
            .unwrap();
    }

    fn listed_after(store: &EncryptedStore, cursor: &crate::cursor::FeedCursor) -> Vec<String> {
        store
            .list_posts_by_boundary("bebop", Some(cursor), 50, READ_AT)
            .unwrap()
            .posts
            .into_iter()
            .map(|post| post.uri)
            .collect()
    }

    #[test]
    fn a_cursor_carrying_a_legacy_uri_is_compared_as_an_opaque_string() {
        const LEGACY_CURSOR_URI: &str = "at://did:web:stratos.example.test/space/zone.stratos.space.feed/bebop/did:plc:spikespiegel/zone.stratos.feed.post/eva01";
        let store = open_store();
        for (rkey, sort_at) in [("a", NEWEST), ("b", MIDDLE), ("c", OLDEST)] {
            insert_post(&store, &space_post_uri(rkey), sort_at);
        }
        let stale = crate::cursor::FeedCursor {
            sort_at: MIDDLE.to_owned(),
            uri: LEGACY_CURSOR_URI.to_owned(),
        };

        // The tie at the cursor timestamp is broken by byte order, which puts
        // the current spelling after the previous one.
        assert_eq!(
            listed_after(&store, &stale),
            [space_post_uri("b"), space_post_uri("c")]
        );
    }

    #[test]
    fn a_cursor_in_the_current_spelling_resumes_strictly_after_its_post() {
        let store = open_store();
        for (rkey, sort_at) in [("a", NEWEST), ("b", MIDDLE), ("c", OLDEST)] {
            insert_post(&store, &space_post_uri(rkey), sort_at);
        }
        let cursor = crate::cursor::FeedCursor {
            sort_at: MIDDLE.to_owned(),
            uri: space_post_uri("b"),
        };

        assert_eq!(listed_after(&store, &cursor), [space_post_uri("c")]);
    }

    #[test]
    fn posts_with_one_timestamp_are_ordered_by_the_bytes_of_their_uris() {
        const CUSTODY_URI: &str = "at://did:plc:spikespiegel/zone.stratos.feed.post/see-you";
        let store = open_store();
        for uri in [
            space_post_uri("b"),
            CUSTODY_URI.to_owned(),
            space_post_uri("a"),
        ] {
            insert_post(&store, &uri, MIDDLE);
        }

        let uris: Vec<String> = store
            .list_posts_by_boundary("bebop", None, 50, READ_AT)
            .unwrap()
            .posts
            .into_iter()
            .map(|post| post.uri)
            .collect();

        assert_eq!(
            uris,
            [
                CUSTODY_URI.to_owned(),
                space_post_uri("a"),
                space_post_uri("b")
            ]
        );
    }

    fn post_record_with_reply(text: &str, parent_uri: &str, root_uri: &str) -> Vec<u8> {
        serde_json::to_vec(&serde_json::json!({
            "$type": "zone.stratos.feed.post",
            "text": text,
            "createdAt": MIDDLE,
            "reply": {
                "parent": { "uri": parent_uri, "cid": "bafyparent" },
                "root": { "uri": root_uri, "cid": "bafyroot" }
            }
        }))
        .unwrap()
    }

    fn space_target(
        store: &mut EncryptedStore,
        boundary: &str,
        space: &str,
        actor_did: &str,
    ) -> crate::store::VerifiedSpaceTarget {
        store
            .replace_pds_space_members(
                boundary,
                vec![crate::store::PdsSpaceMember {
                    did: actor_did.to_owned(),
                }],
                OLDEST,
            )
            .unwrap();
        let generation = store
            .pds_member_generation(boundary, actor_did)
            .unwrap()
            .unwrap();
        crate::store::VerifiedSpaceTarget {
            boundary: boundary.to_owned(),
            space_uri: space.to_owned(),
            actor_did: actor_did.to_owned(),
            host: "https://pds.example.test".to_owned(),
            generation,
        }
    }

    fn space_record(
        rkey: &str,
        value: serde_json::Value,
        state: &mut crate::space_set_hash::SetHashState,
    ) -> crate::store::VerifiedSpaceRecord {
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
    }

    #[test]
    fn both_custody_paths_persist_and_update_reply_uris_and_ignore_invalid_ones() {
        let mut store = open_store();
        let parent_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/swordfish";
        let stratos_reply_uri = "at://did:plc:fayevalentine/zone.stratos.feed.post/reply-one";
        let legacy_reply_uri = "at://did:plc:fayevalentine/zone.stratos.feed.post/reply-legacy-uri";
        let legacy_parent = "at://did:web:stratos.example.test/space/zone.stratos.space.feed/bebop/did:plc:spikespiegel/zone.stratos.feed.post/legacy";

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: stratos_reply_uri.to_owned(),
                        author_did: "did:plc:fayevalentine".to_owned(),
                        cid: "bafyfaye1".to_owned(),
                        sort_at: MIDDLE.to_owned(),
                        indexed_at: MIDDLE.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply("Bang", parent_uri, parent_uri),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec!["did:web:stratos.example.test/bebop".to_owned()],
                    },
                    ProjectionPost {
                        uri: legacy_reply_uri.to_owned(),
                        author_did: "did:plc:fayevalentine".to_owned(),
                        cid: "bafyfaye2".to_owned(),
                        sort_at: NEWEST.to_owned(),
                        indexed_at: NEWEST.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply("Old", legacy_parent, legacy_parent),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec!["did:web:stratos.example.test/bebop".to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let lookup = |store: &EncryptedStore, uri: &str| -> (Option<String>, Option<String>) {
            store
                .connection
                .query_row(
                    "SELECT reply_parent_uri, reply_root_uri FROM post WHERE uri = ?1",
                    [uri],
                    |row| Ok((row.get(0)?, row.get(1)?)),
                )
                .unwrap()
        };

        assert_eq!(
            lookup(&store, stratos_reply_uri),
            (Some(parent_uri.to_owned()), Some(parent_uri.to_owned()))
        );
        assert_eq!(lookup(&store, legacy_reply_uri), (None, None));

        let new_parent = "at://did:plc:spikespiegel/zone.stratos.feed.post/redtail";
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 2,
                upserts: vec![ProjectionPost {
                    uri: stratos_reply_uri.to_owned(),
                    author_did: "did:plc:fayevalentine".to_owned(),
                    cid: "bafyfaye1b".to_owned(),
                    sort_at: NEWEST.to_owned(),
                    indexed_at: NEWEST.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply("Updated", new_parent, parent_uri),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec!["did:web:stratos.example.test/bebop".to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        assert_eq!(
            lookup(&store, stratos_reply_uri),
            (Some(new_parent.to_owned()), Some(parent_uri.to_owned()))
        );

        let boundary = "did:web:stratos.example.test/bebop";
        let space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";
        let target = space_target(&mut store, boundary, space, "did:plc:jetblack");
        let mut state = crate::space_set_hash::SetHashState::empty();
        let record = space_record(
            "space-reply",
            serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": "Bell peppers and beef",
                "createdAt": MIDDLE,
                "reply": {
                    "parent": { "uri": parent_uri, "cid": "bafyparent" },
                    "root": { "uri": parent_uri, "cid": "bafyroot" }
                }
            }),
            &mut state,
        );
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
                &[record],
                "2098-05-03T00:00:00.000Z",
                NEWEST,
            )
            .unwrap();
        let space_reply_uri =
            format!("{space}/did:plc:jetblack/zone.stratos.feed.post/space-reply");
        assert_eq!(
            lookup(&store, &space_reply_uri),
            (Some(parent_uri.to_owned()), Some(parent_uri.to_owned()))
        );
    }

    #[test]
    fn mixed_custody_replies_count_only_within_the_same_boundary_and_retention() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let reddragon = "did:web:stratos.example.test/reddragon";
        let bebop_space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";
        let reddragon_space =
            "at:space/did:web:stratos.example.test/zone.stratos.space.feed/reddragon";

        let stratos_parent = "at://did:plc:spikespiegel/zone.stratos.feed.post/swordfish";
        let space_parent =
            format!("{bebop_space}/did:plc:jetblack/zone.stratos.feed.post/hammerhead");
        let stratos_reply_to_space =
            "at://did:plc:spikespiegel/zone.stratos.feed.post/reply-to-jet";
        let expired_reply = "at://did:plc:spikespiegel/zone.stratos.feed.post/expired-reply";

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: stratos_parent.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike1".to_owned(),
                        sort_at: OLDEST.to_owned(),
                        indexed_at: OLDEST.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: br#"{"text":"Top"}"#.to_vec(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                    ProjectionPost {
                        uri: stratos_reply_to_space.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike2".to_owned(),
                        sort_at: MIDDLE.to_owned(),
                        indexed_at: MIDDLE.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply(
                            "Nice ship",
                            &space_parent,
                            &space_parent,
                        ),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                    ProjectionPost {
                        uri: expired_reply.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike3".to_owned(),
                        sort_at: MIDDLE.to_owned(),
                        indexed_at: MIDDLE.to_owned(),
                        retained_at: "1998-04-03T11:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply(
                            "Expired",
                            stratos_parent,
                            stratos_parent,
                        ),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let jet_target = space_target(&mut store, bebop, bebop_space, "did:plc:jetblack");
        let mut jet_state = crate::space_set_hash::SetHashState::empty();
        let jet_records = vec![
            space_record(
                "hammerhead",
                serde_json::json!({
                    "$type": "zone.stratos.feed.post",
                    "text": "Hammerhead",
                    "createdAt": OLDEST
                }),
                &mut jet_state,
            ),
            space_record(
                "pds-reply",
                serde_json::json!({
                    "$type": "zone.stratos.feed.post",
                    "text": "PDS reply to Stratos",
                    "createdAt": MIDDLE,
                    "reply": {
                        "parent": { "uri": stratos_parent, "cid": "bafyspike1" },
                        "root": { "uri": stratos_parent, "cid": "bafyspike1" }
                    }
                }),
                &mut jet_state,
            ),
        ];
        let jet_commit = crate::space_mac::MacVerifiedCommit::for_tests(
            "did:plc:jetblack",
            bebop_space,
            "3jzfcijpj2z2a",
            jet_state.digest(),
        );
        store
            .replace_verified_space_repo(
                &jet_target,
                &jet_commit,
                &jet_records,
                "2098-05-03T00:00:00.000Z",
                NEWEST,
            )
            .unwrap();

        // A PDS-custody reply in reddragon claiming parent = stratos_parent (which is in bebop)
        // must never inflate reply_count in bebop.
        let vicious_target =
            space_target(&mut store, reddragon, reddragon_space, "did:plc:vicious");
        let mut vicious_state = crate::space_set_hash::SetHashState::empty();
        let vicious_record = space_record(
            "cross-boundary",
            serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": "Cross boundary claim",
                "createdAt": NEWEST,
                "reply": {
                    "parent": { "uri": stratos_parent, "cid": "bafyspike1" },
                    "root": { "uri": stratos_parent, "cid": "bafyspike1" }
                }
            }),
            &mut vicious_state,
        );
        let vicious_commit = crate::space_mac::MacVerifiedCommit::for_tests(
            "did:plc:vicious",
            reddragon_space,
            "3jzfcijpj2z2b",
            vicious_state.digest(),
        );
        store
            .replace_verified_space_repo(
                &vicious_target,
                &vicious_commit,
                &[vicious_record],
                "2098-05-03T00:00:00.000Z",
                NEWEST,
            )
            .unwrap();

        let counts = store
            .reply_counts(
                bebop,
                &[stratos_parent.to_owned(), space_parent.clone()],
                READ_AT,
            )
            .unwrap();
        assert_eq!(counts.get(stratos_parent), Some(&1));
        assert_eq!(counts.get(&space_parent), Some(&1));

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 2,
                upserts: Vec::new(),
                deletes: vec![stratos_reply_to_space.to_owned()],
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        let counts_after_delete = store
            .reply_counts(
                bebop,
                &[stratos_parent.to_owned(), space_parent.clone()],
                READ_AT,
            )
            .unwrap();
        assert_eq!(counts_after_delete.get(stratos_parent), Some(&1));
        assert_eq!(counts_after_delete.get(&space_parent), None);
    }

    #[test]
    fn posts_no_replies_filter_omits_replies_and_paginates_cleanly() {
        const UNUSABLE_PARENT: &str = "at://did:plc:spikespiegel/zone.stratos.feed.post/";
        let mut store = open_store();
        let root_a = "at://did:plc:spikespiegel/zone.stratos.feed.post/top-a";
        let reply_a = "at://did:plc:spikespiegel/zone.stratos.feed.post/reply-a";
        let root_b = "at://did:plc:spikespiegel/zone.stratos.feed.post/top-b";
        let reply_b = "at://did:plc:spikespiegel/zone.stratos.feed.post/reply-b";
        let root_c = "at://did:plc:spikespiegel/zone.stratos.feed.post/top-c";
        let newest_orphan = "at://did:plc:spikespiegel/zone.stratos.feed.post/orphan-new";
        let older_orphan = "at://did:plc:spikespiegel/zone.stratos.feed.post/orphan-old";

        let make_post = |uri: &str, sort_at: &str, parent: Option<&str>| ProjectionPost {
            uri: uri.to_owned(),
            author_did: "did:plc:spikespiegel".to_owned(),
            cid: "bafytop".to_owned(),
            sort_at: sort_at.to_owned(),
            indexed_at: sort_at.to_owned(),
            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
            record_json: match parent {
                Some(p) => post_record_with_reply("reply", p, p),
                None => br#"{"text":"top"}"#.to_vec(),
            },
            blob_refs_json: b"[]".to_vec(),
            boundaries: vec!["bebop".to_owned()],
        };

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![
                    make_post(
                        newest_orphan,
                        "1998-04-03T00:00:06.000Z",
                        Some(UNUSABLE_PARENT),
                    ),
                    make_post(root_c, "1998-04-03T00:00:05.000Z", None),
                    make_post(reply_b, "1998-04-03T00:00:04.000Z", Some(root_b)),
                    make_post(root_b, "1998-04-03T00:00:03.000Z", None),
                    make_post(reply_a, "1998-04-03T00:00:02.000Z", Some(root_a)),
                    make_post(
                        older_orphan,
                        "1998-04-03T00:00:01.500Z",
                        Some(UNUSABLE_PARENT),
                    ),
                    make_post(root_a, "1998-04-03T00:00:01.000Z", None),
                ],
                deletes: Vec::new(),
                updated_at: "1998-04-03T00:00:05.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let all = store
            .list_posts_by_boundary_filtered(
                "bebop",
                FeedFilter::PostsWithReplies,
                None,
                10,
                READ_AT,
            )
            .unwrap();
        assert_eq!(
            all.posts.iter().map(|p| p.uri.as_str()).collect::<Vec<_>>(),
            vec![
                newest_orphan,
                root_c,
                reply_b,
                root_b,
                reply_a,
                older_orphan,
                root_a
            ]
        );

        let page1 = store
            .list_posts_by_boundary_filtered("bebop", FeedFilter::PostsNoReplies, None, 2, READ_AT)
            .unwrap();
        assert_eq!(
            page1
                .posts
                .iter()
                .map(|p| p.uri.as_str())
                .collect::<Vec<_>>(),
            vec![root_c, root_b]
        );
        let cursor = page1.cursor.expect("page 1 should have cursor");

        let page2 = store
            .list_posts_by_boundary_filtered(
                "bebop",
                FeedFilter::PostsNoReplies,
                Some(&cursor),
                2,
                READ_AT,
            )
            .unwrap();
        assert_eq!(
            page2
                .posts
                .iter()
                .map(|p| p.uri.as_str())
                .collect::<Vec<_>>(),
            vec![root_a]
        );
        assert!(page2.cursor.is_none());
    }

    #[test]
    fn reply_counts_validates_timestamp_limit_and_empty_uris() {
        let store = open_store();
        assert!(
            store
                .reply_counts("bebop", &[], READ_AT)
                .unwrap()
                .is_empty()
        );
        assert!(matches!(
            store.reply_counts("bebop", &[], "not-a-timestamp"),
            Err(StoreError::InvalidProjectionMutation)
        ));
        let uris = (0..=crate::cursor::MAX_FEED_LIMIT)
            .map(|index| format!("at://did:plc:spikespiegel/zone.stratos.feed.post/{index}"))
            .collect::<Vec<_>>();
        assert!(matches!(
            store.reply_counts("bebop", &uris, READ_AT),
            Err(StoreError::InvalidProjectionMutation)
        ));
    }

    #[test]
    fn taking_down_a_reply_decrements_reply_count_immediately() {
        let mut store = open_store();
        let parent_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/root1";
        let reply_uri = "at://did:plc:fayevalentine/zone.stratos.feed.post/reply1";

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: parent_uri.to_owned(),
                    author_did: "did:plc:spikespiegel".to_owned(),
                    cid: "bafyparent1".to_owned(),
                    sort_at: OLDEST.to_owned(),
                    indexed_at: OLDEST.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: serde_json::to_vec(&serde_json::json!({
                        "$type": "zone.stratos.feed.post",
                        "text": "See you space cowboy",
                        "createdAt": OLDEST
                    }))
                    .unwrap(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec!["bebop".to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: OLDEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: reply_uri.to_owned(),
                    author_did: "did:plc:fayevalentine".to_owned(),
                    cid: "bafyreply1".to_owned(),
                    sort_at: MIDDLE.to_owned(),
                    indexed_at: MIDDLE.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply("Bang", parent_uri, parent_uri),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec!["bebop".to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: MIDDLE.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let before = store
            .reply_counts("bebop", &[parent_uri.to_owned()], READ_AT)
            .unwrap();
        assert_eq!(before.get(parent_uri), Some(&1));

        store
            .apply_label_page(
                "did:web:stratos.example.test",
                &crate::moderation_label::LabelPage {
                    cursor: 1,
                    labels: vec![crate::moderation_label::ModerationLabel {
                        seq: 1,
                        subject: crate::moderation_label::LabelSubject::Record {
                            uri: reply_uri.to_owned(),
                            author_did: "did:plc:fayevalentine".to_owned(),
                        },
                        neg: false,
                    }],
                    skipped_subjects: 0,
                },
                NEWEST,
            )
            .unwrap();

        let after = store
            .reply_counts("bebop", &[parent_uri.to_owned()], READ_AT)
            .unwrap();
        assert_eq!(after.get(parent_uri), None);
    }

    #[test]
    fn reply_counts_excludes_expired_replies_after_retention_cutoff() {
        let mut store = open_store();
        let parent_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/root2";
        let reply_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/reply2";

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: parent_uri.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyparent2".to_owned(),
                        sort_at: OLDEST.to_owned(),
                        indexed_at: OLDEST.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: serde_json::to_vec(&serde_json::json!({
                            "$type": "zone.stratos.feed.post",
                            "text": "Bebop root",
                            "createdAt": OLDEST
                        }))
                        .unwrap(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec!["bebop".to_owned()],
                    },
                    ProjectionPost {
                        uri: reply_uri.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyreply2".to_owned(),
                        sort_at: MIDDLE.to_owned(),
                        indexed_at: MIDDLE.to_owned(),
                        retained_at: "1998-04-03T12:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply("Ephemeral", parent_uri, parent_uri),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec!["bebop".to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: MIDDLE.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let before_expiry = store
            .reply_counts(
                "bebop",
                &[parent_uri.to_owned()],
                "1998-04-03T11:59:59.000Z",
            )
            .unwrap();
        assert_eq!(before_expiry.get(parent_uri), Some(&1));

        let at_expiry = store
            .reply_counts(
                "bebop",
                &[parent_uri.to_owned()],
                "1998-04-03T12:00:00.000Z",
            )
            .unwrap();
        assert_eq!(at_expiry.get(parent_uri), None);
    }

    #[test]
    fn get_posts_by_uris_returns_mixed_custody_in_requested_order_and_omits_hidden() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let red_tail = "did:web:stratos.example.test/red-tail";
        let bebop_space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";

        let stratos_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/swordfish";
        let hidden_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/hidden-red-tail";
        let expired_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/expired";

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: stratos_uri.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike1".to_owned(),
                        sort_at: OLDEST.to_owned(),
                        indexed_at: OLDEST.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: br#"{"text":"Swordfish"}"#.to_vec(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned(), red_tail.to_owned()],
                    },
                    ProjectionPost {
                        uri: hidden_uri.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike2".to_owned(),
                        sort_at: MIDDLE.to_owned(),
                        indexed_at: MIDDLE.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: br#"{"text":"Hidden"}"#.to_vec(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![red_tail.to_owned()],
                    },
                    ProjectionPost {
                        uri: expired_uri.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike3".to_owned(),
                        sort_at: MIDDLE.to_owned(),
                        indexed_at: MIDDLE.to_owned(),
                        retained_at: "1998-04-03T11:00:00.000Z".to_owned(),
                        record_json: br#"{"text":"Expired"}"#.to_vec(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let target = space_target(&mut store, bebop, bebop_space, "did:plc:jetblack");
        let mut state = crate::space_set_hash::SetHashState::empty();
        let space_rec = space_record(
            "hammerhead",
            serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": "Hammerhead",
                "createdAt": NEWEST
            }),
            &mut state,
        );
        let commit = crate::space_mac::MacVerifiedCommit::for_tests(
            "did:plc:jetblack",
            bebop_space,
            "3jzfcijpj2z2a",
            state.digest(),
        );
        store
            .replace_verified_space_repo(
                &target,
                &commit,
                &[space_rec],
                "2098-05-03T00:00:00.000Z",
                NEWEST,
            )
            .unwrap();
        let space_uri = format!("{bebop_space}/did:plc:jetblack/zone.stratos.feed.post/hammerhead");
        let missing_uri = "at://did:plc:fayevalentine/zone.stratos.feed.post/missing".to_owned();

        let posts = store
            .get_posts_by_uris(
                &[
                    space_uri.clone(),
                    hidden_uri.to_owned(),
                    expired_uri.to_owned(),
                    missing_uri,
                    stratos_uri.to_owned(),
                ],
                &[bebop.to_owned()],
                READ_AT,
            )
            .unwrap();
        assert_eq!(
            posts.iter().map(|p| p.uri.as_str()).collect::<Vec<_>>(),
            vec![space_uri.as_str(), stratos_uri]
        );
        assert!(
            store
                .get_posts_by_uris(&[stratos_uri.to_owned()], &[], READ_AT)
                .unwrap()
                .is_empty()
        );
        let too_many = (0..=MAX_GET_POSTS_URIS)
            .map(|index| format!("at://did:plc:spikespiegel/zone.stratos.feed.post/{index}"))
            .collect::<Vec<_>>();
        assert!(matches!(
            store.get_posts_by_uris(&too_many, &[bebop.to_owned()], READ_AT),
            Err(StoreError::InvalidProjectionMutation)
        ));
    }

    #[test]
    fn multi_boundary_summaries_and_reply_counts_dedup_across_boundaries() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let red_tail = "did:web:stratos.example.test/red-tail";
        let parent_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/parent";
        let reply_both = "at://did:plc:fayevalentine/zone.stratos.feed.post/reply-both";
        insert_post_in(&mut store, parent_uri, &[bebop, red_tail]);

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: reply_both.to_owned(),
                    author_did: "did:plc:fayevalentine".to_owned(),
                    cid: "bafyfayereply".to_owned(),
                    sort_at: MIDDLE.to_owned(),
                    indexed_at: MIDDLE.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply("Both", parent_uri, parent_uri),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned(), red_tail.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![
                        ProjectionInteraction {
                            uri: "at://did:plc:fayevalentine/app.bsky.feed.like/one".to_owned(),
                            actor_did: "did:plc:fayevalentine".to_owned(),
                            kind: InteractionKind::Like,
                            subject_uri: parent_uri.to_owned(),
                            boundary: bebop.to_owned(),
                            indexed_at: MIDDLE.to_owned(),
                            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        },
                        ProjectionInteraction {
                            uri: "at://did:plc:fayevalentine/app.bsky.feed.repost/one".to_owned(),
                            actor_did: "did:plc:fayevalentine".to_owned(),
                            kind: InteractionKind::Repost,
                            subject_uri: parent_uri.to_owned(),
                            boundary: red_tail.to_owned(),
                            indexed_at: MIDDLE.to_owned(),
                            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        },
                    ],
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        let boundaries = vec![bebop.to_owned(), red_tail.to_owned()];
        let uris = vec![parent_uri.to_owned()];
        let counts = store
            .reply_counts_for_boundaries(&boundaries, &uris, READ_AT)
            .unwrap();
        assert_eq!(counts.get(parent_uri), Some(&1));

        let anon_summaries = store
            .interaction_summaries_for_boundaries(&boundaries, None, &uris, READ_AT)
            .unwrap();
        assert_eq!(anon_summaries[parent_uri].like_count, 1);
        assert_eq!(anon_summaries[parent_uri].repost_count, 1);
        assert_eq!(anon_summaries[parent_uri].viewer_like, None);
        assert_eq!(anon_summaries[parent_uri].viewer_repost, None);

        let faye_summaries = store
            .interaction_summaries_for_boundaries(
                &boundaries,
                Some("did:plc:fayevalentine"),
                &uris,
                READ_AT,
            )
            .unwrap();
        assert_eq!(
            faye_summaries[parent_uri].viewer_like,
            Some(ViewerRecord {
                uri: "at://did:plc:fayevalentine/app.bsky.feed.like/one".to_owned(),
                boundary: bebop.to_owned(),
            })
        );
        assert_eq!(
            faye_summaries[parent_uri].viewer_repost,
            Some(ViewerRecord {
                uri: "at://did:plc:fayevalentine/app.bsky.feed.repost/one".to_owned(),
                boundary: red_tail.to_owned(),
            })
        );
    }

    fn insert_post_in(store: &mut EncryptedStore, uri: &str, boundaries: &[&str]) {
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: uri.to_owned(),
                    author_did: "did:plc:spikespiegel".to_owned(),
                    cid: "bafyspike".to_owned(),
                    sort_at: OLDEST.to_owned(),
                    indexed_at: OLDEST.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: br#"{"text":"top"}"#.to_vec(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: boundaries
                        .iter()
                        .map(|&boundary| boundary.to_owned())
                        .collect(),
                }],
                deletes: Vec::new(),
                updated_at: OLDEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
    }

    #[test]
    fn multi_boundary_counts_ignore_rows_in_a_boundary_that_does_not_hold_the_subject() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let red_tail = "did:web:stratos.example.test/red-tail";
        let parent_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/bebop-only";
        insert_post_in(&mut store, parent_uri, &[bebop]);

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: "at://did:plc:fayevalentine/zone.stratos.feed.post/claim".to_owned(),
                    author_did: "did:plc:fayevalentine".to_owned(),
                    cid: "bafyfayeclaim".to_owned(),
                    sort_at: MIDDLE.to_owned(),
                    indexed_at: MIDDLE.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply("Claim", parent_uri, parent_uri),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![red_tail.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges {
                    upserts: [InteractionKind::Like, InteractionKind::Repost]
                        .into_iter()
                        .map(|kind| ProjectionInteraction {
                            uri: format!("at://did:plc:fayevalentine/{}/claim", kind.collection()),
                            actor_did: "did:plc:fayevalentine".to_owned(),
                            kind,
                            subject_uri: parent_uri.to_owned(),
                            boundary: red_tail.to_owned(),
                            indexed_at: MIDDLE.to_owned(),
                            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        })
                        .collect(),
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        let boundaries = vec![bebop.to_owned(), red_tail.to_owned()];
        let uris = vec![parent_uri.to_owned()];
        assert!(
            store
                .reply_counts_for_boundaries(&boundaries, &uris, READ_AT)
                .unwrap()
                .is_empty()
        );
        assert!(
            store
                .interaction_summaries_for_boundaries(
                    &boundaries,
                    Some("did:plc:fayevalentine"),
                    &uris,
                    READ_AT,
                )
                .unwrap()
                .is_empty()
        );
    }

    #[test]
    fn load_thread_traverses_mixed_custody_ancestors_and_replies_in_chronological_order() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let bebop_space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";

        let root_uri = "at://did:plc:spikespiegel/zone.stratos.feed.post/root";
        let space_reply_uri =
            format!("{bebop_space}/did:plc:jetblack/zone.stratos.feed.post/reply-one");
        let child_a_uri = "at://did:plc:fayevalentine/zone.stratos.feed.post/reply-a";
        let child_b_uri = "at://did:plc:fayevalentine/zone.stratos.feed.post/reply-b";

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: root_uri.to_owned(),
                    author_did: "did:plc:spikespiegel".to_owned(),
                    cid: "bafyroot".to_owned(),
                    sort_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:00:01.000Z".to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: br#"{"text":"Root"}"#.to_vec(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let target = space_target(&mut store, bebop, bebop_space, "did:plc:jetblack");
        let mut state = crate::space_set_hash::SetHashState::empty();
        let space_rec = space_record(
            "reply-one",
            serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": "Space reply",
                "createdAt": "1998-04-03T00:00:02.000Z",
                "reply": {
                    "parent": { "uri": root_uri, "cid": "bafyroot" },
                    "root": { "uri": root_uri, "cid": "bafyroot" }
                }
            }),
            &mut state,
        );
        let commit = crate::space_mac::MacVerifiedCommit::for_tests(
            "did:plc:jetblack",
            bebop_space,
            "3jzfcijpj2z2a",
            state.digest(),
        );
        store
            .replace_verified_space_repo(
                &target,
                &commit,
                &[space_rec],
                "2098-05-03T00:00:00.000Z",
                "1998-04-03T00:00:02.000Z",
            )
            .unwrap();

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: child_b_uri.to_owned(),
                        author_did: "did:plc:fayevalentine".to_owned(),
                        cid: "bafyfayeb".to_owned(),
                        sort_at: "1998-04-03T00:00:03.000Z".to_owned(),
                        indexed_at: "1998-04-03T00:00:03.000Z".to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply("Child B", &space_reply_uri, root_uri),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                    ProjectionPost {
                        uri: child_a_uri.to_owned(),
                        author_did: "did:plc:fayevalentine".to_owned(),
                        cid: "bafyfayea".to_owned(),
                        sort_at: "1998-04-03T00:00:03.000Z".to_owned(),
                        indexed_at: "1998-04-03T00:00:03.000Z".to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply("Child A", &space_reply_uri, root_uri),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![ProjectionInteraction {
                        uri: "at://did:plc:fayevalentine/app.bsky.feed.like/space".to_owned(),
                        actor_did: "did:plc:fayevalentine".to_owned(),
                        kind: InteractionKind::Like,
                        subject_uri: space_reply_uri.clone(),
                        boundary: bebop.to_owned(),
                        indexed_at: MIDDLE.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    }],
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        let thread = store
            .load_thread(
                &space_reply_uri,
                &[bebop.to_owned()],
                Some("did:plc:fayevalentine"),
                DEFAULT_THREAD_DEPTH,
                DEFAULT_PARENT_HEIGHT,
                READ_AT,
            )
            .unwrap()
            .expect("focal thread post should exist");

        assert_eq!(thread.focal.uri, space_reply_uri);
        assert_eq!(thread.ancestors.len(), 1);
        assert!(matches!(&thread.ancestors[0], ThreadAncestor::Post(p) if p.uri == root_uri));
        let children = &thread.children_by_parent[&space_reply_uri];
        assert_eq!(
            children.iter().map(|c| c.uri.as_str()).collect::<Vec<_>>(),
            vec![child_a_uri, child_b_uri]
        );
        assert_eq!(thread.summaries[&space_reply_uri].reply_count, 2);
        assert_eq!(thread.summaries[&space_reply_uri].like_count, 1);

        let no_replies = store
            .load_thread(&space_reply_uri, &[bebop.to_owned()], None, 0, 0, READ_AT)
            .unwrap()
            .unwrap();
        assert!(no_replies.ancestors.is_empty());
        assert!(no_replies.children_by_parent.is_empty());
        assert_eq!(no_replies.summaries[&space_reply_uri].viewer_like, None);

        assert!(matches!(
            store.load_thread(
                &space_reply_uri,
                &[bebop.to_owned()],
                None,
                MAX_THREAD_DEPTH + 1,
                0,
                READ_AT,
            ),
            Err(StoreError::InvalidProjectionMutation)
        ));
        assert!(matches!(
            store.load_thread(
                &space_reply_uri,
                &[bebop.to_owned()],
                None,
                0,
                MAX_PARENT_HEIGHT + 1,
                READ_AT,
            ),
            Err(StoreError::InvalidProjectionMutation)
        ));
    }

    #[test]
    fn load_thread_guards_against_cycles_unauthorized_nodes_and_caps_fanout() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let red_tail = "did:web:stratos.example.test/red-tail";
        let bebop_space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";

        // Forged 2-cycle in PDS space: A -> B -> A, plus self-reply C -> C.
        let target = space_target(&mut store, bebop, bebop_space, "did:plc:jetblack");
        let uri_a = format!("{bebop_space}/did:plc:jetblack/zone.stratos.feed.post/cycle-a");
        let uri_b = format!("{bebop_space}/did:plc:jetblack/zone.stratos.feed.post/cycle-b");
        let uri_c = format!("{bebop_space}/did:plc:jetblack/zone.stratos.feed.post/self-c");
        let mut state = crate::space_set_hash::SetHashState::empty();
        let records = vec![
            space_record(
                "cycle-a",
                serde_json::json!({
                    "$type": "zone.stratos.feed.post",
                    "text": "Cycle A",
                    "createdAt": "1998-04-03T00:00:01.000Z",
                    "reply": {
                        "parent": { "uri": uri_b, "cid": "bafyb" },
                        "root": { "uri": uri_a, "cid": "bafya" }
                    }
                }),
                &mut state,
            ),
            space_record(
                "cycle-b",
                serde_json::json!({
                    "$type": "zone.stratos.feed.post",
                    "text": "Cycle B",
                    "createdAt": "1998-04-03T00:00:02.000Z",
                    "reply": {
                        "parent": { "uri": uri_a, "cid": "bafya" },
                        "root": { "uri": uri_a, "cid": "bafya" }
                    }
                }),
                &mut state,
            ),
            space_record(
                "self-c",
                serde_json::json!({
                    "$type": "zone.stratos.feed.post",
                    "text": "Self",
                    "createdAt": "1998-04-03T00:00:03.000Z",
                    "reply": {
                        "parent": { "uri": uri_c, "cid": "bafyc" },
                        "root": { "uri": uri_c, "cid": "bafyc" }
                    }
                }),
                &mut state,
            ),
        ];
        let commit = crate::space_mac::MacVerifiedCommit::for_tests(
            "did:plc:jetblack",
            bebop_space,
            "3jzfcijpj2z2a",
            state.digest(),
        );
        store
            .replace_verified_space_repo(
                &target,
                &commit,
                &records,
                "2098-05-03T00:00:00.000Z",
                NEWEST,
            )
            .unwrap();

        let cycle_thread = store
            .load_thread(&uri_a, &[bebop.to_owned()], None, 6, 80, READ_AT)
            .unwrap()
            .unwrap();
        assert_eq!(cycle_thread.ancestors.len(), 1);
        assert!(matches!(&cycle_thread.ancestors[0], ThreadAncestor::Post(p) if p.uri == uri_b));
        assert!(!cycle_thread.children_by_parent.contains_key(&uri_a));

        let self_thread = store
            .load_thread(&uri_c, &[bebop.to_owned()], None, 6, 80, READ_AT)
            .unwrap()
            .unwrap();
        assert!(self_thread.ancestors.is_empty());
        assert!(self_thread.children_by_parent.is_empty());

        // Fan-out cap (> 50 replies per node) and > 100 chunked summaries + total cap 250.
        let root = "at://did:plc:spikespiegel/zone.stratos.feed.post/fanout-root";
        let hidden_child = "at://did:plc:spikespiegel/zone.stratos.feed.post/hidden-child";
        let mut upserts = vec![
            ProjectionPost {
                uri: root.to_owned(),
                author_did: "did:plc:spikespiegel".to_owned(),
                cid: "bafyroot".to_owned(),
                sort_at: "1998-04-03T00:00:00.000Z".to_owned(),
                indexed_at: "1998-04-03T00:00:00.000Z".to_owned(),
                retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                record_json: br#"{"text":"Root"}"#.to_vec(),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec![bebop.to_owned()],
            },
            ProjectionPost {
                uri: hidden_child.to_owned(),
                author_did: "did:plc:spikespiegel".to_owned(),
                cid: "bafyhidden".to_owned(),
                sort_at: "1998-04-03T00:00:00.500Z".to_owned(),
                indexed_at: "1998-04-03T00:00:00.500Z".to_owned(),
                retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                record_json: post_record_with_reply("Hidden", root, root),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec![red_tail.to_owned()],
            },
        ];
        for i in 0..55 {
            let reply_uri = format!("at://did:plc:spikespiegel/zone.stratos.feed.post/r1-{i:03}");
            upserts.push(ProjectionPost {
                uri: reply_uri,
                author_did: "did:plc:spikespiegel".to_owned(),
                cid: format!("bafyr1{i}"),
                sort_at: format!("1998-04-03T00:01:{i:02}.000Z"),
                indexed_at: "1998-04-03T00:01:00.000Z".to_owned(),
                retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                record_json: post_record_with_reply("L1", root, root),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec![bebop.to_owned()],
            });
        }
        let parent_0 = "at://did:plc:spikespiegel/zone.stratos.feed.post/r1-000";
        for i in 0..50 {
            let reply_uri = format!("at://did:plc:spikespiegel/zone.stratos.feed.post/r2a-{i:03}");
            upserts.push(ProjectionPost {
                uri: reply_uri,
                author_did: "did:plc:spikespiegel".to_owned(),
                cid: format!("bafyr2a{i}"),
                sort_at: format!("1998-04-03T00:02:{i:02}.000Z"),
                indexed_at: "1998-04-03T00:02:00.000Z".to_owned(),
                retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                record_json: post_record_with_reply("L2a", parent_0, root),
                blob_refs_json: b"[]".to_vec(),
                boundaries: vec![bebop.to_owned()],
            });
        }
        for p_idx in 1..=4 {
            let parent_n =
                format!("at://did:plc:spikespiegel/zone.stratos.feed.post/r1-{p_idx:03}");
            for i in 0..50 {
                let reply_uri =
                    format!("at://did:plc:spikespiegel/zone.stratos.feed.post/r2-{p_idx}-{i:03}");
                upserts.push(ProjectionPost {
                    uri: reply_uri,
                    author_did: "did:plc:spikespiegel".to_owned(),
                    cid: format!("bafyr2{p_idx}{i}"),
                    sort_at: format!("1998-04-03T00:03:{i:02}.000Z"),
                    indexed_at: "1998-04-03T00:03:00.000Z".to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply("L2n", &parent_n, root),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                });
            }
        }
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts,
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let fanout = store
            .load_thread(root, &[bebop.to_owned()], None, 3, 0, READ_AT)
            .unwrap()
            .unwrap();
        assert_eq!(
            fanout.children_by_parent[root].len(),
            MAX_THREAD_REPLIES_PER_NODE
        );
        assert!(
            !fanout.children_by_parent[root]
                .iter()
                .any(|c| c.uri == hidden_child)
        );
        let descendant_count: usize = fanout.children_by_parent.values().map(Vec::len).sum();
        assert_eq!(1 + descendant_count, MAX_THREAD_TOTAL_POSTS);
        assert_eq!(fanout.summaries[root].reply_count, 55);
        assert_eq!(fanout.summaries[parent_0].reply_count, 50);
    }

    #[test]
    fn load_thread_respects_depth_1_and_parent_height_1_truncation() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let g = "at://did:plc:spikespiegel/zone.stratos.feed.post/gp";
        let p = "at://did:plc:spikespiegel/zone.stratos.feed.post/p";
        let f = "at://did:plc:spikespiegel/zone.stratos.feed.post/f";
        let c1 = "at://did:plc:spikespiegel/zone.stratos.feed.post/c1";
        let c2 = "at://did:plc:spikespiegel/zone.stratos.feed.post/c2";

        let make = |uri: &str, sort_at: &str, parent: Option<&str>| ProjectionPost {
            uri: uri.to_owned(),
            author_did: "did:plc:spikespiegel".to_owned(),
            cid: "bafy".to_owned(),
            sort_at: sort_at.to_owned(),
            indexed_at: sort_at.to_owned(),
            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
            record_json: match parent {
                Some(par) => post_record_with_reply("node", par, g),
                None => br#"{"text":"root"}"#.to_vec(),
            },
            blob_refs_json: b"[]".to_vec(),
            boundaries: vec![bebop.to_owned()],
        };

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![
                    make(g, "1998-04-03T00:00:01.000Z", None),
                    make(p, "1998-04-03T00:00:02.000Z", Some(g)),
                    make(f, "1998-04-03T00:00:03.000Z", Some(p)),
                    make(c1, "1998-04-03T00:00:04.000Z", Some(f)),
                    make(c2, "1998-04-03T00:00:05.000Z", Some(c1)),
                ],
                deletes: Vec::new(),
                updated_at: "1998-04-03T00:00:05.000Z".to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let thread = store
            .load_thread(f, &[bebop.to_owned()], None, 1, 1, READ_AT)
            .unwrap()
            .unwrap();
        assert_eq!(thread.ancestors.len(), 1);
        assert!(matches!(&thread.ancestors[0], ThreadAncestor::Post(post) if post.uri == p));
        assert_eq!(thread.children_by_parent[f].len(), 1);
        assert_eq!(thread.children_by_parent[f][0].uri, c1);
        assert!(!thread.children_by_parent.contains_key(c1));
    }

    #[test]
    fn load_thread_hides_expired_and_taken_down_nodes() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let expired_parent = "at://did:plc:spikespiegel/zone.stratos.feed.post/exp-parent";
        let focal = "at://did:plc:spikespiegel/zone.stratos.feed.post/focal-live";
        let expired_child = "at://did:plc:spikespiegel/zone.stratos.feed.post/exp-child";
        let taken_down_child = "at://did:plc:fayevalentine/zone.stratos.feed.post/td-child";

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: expired_parent.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyep".to_owned(),
                        sort_at: OLDEST.to_owned(),
                        indexed_at: OLDEST.to_owned(),
                        retained_at: "1998-04-03T11:00:00.000Z".to_owned(),
                        record_json: br#"{"text":"expired parent"}"#.to_vec(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                    ProjectionPost {
                        uri: focal.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyfl".to_owned(),
                        sort_at: MIDDLE.to_owned(),
                        indexed_at: MIDDLE.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply("live", expired_parent, expired_parent),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                    ProjectionPost {
                        uri: expired_child.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyec".to_owned(),
                        sort_at: NEWEST.to_owned(),
                        indexed_at: NEWEST.to_owned(),
                        retained_at: "1998-04-03T11:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply("expired child", focal, expired_parent),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: taken_down_child.to_owned(),
                    author_did: "did:plc:fayevalentine".to_owned(),
                    cid: "bafytd".to_owned(),
                    sort_at: NEWEST.to_owned(),
                    indexed_at: NEWEST.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply("td child", focal, expired_parent),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        store
            .apply_label_page(
                "did:web:stratos.example.test",
                &crate::moderation_label::LabelPage {
                    cursor: 1,
                    labels: vec![crate::moderation_label::ModerationLabel {
                        seq: 1,
                        subject: crate::moderation_label::LabelSubject::Record {
                            uri: taken_down_child.to_owned(),
                            author_did: "did:plc:fayevalentine".to_owned(),
                        },
                        neg: false,
                    }],
                    skipped_subjects: 0,
                },
                NEWEST,
            )
            .unwrap();

        assert!(
            store
                .load_thread(expired_parent, &[bebop.to_owned()], None, 2, 2, READ_AT)
                .unwrap()
                .is_none()
        );
        assert!(
            store
                .load_thread(taken_down_child, &[bebop.to_owned()], None, 2, 2, READ_AT)
                .unwrap()
                .is_none()
        );
        let thread = store
            .load_thread(focal, &[bebop.to_owned()], None, 2, 2, READ_AT)
            .unwrap()
            .unwrap();
        assert_eq!(
            thread.ancestors,
            vec![ThreadAncestor::NotFound(expired_parent.to_owned())]
        );
        assert!(thread.children_by_parent.is_empty());
    }

    #[test]
    fn load_thread_populates_repost_and_viewer_state() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let focal = "at://did:plc:spikespiegel/zone.stratos.feed.post/focal-int";
        let like_uri = "at://did:plc:fayevalentine/app.bsky.feed.like/tl1";
        let repost_uri = "at://did:plc:fayevalentine/app.bsky.feed.repost/tr1";

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: focal.to_owned(),
                    author_did: "did:plc:spikespiegel".to_owned(),
                    cid: "bafyfi".to_owned(),
                    sort_at: OLDEST.to_owned(),
                    indexed_at: OLDEST.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: br#"{"text":"with interactions"}"#.to_vec(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: OLDEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: Vec::new(),
                deletes: Vec::new(),
                updated_at: MIDDLE.to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![
                        ProjectionInteraction {
                            uri: like_uri.to_owned(),
                            actor_did: "did:plc:fayevalentine".to_owned(),
                            kind: InteractionKind::Like,
                            subject_uri: focal.to_owned(),
                            boundary: bebop.to_owned(),
                            indexed_at: MIDDLE.to_owned(),
                            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        },
                        ProjectionInteraction {
                            uri: repost_uri.to_owned(),
                            actor_did: "did:plc:fayevalentine".to_owned(),
                            kind: InteractionKind::Repost,
                            subject_uri: focal.to_owned(),
                            boundary: bebop.to_owned(),
                            indexed_at: MIDDLE.to_owned(),
                            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        },
                    ],
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        let thread = store
            .load_thread(
                focal,
                &[bebop.to_owned()],
                Some("did:plc:fayevalentine"),
                1,
                1,
                READ_AT,
            )
            .unwrap()
            .unwrap();
        assert_eq!(thread.summaries[focal].like_count, 1);
        assert_eq!(thread.summaries[focal].repost_count, 1);
        assert_eq!(
            thread.summaries[focal]
                .viewer_like
                .as_ref()
                .map(|record| record.uri.as_str()),
            Some(like_uri)
        );
        assert_eq!(
            thread.summaries[focal]
                .viewer_repost
                .as_ref()
                .map(|record| record.uri.as_str()),
            Some(repost_uri)
        );
    }

    #[test]
    fn list_notifications_merges_mixed_custody_replies_and_likes_with_dedup_privacy_and_policy() {
        let mut store = open_store();
        let authority = "did:web:stratos.example.test";
        let bebop = "did:web:stratos.example.test/bebop";
        let reddragon = "did:web:stratos.example.test/reddragon";
        let bebop_space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";

        let spike_root = "at://did:plc:spikespiegel/zone.stratos.feed.post/swordfish";
        let jet_parent =
            format!("{bebop_space}/did:plc:jetblack/zone.stratos.feed.post/hammerhead");
        let spike_second = "at://did:plc:spikespiegel/zone.stratos.feed.post/redtail";

        // Spike's posts (viewer = did:plc:spikespiegel), plus Spike's self-reply & self-like (must be excluded).
        let self_reply = "at://did:plc:spikespiegel/zone.stratos.feed.post/self-reply";
        let self_like = "at://did:plc:spikespiegel/app.bsky.feed.like/self-like";
        store
            .apply_actor_page(ActorPage {
                authority_did: authority.to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: spike_root.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike1".to_owned(),
                        sort_at: OLDEST.to_owned(),
                        indexed_at: OLDEST.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: br#"{"text":"Swordfish"}"#.to_vec(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned(), reddragon.to_owned()],
                    },
                    ProjectionPost {
                        uri: spike_second.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike2".to_owned(),
                        sort_at: OLDEST.to_owned(),
                        indexed_at: OLDEST.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: br#"{"text":"Red Tail"}"#.to_vec(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                    ProjectionPost {
                        uri: self_reply.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyself".to_owned(),
                        sort_at: MIDDLE.to_owned(),
                        indexed_at: "1998-04-03T00:10:00.000Z".to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply("Self", spike_root, spike_root),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![ProjectionInteraction {
                        uri: self_like.to_owned(),
                        actor_did: "did:plc:spikespiegel".to_owned(),
                        kind: InteractionKind::Like,
                        subject_uri: spike_root.to_owned(),
                        boundary: bebop.to_owned(),
                        indexed_at: "1998-04-03T00:11:00.000Z".to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    }],
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        // Faye (stratos custody):
        // - reply sharing 2 boundaries (bebop + reddragon): must emit ONCE!
        // - like on spike_root (with tie-breaking timestamp equal to space reply)
        // - repost on spike_root (must be excluded)
        // - expired like (retained_at <= READ_AT, must be excluded)
        let faye_reply = "at://did:plc:fayevalentine/zone.stratos.feed.post/reply-1";
        let faye_like = "at://did:plc:fayevalentine/app.bsky.feed.like/like-1";
        let faye_repost = "at://did:plc:fayevalentine/app.bsky.feed.repost/repost-1";
        let faye_expired_like = "at://did:plc:fayevalentine/app.bsky.feed.like/like-expired";
        let tie_ts = "1998-04-03T00:05:00.000Z";
        store
            .apply_actor_page(ActorPage {
                authority_did: authority.to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: faye_reply.to_owned(),
                    author_did: "did:plc:fayevalentine".to_owned(),
                    cid: "bafyfaye1".to_owned(),
                    sort_at: "1998-04-03T00:08:00.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:08:00.000Z".to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply(
                        "See you space cowboy",
                        spike_root,
                        spike_root,
                    ),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned(), reddragon.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![
                        ProjectionInteraction {
                            uri: faye_like.to_owned(),
                            actor_did: "did:plc:fayevalentine".to_owned(),
                            kind: InteractionKind::Like,
                            subject_uri: spike_root.to_owned(),
                            boundary: bebop.to_owned(),
                            indexed_at: tie_ts.to_owned(),
                            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        },
                        ProjectionInteraction {
                            uri: faye_repost.to_owned(),
                            actor_did: "did:plc:fayevalentine".to_owned(),
                            kind: InteractionKind::Repost,
                            subject_uri: spike_root.to_owned(),
                            boundary: bebop.to_owned(),
                            indexed_at: "1998-04-03T00:09:00.000Z".to_owned(),
                            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        },
                        ProjectionInteraction {
                            uri: faye_expired_like.to_owned(),
                            actor_did: "did:plc:fayevalentine".to_owned(),
                            kind: InteractionKind::Like,
                            subject_uri: spike_root.to_owned(),
                            boundary: bebop.to_owned(),
                            indexed_at: "1998-04-03T00:12:00.000Z".to_owned(),
                            retained_at: "1998-04-03T00:00:00.000Z".to_owned(),
                        },
                    ],
                    deletes: Vec::new(),
                },
            })
            .unwrap();

        // Jet (PDS space custody): post + reply to spike_second at tie_ts + space like on spike_root.
        let target = space_target(&mut store, bebop, bebop_space, "did:plc:jetblack");
        let mut state = crate::space_set_hash::SetHashState::empty();
        let jet_post_rec = space_record(
            "hammerhead",
            serde_json::json!({ "$type": "zone.stratos.feed.post", "text": "Hammerhead", "createdAt": OLDEST }),
            &mut state,
        );
        let jet_reply_rec = space_record(
            "space-reply",
            serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": "Bell peppers and beef",
                "createdAt": tie_ts,
                "reply": {
                    "parent": { "uri": spike_second, "cid": "bafyspike2" },
                    "root": { "uri": spike_second, "cid": "bafyspike2" }
                }
            }),
            &mut state,
        );
        let like_value = serde_json::json!({
            "$type": "app.bsky.feed.like",
            "subject": { "uri": spike_root, "cid": "bafyspike1" },
            "createdAt": "1998-04-03T00:04:00.000Z"
        });
        let like_path =
            crate::space_set_hash::RecordPath::parse("app.bsky.feed.like", "jet-like").unwrap();
        let like_bytes = crate::space_record::encode_record(&like_value).unwrap();
        let like_cid = crate::space_record::record_cid(&like_bytes);
        state.add(&crate::space_set_hash::set_hash_element(
            &like_path, &like_cid,
        ));
        let jet_like_rec = crate::store::VerifiedSpaceRecord {
            path: like_path,
            cid: like_cid,
            value: Some(like_value),
        };
        let space_records = vec![jet_like_rec, jet_post_rec, jet_reply_rec];
        let commit = crate::space_mac::MacVerifiedCommit::for_tests(
            "did:plc:jetblack",
            bebop_space,
            "3jzfcijpj2z2b",
            state.digest(),
        );
        store
            .replace_verified_space_repo(
                &target,
                &commit,
                &space_records,
                "2098-05-03T00:00:00.000Z",
                tie_ts,
            )
            .unwrap();
        let jet_reply_uri =
            format!("{bebop_space}/did:plc:jetblack/zone.stratos.feed.post/space-reply");
        let jet_like_uri = format!("{bebop_space}/did:plc:jetblack/app.bsky.feed.like/jet-like");
        let _ = jet_parent;

        // Vicious (in reddragon ONLY, not bebop): replies & likes Spike's post.
        let vicious_reply = "at://did:plc:vicious/zone.stratos.feed.post/reddragon-reply";
        store
            .apply_actor_page(ActorPage {
                authority_did: authority.to_owned(),
                actor_did: "did:plc:vicious".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: vicious_reply.to_owned(),
                    author_did: "did:plc:vicious".to_owned(),
                    cid: "bafyvicious1".to_owned(),
                    sort_at: "1998-04-03T00:07:00.000Z".to_owned(),
                    indexed_at: "1998-04-03T00:07:00.000Z".to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply("Syndicate", spike_root, spike_root),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![reddragon.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        // Querying with BOTH bebop & reddragon: faye_reply emitted ONCE (dedup across 2 boundaries), plus vicious_reply, faye_like, jet_like, jet_reply.
        // Note tie_ts ordering: "at://..." < "at:space/.../app.bsky..." < "at:space/.../zone.stratos..." (`uri ASC`).
        let all = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned(), reddragon.to_owned()],
                NotificationKinds::RepliesAndLikes,
                None,
                10,
                READ_AT,
            )
            .unwrap();
        let all_uris: Vec<&str> = all.notifications.iter().map(|n| n.uri.as_str()).collect();
        assert_eq!(
            all_uris,
            vec![
                faye_reply,
                vicious_reply,
                faye_like,
                jet_like_uri.as_str(),
                jet_reply_uri.as_str(),
            ]
        );
        assert_eq!(
            all.notifications[0].boundaries,
            vec![bebop.to_owned(), reddragon.to_owned()]
        );
        assert_eq!(all.notifications[0].kind, NotificationKind::Reply);
        assert!(all.notifications[0].cid.is_some());
        assert!(all.notifications[0].record_json.is_some());
        assert_eq!(all.notifications[2].kind, NotificationKind::Like);
        assert_eq!(all.notifications[2].cid, None);
        assert_eq!(all.notifications[2].record_json, None);

        // Viewer in bebop ONLY cannot see Vicious's reddragon-only reply.
        let page1 = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned()],
                NotificationKinds::RepliesAndLikes,
                None,
                3,
                READ_AT,
            )
            .unwrap();
        assert_eq!(
            page1
                .notifications
                .iter()
                .map(|n| n.uri.as_str())
                .collect::<Vec<_>>(),
            vec![faye_reply, faye_like, jet_like_uri.as_str()]
        );
        let cursor = page1.cursor.expect("page 1 cursor");
        let page2 = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned()],
                NotificationKinds::RepliesAndLikes,
                Some(&cursor),
                3,
                READ_AT,
            )
            .unwrap();
        assert_eq!(
            page2
                .notifications
                .iter()
                .map(|n| n.uri.as_str())
                .collect::<Vec<_>>(),
            vec![jet_reply_uri.as_str()]
        );
        assert!(page2.cursor.is_none());

        // RepliesOnly omits all likes (both stratos and space).
        let replies_only = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned()],
                NotificationKinds::RepliesOnly,
                None,
                10,
                READ_AT,
            )
            .unwrap();
        assert_eq!(
            replies_only
                .notifications
                .iter()
                .map(|n| n.uri.as_str())
                .collect::<Vec<_>>(),
            vec![faye_reply, jet_reply_uri.as_str()]
        );

        // Takedown removes Faye's post immediately.
        store
            .apply_label_page(
                authority,
                &crate::moderation_label::LabelPage {
                    cursor: 1,
                    labels: vec![crate::moderation_label::ModerationLabel {
                        seq: 1,
                        subject: crate::moderation_label::LabelSubject::Record {
                            uri: faye_reply.to_owned(),
                            author_did: "did:plc:fayevalentine".to_owned(),
                        },
                        neg: false,
                    }],
                    skipped_subjects: 0,
                },
                NEWEST,
            )
            .unwrap();
        let after_takedown = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned()],
                NotificationKinds::RepliesAndLikes,
                None,
                10,
                READ_AT,
            )
            .unwrap();
        assert!(
            !after_takedown
                .notifications
                .iter()
                .any(|n| n.uri == faye_reply)
        );
    }

    #[test]
    fn list_notifications_query_plans_use_indexes_without_full_table_scans() {
        let store = open_store();
        let boundaries_json = r#"["did:web:stratos.example.test/bebop"]"#;
        let sql_with_likes = format!("EXPLAIN QUERY PLAN {NOTIFICATIONS_WITH_LIKES_SQL}");
        let mut stmt = store.connection.prepare(&sql_with_likes).unwrap();
        let details_likes: Vec<String> = stmt
            .query_map(
                params![
                    "did:plc:spikespiegel",
                    boundaries_json,
                    READ_AT,
                    None::<&str>,
                    None::<&str>,
                    50i64
                ],
                |row| row.get::<_, String>(3),
            )
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let joined_likes = details_likes.join("\n");
        assert!(
            !joined_likes.contains("SCAN post")
                && !joined_likes.contains("SCAN subject")
                && !joined_likes.contains("SCAN reply")
                && !joined_likes.contains("SCAN interaction")
                && !joined_likes.contains("SCAN i "),
            "unexpected full table scan in WITH_LIKES plan:\n{joined_likes}"
        );
        assert!(
            joined_likes.contains("post_author_uri_idx"),
            "missing post_author_uri_idx in plan:\n{joined_likes}"
        );
        assert!(
            joined_likes.contains("post_reply_parent_idx"),
            "missing post_reply_parent_idx in plan:\n{joined_likes}"
        );
        assert!(
            joined_likes.contains("interaction_count_idx")
                || joined_likes.contains("interaction_subject_idx"),
            "missing interaction index in plan:\n{joined_likes}"
        );

        let sql_replies_only = format!("EXPLAIN QUERY PLAN {NOTIFICATIONS_REPLIES_ONLY_SQL}");
        let mut stmt = store.connection.prepare(&sql_replies_only).unwrap();
        let details_replies: Vec<String> = stmt
            .query_map(
                params![
                    "did:plc:spikespiegel",
                    boundaries_json,
                    READ_AT,
                    None::<&str>,
                    None::<&str>,
                    50i64
                ],
                |row| row.get::<_, String>(3),
            )
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        let joined_replies = details_replies.join("\n");
        assert!(
            !joined_replies.contains("SCAN post")
                && !joined_replies.contains("SCAN subject")
                && !joined_replies.contains("SCAN reply"),
            "unexpected full table scan in REPLIES_ONLY plan:\n{joined_replies}"
        );
        assert!(
            joined_replies.contains("post_author_uri_idx")
                && joined_replies.contains("post_reply_parent_idx"),
            "missing expected reply indexes in plan:\n{joined_replies}"
        );
    }

    #[test]
    fn list_notifications_removes_deleted_like_subject_and_unenrolled_actor() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";
        let spike_post = "at://did:plc:spikespiegel/zone.stratos.feed.post/s1";
        let faye_like = "at://did:plc:fayevalentine/app.bsky.feed.like/l1";
        let jet_reply = "at://did:plc:jetblack/zone.stratos.feed.post/r1";

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: spike_post.to_owned(),
                    author_did: "did:plc:spikespiegel".to_owned(),
                    cid: "bafys1".to_owned(),
                    sort_at: OLDEST.to_owned(),
                    indexed_at: OLDEST.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: br#"{"text":"Spike"}"#.to_vec(),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: OLDEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: Vec::new(),
                deletes: Vec::new(),
                updated_at: MIDDLE.to_owned(),
                interactions: InteractionChanges {
                    upserts: vec![ProjectionInteraction {
                        uri: faye_like.to_owned(),
                        actor_did: "did:plc:fayevalentine".to_owned(),
                        kind: InteractionKind::Like,
                        subject_uri: spike_post.to_owned(),
                        boundary: bebop.to_owned(),
                        indexed_at: MIDDLE.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    }],
                    deletes: Vec::new(),
                },
            })
            .unwrap();
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:jetblack".to_owned(),
                sequence: 1,
                upserts: vec![ProjectionPost {
                    uri: jet_reply.to_owned(),
                    author_did: "did:plc:jetblack".to_owned(),
                    cid: "bafyr1".to_owned(),
                    sort_at: NEWEST.to_owned(),
                    indexed_at: NEWEST.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply("Jet reply", spike_post, spike_post),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let initial = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned()],
                NotificationKinds::RepliesAndLikes,
                None,
                50,
                READ_AT,
            )
            .unwrap();
        assert_eq!(initial.notifications.len(), 2);

        // Deleting Faye's like removes the like notification immediately.
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 2,
                upserts: Vec::new(),
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges {
                    upserts: Vec::new(),
                    deletes: vec![faye_like.to_owned()],
                },
            })
            .unwrap();
        let after_like_delete = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned()],
                NotificationKinds::RepliesAndLikes,
                None,
                50,
                READ_AT,
            )
            .unwrap();
        assert_eq!(after_like_delete.notifications.len(), 1);
        assert_eq!(after_like_delete.notifications[0].uri, jet_reply);

        store
            .reconcile_actor_enrollment("did:plc:jetblack", NEWEST, None)
            .unwrap();
        let after_unenroll = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned()],
                NotificationKinds::RepliesAndLikes,
                None,
                50,
                READ_AT,
            )
            .unwrap();
        assert!(after_unenroll.notifications.is_empty());

        // Deleting Spike's subject post leaves no notifications even if a reply remains.
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 3,
                upserts: vec![ProjectionPost {
                    uri: "at://did:plc:fayevalentine/zone.stratos.feed.post/r2".to_owned(),
                    author_did: "did:plc:fayevalentine".to_owned(),
                    cid: "bafyr2".to_owned(),
                    sort_at: NEWEST.to_owned(),
                    indexed_at: NEWEST.to_owned(),
                    retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                    record_json: post_record_with_reply("Faye reply", spike_post, spike_post),
                    blob_refs_json: b"[]".to_vec(),
                    boundaries: vec![bebop.to_owned()],
                }],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 2,
                upserts: Vec::new(),
                deletes: vec![spike_post.to_owned()],
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();
        let after_subject_delete = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned()],
                NotificationKinds::RepliesAndLikes,
                None,
                50,
                READ_AT,
            )
            .unwrap();
        assert!(after_subject_delete.notifications.is_empty());
    }

    #[test]
    fn mixed_custody_isolation_blocks_forged_cross_boundary_and_departed_member_and_retention_boundary()
     {
        let mut store = open_store();
        let authority = "did:web:stratos.example.test";
        let bebop = "did:web:stratos.example.test/bebop";
        let reddragon = "did:web:stratos.example.test/reddragon";
        let bebop_space = "at:space/did:web:stratos.example.test/zone.stratos.space.feed/bebop";
        let reddragon_space =
            "at:space/did:web:stratos.example.test/zone.stratos.space.feed/reddragon";

        let spike_bebop_post = "at://did:plc:spikespiegel/zone.stratos.feed.post/swordfish";
        let exact_expiry_post = "at://did:plc:spikespiegel/zone.stratos.feed.post/exact-expiry";
        store
            .apply_actor_page(ActorPage {
                authority_did: authority.to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: spike_bebop_post.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike1".to_owned(),
                        sort_at: OLDEST.to_owned(),
                        indexed_at: OLDEST.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: br#"{"text":"Swordfish"}"#.to_vec(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                    ProjectionPost {
                        uri: exact_expiry_post.to_owned(),
                        author_did: "did:plc:spikespiegel".to_owned(),
                        cid: "bafyspike2".to_owned(),
                        sort_at: OLDEST.to_owned(),
                        indexed_at: OLDEST.to_owned(),
                        retained_at: READ_AT.to_owned(),
                        record_json: br#"{"text":"Exact boundary"}"#.to_vec(),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        // Adversarial PDS-custody reply in reddragon claiming both a forged body `boundary`
        // for bebop AND `reply.parent.uri` / `reply.root.uri` pointing at Spike's bebop-only post.
        let vicious_target =
            space_target(&mut store, reddragon, reddragon_space, "did:plc:vicious");
        let mut vicious_state = crate::space_set_hash::SetHashState::empty();
        let vicious_reply_rec = space_record(
            "forged-boundary-reply",
            serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": "Syndicate intrusion",
                "createdAt": MIDDLE,
                "boundary": [bebop],
                "reply": {
                    "parent": { "uri": spike_bebop_post, "cid": "bafyspike1" },
                    "root": { "uri": spike_bebop_post, "cid": "bafyspike1" }
                }
            }),
            &mut vicious_state,
        );
        let vicious_commit = crate::space_mac::MacVerifiedCommit::for_tests(
            "did:plc:vicious",
            reddragon_space,
            "3jzfcijpj2z2a",
            vicious_state.digest(),
        );
        store
            .replace_verified_space_repo(
                &vicious_target,
                &vicious_commit,
                &[vicious_reply_rec],
                "2098-05-03T00:00:00.000Z",
                MIDDLE,
            )
            .unwrap();
        let vicious_reply_uri = format!(
            "{reddragon_space}/did:plc:vicious/zone.stratos.feed.post/forged-boundary-reply"
        );

        // Authorized PDS-custody reply and like by Jet in bebop, plus an exact-expiry stratos reply.
        let jet_target = space_target(&mut store, bebop, bebop_space, "did:plc:jetblack");
        let mut jet_state = crate::space_set_hash::SetHashState::empty();
        let jet_reply_rec = space_record(
            "bebop-reply",
            serde_json::json!({
                "$type": "zone.stratos.feed.post",
                "text": "Ganymede",
                "createdAt": MIDDLE,
                "reply": {
                    "parent": { "uri": spike_bebop_post, "cid": "bafyspike1" },
                    "root": { "uri": spike_bebop_post, "cid": "bafyspike1" }
                }
            }),
            &mut jet_state,
        );
        let jet_commit = crate::space_mac::MacVerifiedCommit::for_tests(
            "did:plc:jetblack",
            bebop_space,
            "3jzfcijpj2z2b",
            jet_state.digest(),
        );
        store
            .replace_verified_space_repo(
                &jet_target,
                &jet_commit,
                &[jet_reply_rec],
                "2098-05-03T00:00:00.000Z",
                MIDDLE,
            )
            .unwrap();
        let jet_reply_uri =
            format!("{bebop_space}/did:plc:jetblack/zone.stratos.feed.post/bebop-reply");

        // Reply with retained_at == READ_AT pointing at spike_bebop_post, and reply pointing at exact_expiry_post.
        let faye_expired_reply =
            "at://did:plc:fayevalentine/zone.stratos.feed.post/exact-exp-reply";
        let faye_reply_to_expired =
            "at://did:plc:fayevalentine/zone.stratos.feed.post/reply-to-expired";
        store
            .apply_actor_page(ActorPage {
                authority_did: authority.to_owned(),
                actor_did: "did:plc:fayevalentine".to_owned(),
                sequence: 1,
                upserts: vec![
                    ProjectionPost {
                        uri: faye_expired_reply.to_owned(),
                        author_did: "did:plc:fayevalentine".to_owned(),
                        cid: "bafyfaye1".to_owned(),
                        sort_at: NEWEST.to_owned(),
                        indexed_at: NEWEST.to_owned(),
                        retained_at: READ_AT.to_owned(),
                        record_json: post_record_with_reply(
                            "Expired at read_at",
                            spike_bebop_post,
                            spike_bebop_post,
                        ),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                    ProjectionPost {
                        uri: faye_reply_to_expired.to_owned(),
                        author_did: "did:plc:fayevalentine".to_owned(),
                        cid: "bafyfaye2".to_owned(),
                        sort_at: NEWEST.to_owned(),
                        indexed_at: NEWEST.to_owned(),
                        retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
                        record_json: post_record_with_reply(
                            "Reply to expired subject",
                            exact_expiry_post,
                            exact_expiry_post,
                        ),
                        blob_refs_json: b"[]".to_vec(),
                        boundaries: vec![bebop.to_owned()],
                    },
                ],
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        // In bebop: only Jet's reply counts (not Vicious's reddragon post, not Faye's retained_at == READ_AT post).
        assert_eq!(
            store
                .reply_counts(bebop, &[spike_bebop_post.to_owned()], READ_AT)
                .unwrap()
                .get(spike_bebop_post),
            Some(&1)
        );
        assert_eq!(
            store
                .reply_counts_for_boundaries(
                    &[bebop.to_owned()],
                    &[spike_bebop_post.to_owned()],
                    READ_AT
                )
                .unwrap()
                .get(spike_bebop_post),
            Some(&1)
        );
        // exact_expiry_post (retained_at == READ_AT) is excluded from get_posts_by_uris and load_thread.
        assert!(
            store
                .get_posts_by_uris(
                    &[exact_expiry_post.to_owned()],
                    &[bebop.to_owned()],
                    READ_AT
                )
                .unwrap()
                .is_empty()
        );
        assert!(
            store
                .load_thread(exact_expiry_post, &[bebop.to_owned()], None, 6, 80, READ_AT)
                .unwrap()
                .is_none()
        );

        // Thread on spike_bebop_post in bebop sees only Jet's reply.
        let bebop_thread = store
            .load_thread(spike_bebop_post, &[bebop.to_owned()], None, 6, 80, READ_AT)
            .unwrap()
            .unwrap();
        let child_uris: Vec<&str> = bebop_thread.children_by_parent[spike_bebop_post]
            .iter()
            .map(|p| p.uri.as_str())
            .collect();
        assert_eq!(child_uris, vec![jet_reply_uri.as_str()]);

        // Thread on Vicious's reddragon post under reddragon treats Spike's bebop parent as NotFound
        // and keeps boundaries strictly [reddragon] despite forged body claim.
        let vicious_thread = store
            .load_thread(
                &vicious_reply_uri,
                &[reddragon.to_owned()],
                None,
                6,
                80,
                READ_AT,
            )
            .unwrap()
            .unwrap();
        assert_eq!(vicious_thread.focal.boundaries, vec![reddragon.to_owned()]);
        assert_eq!(
            vicious_thread.ancestors,
            vec![ThreadAncestor::NotFound(spike_bebop_post.to_owned())]
        );

        // Even when Spike queries notifications across BOTH bebop and reddragon,
        // Vicious's reddragon reply to Spike's bebop-only post MUST NOT leak,
        // and neither retained_at == READ_AT row appears.
        let notifs = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned(), reddragon.to_owned()],
                NotificationKinds::RepliesAndLikes,
                None,
                20,
                READ_AT,
            )
            .unwrap();
        let notif_uris: Vec<&str> = notifs
            .notifications
            .iter()
            .map(|n| n.uri.as_str())
            .collect();
        assert_eq!(notif_uris, vec![jet_reply_uri.as_str()]);

        // Removing Jet from bebop PDS membership purges Jet's reply from counts, threads, and notifications.
        store
            .replace_pds_space_members(bebop, Vec::new(), NEWEST)
            .unwrap();
        assert!(
            store
                .reply_counts(bebop, &[spike_bebop_post.to_owned()], READ_AT)
                .unwrap()
                .is_empty()
        );
        let thread_after_removal = store
            .load_thread(spike_bebop_post, &[bebop.to_owned()], None, 6, 80, READ_AT)
            .unwrap()
            .unwrap();
        assert!(thread_after_removal.children_by_parent.is_empty());
        let notifs_after_removal = store
            .list_notifications(
                "did:plc:spikespiegel",
                &[bebop.to_owned(), reddragon.to_owned()],
                NotificationKinds::RepliesAndLikes,
                None,
                20,
                READ_AT,
            )
            .unwrap();
        assert!(notifs_after_removal.notifications.is_empty());
    }

    #[test]
    fn load_thread_handles_three_node_and_lollipop_cycles_and_ancestor_plus_fanout_budget() {
        let mut store = open_store();
        let bebop = "did:web:stratos.example.test/bebop";

        // 3-node cycle X -> Y -> Z -> X, plus lollipop W -> Y.
        let uri_x = "at://did:plc:spikespiegel/zone.stratos.feed.post/cyc-x";
        let uri_y = "at://did:plc:spikespiegel/zone.stratos.feed.post/cyc-y";
        let uri_z = "at://did:plc:spikespiegel/zone.stratos.feed.post/cyc-z";
        let uri_w = "at://did:plc:spikespiegel/zone.stratos.feed.post/lolli-w";

        let make = |uri: &str, sort_at: &str, parent: Option<&str>| ProjectionPost {
            uri: uri.to_owned(),
            author_did: "did:plc:spikespiegel".to_owned(),
            cid: "bafycyc".to_owned(),
            sort_at: sort_at.to_owned(),
            indexed_at: sort_at.to_owned(),
            retained_at: "2098-05-03T00:00:00.000Z".to_owned(),
            record_json: match parent {
                Some(p) => post_record_with_reply("cycle", p, uri_z),
                None => br#"{"text":"root"}"#.to_vec(),
            },
            blob_refs_json: b"[]".to_vec(),
            boundaries: vec![bebop.to_owned()],
        };

        let mut upserts = vec![
            make(uri_x, "1998-04-03T00:00:01.000Z", Some(uri_y)),
            make(uri_y, "1998-04-03T00:00:02.000Z", Some(uri_z)),
            make(uri_z, "1998-04-03T00:00:03.000Z", Some(uri_x)),
            make(uri_w, "1998-04-03T00:00:04.000Z", Some(uri_y)),
        ];

        // 80 ancestors above focal + wide fanout beneath focal -> caps at MAX_THREAD_TOTAL_POSTS (250).
        for idx in 0..=80 {
            let uri = format!("at://did:plc:spikespiegel/zone.stratos.feed.post/anc-{idx:02}");
            let parent = (idx > 0).then(|| {
                format!(
                    "at://did:plc:spikespiegel/zone.stratos.feed.post/anc-{:02}",
                    idx - 1
                )
            });
            upserts.push(make(
                &uri,
                &format!("1998-04-03T01:{:02}:{:02}.000Z", idx / 60, idx % 60),
                parent.as_deref(),
            ));
        }
        let focal_anc = "at://did:plc:spikespiegel/zone.stratos.feed.post/anc-80";
        for i in 0..50 {
            let l1 = format!("at://did:plc:spikespiegel/zone.stratos.feed.post/wide1-{i:02}");
            upserts.push(make(
                &l1,
                &format!("1998-04-03T02:00:{i:02}.000Z"),
                Some(focal_anc),
            ));
        }
        for p_idx in 0..4 {
            let parent_l1 =
                format!("at://did:plc:spikespiegel/zone.stratos.feed.post/wide1-{p_idx:02}");
            for i in 0..50 {
                let l2 = format!(
                    "at://did:plc:spikespiegel/zone.stratos.feed.post/wide2-{p_idx}-{i:02}"
                );
                upserts.push(make(
                    &l2,
                    &format!("1998-04-03T02:0{p_idx}:{i:02}.000Z"),
                    Some(&parent_l1),
                ));
            }
        }

        store
            .apply_actor_page(ActorPage {
                authority_did: "did:web:stratos.example.test".to_owned(),
                actor_did: "did:plc:spikespiegel".to_owned(),
                sequence: 1,
                upserts,
                deletes: Vec::new(),
                updated_at: NEWEST.to_owned(),
                interactions: InteractionChanges::default(),
            })
            .unwrap();

        let lollipop = store
            .load_thread(uri_w, &[bebop.to_owned()], None, 10, 80, READ_AT)
            .unwrap()
            .unwrap();
        let anc_uris: Vec<&str> = lollipop
            .ancestors
            .iter()
            .map(|a| match a {
                ThreadAncestor::Post(p) => p.uri.as_str(),
                ThreadAncestor::NotFound(u) => u.as_str(),
            })
            .collect();
        assert_eq!(anc_uris, vec![uri_y, uri_z, uri_x]);

        let y_thread = store
            .load_thread(uri_y, &[bebop.to_owned()], None, 10, 80, READ_AT)
            .unwrap()
            .unwrap();
        // Ancestors of Y: [Z, X]; children of Y: W only (X is already visited as an ancestor!).
        assert_eq!(y_thread.ancestors.len(), 2);
        let y_children: Vec<&str> = y_thread.children_by_parent[uri_y]
            .iter()
            .map(|p| p.uri.as_str())
            .collect();
        assert_eq!(y_children, vec![uri_w]);

        let budgeted = store
            .load_thread(focal_anc, &[bebop.to_owned()], None, 10, 80, READ_AT)
            .unwrap()
            .unwrap();
        assert_eq!(budgeted.ancestors.len(), 80);
        let descendants: usize = budgeted.children_by_parent.values().map(Vec::len).sum();
        assert_eq!(1 + 80 + descendants, MAX_THREAD_TOTAL_POSTS);
        assert_eq!(budgeted.summaries.len(), 85);
        assert_eq!(budgeted.summaries[focal_anc].reply_count, 50);
        assert_eq!(
            budgeted.summaries["at://did:plc:spikespiegel/zone.stratos.feed.post/wide1-00"]
                .reply_count,
            50
        );
        assert_eq!(
            budgeted.summaries["at://did:plc:spikespiegel/zone.stratos.feed.post/wide1-03"]
                .reply_count,
            50
        );
    }
}
