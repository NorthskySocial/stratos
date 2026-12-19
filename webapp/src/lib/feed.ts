import type { Agent } from '@atproto/api'
import type { OAuthSession } from '@atproto/oauth-client-browser'
import { parseRecordAddress } from '@northskysocial/stratos-client'

interface FeedViewPost {
  post?: {
    uri: string
    cid: string
    record?: Record<string, unknown>
    indexedAt?: string
    author?: { did: string; handle: string }
    boundaries?: unknown
    blobs?: { cid: string; url: string; mimeType?: string }[]
    likeCount?: unknown
    viewer?: unknown
  }
  reason?: unknown
}

interface StratosTimelineResponse {
  feed?: FeedViewPost[]
  cursor?: string
}

export type FeedgenFailureCategory =
  'not-ready' | 'authorization' | 'network' | 'malformed' | 'unavailable'

export type FeedgenResult =
  | { ok: true; posts: FeedPost[]; cursor?: string }
  | {
      ok: false
      posts: []
      category: FeedgenFailureCategory
      status?: number
      retryable: boolean
    }

async function readErrorCode(response: Response): Promise<string | undefined> {
  if (!response.body) return undefined
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    while (length < 4096) {
      const { done, value } = await reader.read()
      if (done) break
      const remaining = 4096 - length
      chunks.push(value.subarray(0, remaining))
      length += Math.min(value.length, remaining)
      if (value.length > remaining) break
    }
    const body = new TextDecoder().decode(
      Uint8Array.from(chunks.flatMap((chunk) => [...chunk])),
    )
    const parsed: unknown = JSON.parse(body)
    if (parsed && typeof parsed === 'object' && 'error' in parsed) {
      return typeof parsed.error === 'string' ? parsed.error : undefined
    }
  } catch {
    return undefined
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  return undefined
}

export interface StrongRef {
  uri: string
  cid: string
}

export interface ReplyRef {
  root: StrongRef
  parent: StrongRef
}

export interface FeedPost {
  uri: string
  cid: string
  text: string
  createdAt: string
  isPrivate: boolean
  feedgenBlobs?: { cid: string; url: string; mimeType?: string }[]
  loadFeedgenBlob?: (cid: string) => Promise<Blob | undefined>
  likeCount?: number
  /** URIs of the viewer's own like and repost of this post, with the boundaries that hold them. */
  viewer?: {
    like?: string
    likeBoundary?: string
    repost?: string
    repostBoundary?: string
  }
  reply: ReplyRef | null
  /**
   * The record exactly as the feed answer carried it. Absent for entries from a
   * repository listing, which is the author's own repo and carries no feed answer.
   */
  record?: Record<string, unknown>
  /** When the feed indexed the post, as served. Absent when the source gives none. */
  indexedAt?: string
  embed?: {
    $type: string
    images?: Array<{
      alt: string
      image: {
        ref?: { $link: string }
        cid?: string
        mimeType?: string
        size?: number
        url?: string
        original?: {
          ref: { $link: string }
          mimeType: string
          size: number
          $type: string
        }
      }
      aspectRatio?: { width: number; height: number }
      fullsize?: string
      thumb?: string
    }>
    media?: {
      $type: string
      images?: Array<{
        alt: string
        image: {
          ref?: { $link: string }
          cid?: string
          mimeType?: string
          size?: number
          original?: {
            ref: { $link: string }
            mimeType: string
            size: number
            $type: string
          }
        }
      }>
      external?: {
        uri: string
        title: string
        description: string
        thumb?: {
          ref?: { $link: string }
          cid?: string
          mimeType?: string
          size?: number
        }
      }
    }
    external?: {
      uri: string
      title: string
      description: string
      thumb?: {
        ref?: { $link: string }
        cid?: string
        mimeType?: string
        size?: number
      }
    }
    image?: {
      ref?: { $link: string }
      cid?: string
      mimeType?: string
      size?: number
      url?: string
      original?: {
        ref: { $link: string }
        mimeType: string
        size: number
        $type: string
      }
    }
    fullsize?: string
    thumb?: string
    alt?: string
    aspectRatio?: { width: number; height: number }
    [key: string]: unknown
  }
  author: string
  authorHandle: string
  boundaries: string[]
}

export interface ThreadNode {
  post: FeedPost
  replies: ThreadNode[]
  depth: number
}

export interface PostDeleteTarget {
  repo: string
  collection: string
  rkey: string
  space?: string
}

/**
 * Extracts the author DID from a space record URI or a three-part custody
 * record URI. Any other string has no author and gives an empty string.
 * @param uri - The record URI.
 * @returns The author DID, or an empty string.
 */
