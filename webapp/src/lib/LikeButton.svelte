<script lang="ts">
  import type {OAuthSession} from '@atproto/oauth-client-browser'
  import {
    boundaryToSpaceUri,
    BoundaryWriteError,
    createBoundaryRecord,
    deleteBoundaryRecord,
    parseRecordAddress,
    ScopeUpgradeRequiredError,
  } from '@northskysocial/stratos-client'
  import type {FeedPost} from './feed'
  import type {StratosEnrollment} from './stratos'
  import {getSpaceWriteScopeStatus} from './auth'
  import {stratosWriteClient} from './boundary-writes'
  import {usePendingLikes} from './pending-likes'

  interface Props {
    post: FeedPost
    session: Pick<OAuthSession, 'sub' | 'fetchHandler' | 'getTokenInfo'>
    enrollment: StratosEnrollment
    attestationVerified: boolean | null
    onrefresh?: () => Promise<void>
  }

  const LIKE_COLLECTION = 'app.bsky.feed.like'

  let {post, session, enrollment, attestationVerified, onrefresh}: Props = $props()

  const noteId = $props.id()
  const pendingLikes = usePendingLikes()

  // A refresh that does not show this member's write yet must not undo it.
  let own = $derived(pendingLikes.get(post.uri) ?? null)
  let busy = $state(false)
  let error = $state('')

  let feedAgrees = $derived(own === null || Boolean(post.viewer?.like) === Boolean(own.likeUri))
  let showPending = $derived(own !== null && !feedAgrees)
  let likeUri = $derived(showPending ? own?.likeUri : post.viewer?.like)
  let likeBoundary = $derived(showPending ? own?.likeBoundary : servedLikeBoundary())
  let likeCount = $derived(showPending && own ? own.likeCount : (post.likeCount ?? 0))
  let attestationMissing = $derived(attestationVerified !== true)
  let unavailableReason = $derived(
    attestationMissing ? 'Liking requires a valid enrollment attestation.' : '',
  )

  $effect(() => {
    if (own && feedAgrees) pendingLikes.clear(post.uri)
  })

  // A feed generator older than likeBoundary omits it. The post's boundary is then the only safe guess, and only when it has one.
  function servedLikeBoundary(): string | undefined {
    if (post.viewer?.likeBoundary) return post.viewer.likeBoundary
    return post.boundaries.length === 1 ? post.boundaries[0] : undefined
  }

  const SCOPE_UNAVAILABLE_MESSAGE =
    'Could not check private like permission. Try again.'

  function describeFailure(err: unknown): string {
    if (err instanceof ScopeUpgradeRequiredError) {
      return 'Sign out and authorize the app again to like posts.'
    }
    if (err instanceof Error && err.message === SCOPE_UNAVAILABLE_MESSAGE) {
      return SCOPE_UNAVAILABLE_MESSAGE
    }
    return 'Could not like the post. Try again.'
  }

  const BOUNDARY_SPACE_TYPE = 'zone.stratos.space.feed'

  function requirePdsSpace(boundary: string): string {
    const space = boundaryToSpaceUri(boundary, BOUNDARY_SPACE_TYPE)
    if (!space.ok) {
      throw new Error(`Invalid boundary space: ${space.reason}`)
    }
    return space.value
  }

  async function ensurePdsWriteScope(): Promise<void> {
    const scopeStatus = await getSpaceWriteScopeStatus(session)
    if (scopeStatus === 'missing') {
      throw new ScopeUpgradeRequiredError(403, 'Missing space write scope')
    }
    if (scopeStatus === 'unavailable') {
      throw new Error(SCOPE_UNAVAILABLE_MESSAGE)
    }
  }

  async function readPdsFailure(response: Response): Promise<BoundaryWriteError> {
    let errorName = 'UnknownError'
    let message = `Request failed with status ${response.status}`
    try {
      const body = (await response.json()) as {error?: unknown; message?: unknown}
      if (typeof body.error === 'string') errorName = body.error
      if (typeof body.message === 'string') message = body.message
    } catch {
      // Non-JSON responses keep the status-only message.
    }
    return errorName === 'ScopeUpgradeRequired'
      ? new ScopeUpgradeRequiredError(response.status, message)
      : new BoundaryWriteError(response.status, errorName, message)
  }

  async function likeOnStratos(boundary: string): Promise<string> {
    const created = await createBoundaryRecord(
      stratosWriteClient(session, enrollment),
      {
        boundary,
        repo: session.sub,
        collection: LIKE_COLLECTION,
        record: {
          $type: LIKE_COLLECTION,
          subject: {uri: post.uri, cid: post.cid},
          createdAt: new Date().toISOString(),
        },
      },
    )
    if (!created.ok) throw new Error(created.reason)
    return created.value.uri
  }

  async function likeOnPds(boundary: string): Promise<string> {
    const space = requirePdsSpace(boundary)
    await ensurePdsWriteScope()
    const response = await session.fetchHandler('/xrpc/com.atproto.space.createRecord', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        space,
        repo: session.sub,
        collection: LIKE_COLLECTION,
        validate: false,
        record: {
          $type: LIKE_COLLECTION,
          subject: {uri: post.uri, cid: post.cid},
          createdAt: new Date().toISOString(),
        },
      }),
    })
    if (!response.ok) {
      throw await readPdsFailure(response)
    }
    const body = (await response.json()) as {uri?: unknown}
    if (typeof body.uri !== 'string' || body.uri === '') {
      throw new Error('PDS like response omitted the record URI.')
    }
    return body.uri
  }

  async function like() {
    const boundary = post.boundaries[0]
    if (!boundary) throw new Error('The post names no boundary')
    const createdUri =
      enrollment.custody === 'pds'
        ? await likeOnPds(boundary)
        : await likeOnStratos(boundary)
    pendingLikes.record(post.uri, {
      likeUri: createdUri,
      likeBoundary: boundary,
      likeCount: likeCount + 1,
    })
  }

  // The service holds a like the feed has not shown, as after an unlike here and a like elsewhere: the served post is the truth.
  async function adoptExistingLike() {
    pendingLikes.clear(post.uri)
    await onrefresh?.()
  }

  async function unlikeOnStratos(boundary: string, existingLikeUri: string) {
    const address = parseRecordAddress(existingLikeUri)
    if (
      !address.ok ||
      address.value.kind !== 'custody' ||
      address.value.author !== session.sub ||
      address.value.collection !== LIKE_COLLECTION
    ) {
      throw new Error('The like URI is invalid.')
    }
    const deleted = await deleteBoundaryRecord(
      stratosWriteClient(session, enrollment),
      {boundary, repo: session.sub, collection: LIKE_COLLECTION, rkey: address.value.rkey},
    )
    if (!deleted.ok) throw new Error(deleted.reason)
  }

  async function unlikeOnPds(boundary: string, existingLikeUri: string) {
    const space = requirePdsSpace(boundary)
    const address = parseRecordAddress(existingLikeUri)
    if (
      !address.ok ||
      address.value.kind !== 'space' ||
      address.value.author !== session.sub ||
      address.value.collection !== LIKE_COLLECTION ||
      `at:space/${address.value.authority}/${address.value.spaceType}/${address.value.skey}` !==
        space
    ) {
      throw new Error('The like URI is invalid.')
    }
    await ensurePdsWriteScope()
    const response = await session.fetchHandler('/xrpc/com.atproto.space.deleteRecord', {
      method: 'POST',
      headers: {'content-type': 'application/json'},
      body: JSON.stringify({
        space,
        repo: session.sub,
        collection: LIKE_COLLECTION,
        rkey: address.value.rkey,
      }),
    })
    if (!response.ok) {
      throw await readPdsFailure(response)
    }
  }

  async function unlike(existingLikeUri: string, boundary: string | undefined) {
    if (!boundary) throw new Error('The feed did not say which boundary holds the like')
    if (enrollment.custody === 'pds') {
      await unlikeOnPds(boundary, existingLikeUri)
    } else {
      await unlikeOnStratos(boundary, existingLikeUri)
    }
    pendingLikes.record(post.uri, {
      likeUri: undefined,
      likeBoundary: undefined,
      likeCount: Math.max(0, likeCount - 1),
    })
  }

  async function toggle() {
    if (busy || unavailableReason) return
    busy = true
    error = ''
    try {
      if (likeUri) {
        await unlike(likeUri, likeBoundary)
      } else {
        await like()
      }
    } catch (err) {
      if (err instanceof BoundaryWriteError && err.errorName === 'RecordAlreadyExists') {
        await adoptExistingLike()
        return
      }
      console.error('Like failed:', err)
      error = describeFailure(err)
    } finally {
      busy = false
    }
  }