export function authorFromUri(uri: string): string {
  const address = parseRecordAddress(uri)
  return address.ok ? address.value.author : ''
}

/**
 * Resolves the write target for a post URI.
 *
 * PDS-hosted private records include their space in the URI, while custody
 * records use the standard repository URI shape.
 */
export function postDeleteTargetFromUri(uri: string): PostDeleteTarget | null {
  const address = parseRecordAddress(uri)
  if (!address.ok) return null
  const { author, collection, rkey } = address.value
  if (address.value.kind === 'custody') {
    return { repo: author, collection, rkey }
  }
  const { authority, spaceType, skey } = address.value
  return {
    repo: author,
    collection,
    rkey,
    space: `at:space/${authority}/${spaceType}/${skey}`,
  }
}

/**
 * Parses a reply reference from a record.
 * @param record - The record to parse.
 * @returns The reply reference, or null if the record does not contain a valid reply reference.
 */
function parseReplyRef(record: Record<string, unknown>): ReplyRef | null {
  const reply = record.reply as
    | {
        root?: { uri?: string; cid?: string }
        parent?: { uri?: string; cid?: string }
      }
    | undefined
  if (
    !reply?.root?.uri ||
    !reply.root.cid ||
    !reply.parent?.uri ||
    !reply.parent.cid
  ) {
    return null
  }
  return {
    root: { uri: reply.root.uri, cid: reply.root.cid },
    parent: { uri: reply.parent.uri, cid: reply.parent.cid },
  }
}

/**
 * Extracts boundaries from a record.
 * @param record - The record to extract boundaries from.
 * @returns An array of boundary values, or an empty array if no valid boundaries are found.
 */
function boundariesFromRecord(record: Record<string, unknown>): string[] {
  const boundary = record.boundary as
    { values?: Array<{ value?: string }> } | undefined
  if (!boundary?.values || !Array.isArray(boundary.values)) return []
  return boundary.values
    .map((v) => v.value)
    .filter((v): v is string => typeof v === 'string')
}

/** The viewer's like and repost records, or undefined when the post carries neither. */
function viewerState(viewer: unknown): FeedPost['viewer'] | undefined {
  if (!viewer || typeof viewer !== 'object') return undefined
  const { like, likeBoundary, repost, repostBoundary } = viewer as Record<
    string,
    unknown
  >
  const state = {
    ...(typeof like === 'string' ? { like } : {}),
    ...(typeof like === 'string' && typeof likeBoundary === 'string'
      ? { likeBoundary }
      : {}),
    ...(typeof repost === 'string' ? { repost } : {}),
    ...(typeof repost === 'string' && typeof repostBoundary === 'string'
      ? { repostBoundary }
      : {}),
  }
  return Object.keys(state).length > 0 ? state : undefined
}

// An entry with no author cannot be shown or attributed, so it is left out;
// the count, never the entry, is logged so the loss stays visible.
function reportEntriesWithoutAuthor(operation: string, count: number): void {
  if (count === 0) return
  console.warn(
    { operation, droppedCount: count },
    'Feed entries without an author were left out',
  )
}

/**
 * Maps a FeedViewPost to a FeedPost.
 * @param feed - The FeedViewPost to map.
 * @param isPrivate - Whether the post is private.
 * @param operation - The feed request the entries came from, for the log line.
 * @returns The mapped FeedPost, or an empty array if the post is invalid.
 */
function mapFeedViewPosts(
  feed: FeedViewPost[],
  isPrivate: boolean,
  operation: string,
): FeedPost[] {
  let withoutAuthor = 0
  const posts = feed.flatMap((item) => {
    if (!item.post || item.reason) return []

    const val = item.post.record ?? {}
    const servedRecord = item.post.record
    const indexedAt = item.post.indexedAt
    const did = item.post.author?.did ?? authorFromUri(item.post.uri)
    if (!did) {
      withoutAuthor += 1
      return []
    }
    const handle = item.post.author?.handle ?? ''
    const responseBoundaries = item.post.boundaries
    const boundaries = Array.isArray(responseBoundaries)
      ? responseBoundaries.filter(
          (boundary): boundary is string => typeof boundary === 'string',
        )
      : boundariesFromRecord(val)

    return [
      {
        uri: item.post.uri,
        cid: item.post.cid,
        text: val.text as string,
        createdAt: val.createdAt as string,
        isPrivate,
        reply: parseReplyRef(val),
        embed: val.embed as FeedPost['embed'],
        ...(item.post.blobs ? { feedgenBlobs: item.post.blobs } : {}),
        ...(typeof item.post.likeCount === 'number'
          ? { likeCount: item.post.likeCount }
          : {}),
        ...(viewerState(item.post.viewer)
          ? { viewer: viewerState(item.post.viewer) }
          : {}),
        ...(servedRecord && typeof servedRecord === 'object'
          ? { record: servedRecord }
          : {}),
        ...(typeof indexedAt === 'string' ? { indexedAt } : {}),
        author: did,
        authorHandle: handle !== did ? handle : '',
        boundaries,
      },
    ]
  })
  reportEntriesWithoutAuthor(operation, withoutAuthor)
  return posts
}

function isFeedgenItem(value: unknown): value is FeedViewPost {
  if (!value || typeof value !== 'object' || !('post' in value)) return false
  const post = value.post
  if (!post || typeof post !== 'object') return false
  if (!('uri' in post) || typeof post.uri !== 'string') return false
  if (!('cid' in post) || typeof post.cid !== 'string') return false
  if (!('record' in post) || !post.record || typeof post.record !== 'object') {
    return false
  }
  return (
    'text' in post.record &&
    typeof post.record.text === 'string' &&
    'createdAt' in post.record &&
    typeof post.record.createdAt === 'string' &&
    isSafeFeedEmbed((post.record as Record<string, unknown>).embed)
  )
}

function isSafeFeedImage(value: unknown): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (!('image' in value)) return false
  const image = value.image
  return (
    typeof image === 'string' ||
    (!!image && typeof image === 'object' && !Array.isArray(image))
  )
}

function isSafeFeedEmbed(value: unknown): boolean {
  if (value === undefined) return true
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  if (
    'images' in value &&
    (!Array.isArray(value.images) || !value.images.every(isSafeFeedImage))
  ) {
    return false
  }
  return (
    (!('media' in value) || isSafeFeedEmbed(value.media)) &&
    (!('record' in value) || isSafeFeedEmbed(value.record))
  )
}

/**
 * Fetch public posts from the repo
 * @param agent - Agent instance for interacting with the repo
 * @param did - DID of the repository to fetch posts from
 * @returns Array of FeedPost objects fetched from the repository
 */
export async function fetchRepoPublicPosts(
  agent: Agent,
  did: string,
): Promise<FeedPost[]> {
  try {
    const res = await agent.com.atproto.repo.listRecords({
      repo: did,
      collection: 'app.bsky.feed.post',
      limit: 50,
    })
    return res.data.records.map((r) => {
      const val = r.value as Record<string, unknown>
      return {
        uri: r.uri,
        cid: r.cid,
        text: val.text as string,
        createdAt: val.createdAt as string,
        isPrivate: false,
        reply: parseReplyRef(val),
        embed: val.embed as FeedPost['embed'],
        author: did,
        authorHandle: '',
        boundaries: [],
      }
    })
  } catch {
    return []
  }
}

/**
 * Fetch public posts from the repo
 * @param agent - Agent instance for interacting with the repo
 * @param did - DID of the repository to fetch posts from
 * @returns Array of FeedPost objects
 */
export async function fetchPublicPosts(
  agent: Agent,
  did: string,
): Promise<FeedPost[]> {
  try {
    const res = await agent.app.bsky.feed.getAuthorFeed({
      actor: did,
      filter: 'posts_with_replies',
      limit: 50,
    })
    return mapFeedViewPosts(
      res.data.feed as FeedViewPost[],
      false,
      'bsky.getAuthorFeed',
    )
  } catch {
    return []
  }
}

/**
 * Fetch Stratos posts for a given DID
 * @param stratosAgent - Stratos agent instance
 * @param did - DID of the user to fetch posts for
 * @returns Array of FeedPost objects
 */
export async function fetchStratosPosts(
  stratosAgent: Agent,
  did: string,
): Promise<FeedPost[]> {
  try {
    const res = await stratosAgent.com.atproto.repo.listRecords({
      repo: did,
      collection: 'zone.stratos.feed.post',
      limit: 50,
    })
    let withoutAuthor = 0
    const posts = res.data.records.flatMap((r) => {
      const author = authorFromUri(r.uri)
      if (!author) {
        withoutAuthor += 1
        return []
      }
      const val = r.value as Record<string, unknown>
      return [
        {
          uri: r.uri,
          cid: r.cid,
          text: val.text as string,
          createdAt: val.createdAt as string,
          isPrivate: true,
          reply: parseReplyRef(val),
          embed: val.embed as FeedPost['embed'],
          author,
          authorHandle: '',
          boundaries: boundariesFromRecord(val),
        },
      ]
    })
    reportEntriesWithoutAuthor('stratos.listRecords', withoutAuthor)
    return posts
  } catch {
    return []
  }
}