</script>

<span class="like">
    <button
            class="like-btn"
            class:liked={!!likeUri}
            onclick={() => void toggle()}
            disabled={busy || unavailableReason !== ''}
            aria-pressed={!!likeUri}
            aria-describedby={unavailableReason ? noteId : undefined}
    >{likeUri ? 'Unlike' : 'Like'}</button>
    <span class="like-count" role="status">{likeCount} {likeCount === 1 ? 'like' : 'likes'}</span>
    {#if unavailableReason}
        <span id={noteId} class="like-note">{unavailableReason}</span>
    {/if}
    {#if error}
        <span class="like-error" role="alert">{error}</span>
    {/if}
</span>

<style>
    .like {
        display: inline-flex;
        align-items: center;
        gap: 0.4rem;
    }

    .like-btn {
        background: none;
        border: none;
        color: #888;
        font-size: 0.8rem;
        cursor: pointer;
        padding: 0.15rem 0.4rem;
        border-radius: 4px;
    }

    .like-btn:hover:not(:disabled) {
        background: #f3f4f6;
        color: #333;
    }

    .like-btn.liked {
        color: #be185d;
    }

    .like-btn:disabled {
        cursor: not-allowed;
        opacity: 0.65;
    }

    .like-btn:focus-visible {
        outline: 3px solid #1d4ed8;
        outline-offset: 2px;
    }

    .like-count,
    .like-note {
        font-size: 0.78rem;
        color: #666;
    }

    .like-error {
        font-size: 0.78rem;
        color: #b91c1c;
    }
</style>