/**
 * Fetch Stratos posts from an appview instance
 * @param session - OAuth session for the user
 * @param appviewUrl - URL of the appview instance
 * @param cursor - Cursor for pagination, if any
 * @returns Array of FeedPost objects
 */
export async function fetchAppviewStratosPosts(
  session: OAuthSession,
  appviewUrl: string,
  cursor?: string,
): Promise<{ posts: FeedPost[]; cursor?: string }> {
  try {
    const url = new URL('/xrpc/zone.stratos.feed.getTimeline', appviewUrl)
    url.searchParams.set('limit', '50')
    if (cursor) url.searchParams.set('cursor', cursor)

    const res = await session.fetchHandler(url.href, { method: 'GET' })
    if (!res.ok) {
      const errText = await res.text().catch(() => '')
      console.error(`[stratos] getTimeline failed: ${res.status} ${errText}`)
      return { posts: [] }
    }

    const body = (await res.json()) as StratosTimelineResponse
    console.log(`[stratos] getTimeline: ${body.feed?.length ?? 0} posts`)
    return {
      posts: mapFeedViewPosts(body.feed ?? [], true, 'stratos.getTimeline'),
      cursor: body.cursor,
    }
  } catch (err) {
    console.error('[stratos] getTimeline error:', err)
    return { posts: [] }
  }
}

/**
 * Fetch Stratos posts from a feed generator, proxied through the user's PDS.
 *
 * Unlike the AppView path, `zone.stratos.feedgen.getFeed` requires a service-auth
 * JWT that only the PDS can mint. Setting the `atproto-proxy` header makes the PDS
 * mint a JWT (iss=userDID, aud=feedgenDID, lxm=getFeed) and forward the request to
 * the feed generator's `serviceEndpoint`. The request URL is therefore resolved
 * against the PDS (via `session.fetchHandler`), not against the feed gen directly.
 *
 * @param session - OAuth session for the user
 * @param feedgenDid - the feed generator's did:web
 * @param feed - the configured feed id to request
 * @param cursor - Cursor for pagination, if any
 * @returns Typed success or failure, with a cursor on success
 */
export async function fetchFeedgenPosts(
  session: OAuthSession,
  feedgenDid: string,
  feed: string,
  cursor?: string,
): Promise<FeedgenResult> {
  try {
    const path = '/xrpc/zone.stratos.feedgen.getFeed'
    const params = new URLSearchParams({ feed, limit: '50' })
    if (cursor) params.set('cursor', cursor)

    const res = await session.fetchHandler(`${path}?${params.toString()}`, {
      method: 'GET',
      headers: { 'atproto-proxy': `${feedgenDid}#stratos_feedgen` },
    })
    if (!res.ok) {
      const errorCode = await readErrorCode(res)
      const category: FeedgenFailureCategory =
        res.status === 401 || res.status === 403
          ? 'authorization'
          : errorCode === 'FeedNotReady'
            ? 'not-ready'
            : 'unavailable'
      console.error(
        { operation: 'feedgen.getFeed', status: res.status, category },
        'Feedgen feed request failed',
      )
      return {
        ok: false,
        posts: [],
        category,
        status: res.status,
        retryable:
          category === 'not-ready' || res.status >= 500 || res.status === 429,
      }
    }

    let body: unknown
    try {
      body = await res.json()
    } catch {
      return {
        ok: false,
        posts: [],
        category: 'malformed',
        status: res.status,
        retryable: true,
      }
    }
    if (
      !body ||
      typeof body !== 'object' ||
      !('feed' in body) ||
      !Array.isArray(body.feed) ||
      !body.feed.every(isFeedgenItem) ||
      ('cursor' in body &&
        body.cursor !== undefined &&
        typeof body.cursor !== 'string')
    ) {
      return {
        ok: false,
        posts: [],
        category: 'malformed',
        status: res.status,
        retryable: true,
      }
    }
    const timeline = body as StratosTimelineResponse
    console.info(
      { operation: 'feedgen.getFeed', postCount: timeline.feed?.length ?? 0 },
      'Feedgen feed request completed',
    )
    return {
      ok: true,
      posts: mapFeedViewPosts(timeline.feed ?? [], true, 'feedgen.getFeed').map(
        (post) => ({
          ...post,
          loadFeedgenBlob: async (cid: string): Promise<Blob | undefined> => {
            if (!post.feedgenBlobs?.some((blob) => blob.cid === cid))
              return undefined
            const parameters = new URLSearchParams({ uri: post.uri, cid })
            const response = await session.fetchHandler(
              `/xrpc/zone.stratos.feedgen.getBlob?${parameters}`,
              {
                method: 'GET',
                headers: { 'atproto-proxy': `${feedgenDid}#stratos_feedgen` },
              },
            )
            if (!response.ok) throw new Error('Private image is unavailable')
            return response.blob()
          },
        }),
      ),
      cursor: timeline.cursor,
    }
  } catch {
    console.error(
      { operation: 'feedgen.getFeed', category: 'network' },
      'Feedgen feed request failed',
    )
    return { ok: false, posts: [], category: 'network', retryable: true }
  }
}

/**
 * Combine public and Stratos posts into a unified feed
 * @param publicPosts - Public posts from other sources
 * @param stratosPosts - Stratos posts from the user's Stratos instance
 * @returns Array of FeedPost objects sorted by creation time
 */
export function buildUnifiedFeed(
  publicPosts: FeedPost[],
  stratosPosts: FeedPost[],
): FeedPost[] {
  return [...publicPosts, ...stratosPosts].sort(
    (a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime(),
  )
}

/**
 * Collects unique domains from an array of FeedPost objects
 * @param posts - Array of FeedPost objects
 * @returns Array of unique domains sorted alphabetically
 */
export function collectDomains(posts: FeedPost[]): string[] {
  const domains = new Set<string>()
  for (const post of posts) {
    for (const b of post.boundaries) {
      domains.add(b)
    }
  }
  return Array.from(domains).sort()
}

/**
 * Filters posts by domain. If domain is null, returns all posts.
 * @param posts - Posts to filter
 * @param domain - Domain to filter by, or null to return all posts
 * @returns Array of filtered posts
 */
export function filterByDomain(
  posts: FeedPost[],
  domain: string | null,
): FeedPost[] {
  if (!domain) return posts
  return posts.filter((p) => !p.isPrivate || p.boundaries.includes(domain))
}

/**
 * Calculates statistics for a feed of posts.
 * @param posts - Posts to calculate stats for
 * @returns Object with postCount and userCount properties
 */
export function feedStats(posts: FeedPost[]): {
  postCount: number
  userCount: number
} {
  const authors = new Set<string>()
  for (const p of posts) authors.add(p.author)
  return { postCount: posts.length, userCount: authors.size }
}

/**
 * Resolves author handles for posts, using current DID and handle if available.
 * @param posts - Posts to resolve handles for
 * @param currentDid - Current user's DID
 * @param currentHandle - Current user's handle
 * @returns Array of posts with resolved handles
 */
export function resolveHandles(
  posts: FeedPost[],
  currentDid: string,
  currentHandle: string,
): FeedPost[] {
  return posts.map((p) => {
    if (p.authorHandle) return p
    if (p.author === currentDid && currentHandle) {
      return { ...p, authorHandle: currentHandle }
    }
    return p
  })
}

/**
 * Groups posts into threads based on reply structure.
 * @param posts - Posts to group
 * @returns Array of ThreadNode objects
 */
export function groupIntoThreads(posts: FeedPost[]): ThreadNode[] {
  const byUri = new Map<string, FeedPost>()
  for (const p of posts) byUri.set(p.uri, p)

  const childrenOf = new Map<string, FeedPost[]>()
  const rootPosts: FeedPost[] = []

  for (const p of posts) {
    if (p.reply && byUri.has(p.reply.parent.uri)) {
      const parentUri = p.reply.parent.uri
      const siblings = childrenOf.get(parentUri) ?? []
      siblings.push(p)
      childrenOf.set(parentUri, siblings)
    } else {
      rootPosts.push(p)
    }
  }

  /**
   * Builds a tree structure from a post and its children.
   * @param post - The post to build the tree from
   * @param depth - Current depth in the tree
   * @returns The constructed ThreadNode
   */
  function buildTree(post: FeedPost, depth: number): ThreadNode {
    const replies = (childrenOf.get(post.uri) ?? [])
      .sort(
        (a, b) =>
          new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime(),
      )
      .map((r) => buildTree(r, depth + 1))
    return { post, replies, depth }
  }

  return rootPosts.map((p) => buildTree(p, 0))
}

/**
 * Finds a post by its URI.
 * @param posts - Posts to search
 * @param uri - URI to find
 * @returns The post with the specified URI, or undefined if not found
 */
export function findPost(posts: FeedPost[], uri: string): FeedPost | undefined {
  return posts.find((p) => p.uri === uri)
}
