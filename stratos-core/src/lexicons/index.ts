import zoneStratosBoundaryCheckpoint from '../../../lexicons/zone/stratos/boundary/checkpoint.json' with { type: 'json' }
import zoneStratosBoundaryOperation from '../../../lexicons/zone/stratos/boundary/operation.json' with { type: 'json' }
import zoneStratosAdminGetBoundaryAuditState from '../../../lexicons/zone/stratos/admin/getBoundaryAuditState.json' with { type: 'json' }
import zoneStratosAdminListBoundaryOps from '../../../lexicons/zone/stratos/admin/listBoundaryOps.json' with { type: 'json' }
import zoneStratosSyncListBoundaries from '../../../lexicons/zone/stratos/sync/listBoundaries.json' with { type: 'json' }
import zoneStratosAdminBoundaryDefs from '../../../lexicons/zone/stratos/admin/boundaryDefs.json' with { type: 'json' }
import zoneStratosAdminCreateBoundary from '../../../lexicons/zone/stratos/admin/createBoundary.json' with { type: 'json' }
import zoneStratosAdminUpdateBoundary from '../../../lexicons/zone/stratos/admin/updateBoundary.json' with { type: 'json' }
import zoneStratosAdminDeactivateBoundary from '../../../lexicons/zone/stratos/admin/deactivateBoundary.json' with { type: 'json' }
import zoneStratosAdminReactivateBoundary from '../../../lexicons/zone/stratos/admin/reactivateBoundary.json' with { type: 'json' }
import zoneStratosAdminListBoundaries from '../../../lexicons/zone/stratos/admin/listBoundaries.json' with { type: 'json' }
import zoneStratosServerListRooms from '../../../lexicons/zone/stratos/server/listRooms.json' with { type: 'json' }
import type { LexiconDoc } from '@atproto/lexicon'
import { atprotoLexicons } from './atproto.js'
import appBskyRichtextFacet from './vendored/app/bsky/richtext/facet.json' with { type: 'json' }
import appBskyEmbedImages from './vendored/app/bsky/embed/images.json' with { type: 'json' }
import appBskyEmbedVideo from './vendored/app/bsky/embed/video.json' with { type: 'json' }
import appBskyEmbedExternal from './vendored/app/bsky/embed/external.json' with { type: 'json' }
import appBskyEmbedRecord from './vendored/app/bsky/embed/record.json' with { type: 'json' }
import appBskyEmbedRecordWithMedia from './vendored/app/bsky/embed/recordWithMedia.json' with { type: 'json' }
import appBskyEmbedGallery from './vendored/app/bsky/embed/gallery.json' with { type: 'json' }
import appBskyEmbedDefs from './vendored/app/bsky/embed/defs.json' with { type: 'json' }
import appBskyFeedLike from './vendored/app/bsky/feed/like.json' with { type: 'json' }
import appBskyFeedRepost from './vendored/app/bsky/feed/repost.json' with { type: 'json' }
import comAtprotoRepoStrongRef from './vendored/com/atproto/repo/strongRef.json' with { type: 'json' }
import comAtprotoLabelDefs from './vendored/com/atproto/label/defs.json' with { type: 'json' }
import zoneStratosActorEnrollment from '../../../lexicons/zone/stratos/actor/enrollment.json' with { type: 'json' }
import zoneStratosAdminListEnrollments from '../../../lexicons/zone/stratos/admin/listEnrollments.json' with { type: 'json' }
import zoneStratosAdminGetRepoHost from '../../../lexicons/zone/stratos/admin/getRepoHost.json' with { type: 'json' }
import zoneStratosAdminAddAdmin from '../../../lexicons/zone/stratos/admin/addAdmin.json' with { type: 'json' }
import zoneStratosAdminListAdmins from '../../../lexicons/zone/stratos/admin/listAdmins.json' with { type: 'json' }
import zoneStratosAdminRemoveAdmin from '../../../lexicons/zone/stratos/admin/removeAdmin.json' with { type: 'json' }
import zoneStratosAdminSetActive from '../../../lexicons/zone/stratos/admin/setActive.json' with { type: 'json' }
import zoneStratosAdminListPdsSyncStatus from '../../../lexicons/zone/stratos/admin/listPdsSyncStatus.json' with { type: 'json' }
import zoneStratosAdminRequeuePdsSync from '../../../lexicons/zone/stratos/admin/requeuePdsSync.json' with { type: 'json' }
import zoneStratosEmbedImages from '../../../lexicons/zone/stratos/embed/images.json' with { type: 'json' }
import zoneStratosBoundaryDefs from '../../../lexicons/zone/stratos/boundary/defs.json' with { type: 'json' }
import zoneStratosDefs from '../../../lexicons/zone/stratos/defs.json' with { type: 'json' }
import zoneStratosEnrollmentStatus from '../../../lexicons/zone/stratos/enrollment/status.json' with { type: 'json' }
import zoneStratosEnrollmentUnenroll from '../../../lexicons/zone/stratos/enrollment/unenroll.json' with { type: 'json' }
import zoneStratosFeedPost from '../../../lexicons/zone/stratos/feed/post.json' with { type: 'json' }
import zoneStratosFeedGetTimeline from '../../../lexicons/zone/stratos/feed/getTimeline.json' with { type: 'json' }
import zoneStratosFeedgenDescribeFeed from '../../../lexicons/zone/stratos/feedgen/describeFeed.json' with { type: 'json' }
import zoneStratosFeedgenGetBlob from '../../../lexicons/zone/stratos/feedgen/getBlob.json' with { type: 'json' }
import zoneStratosFeedgenGetFeed from '../../../lexicons/zone/stratos/feedgen/getFeed.json' with { type: 'json' }
import zoneStratosFeedgenGetModerationPostThread from '../../../lexicons/zone/stratos/feedgen/getModerationPostThread.json' with { type: 'json' }
import zoneStratosFeedgenGetPosts from '../../../lexicons/zone/stratos/feedgen/getPosts.json' with { type: 'json' }
import zoneStratosFeedgenGetPostThread from '../../../lexicons/zone/stratos/feedgen/getPostThread.json' with { type: 'json' }
import zoneStratosFeedgenListNotifications from '../../../lexicons/zone/stratos/feedgen/listNotifications.json' with { type: 'json' }
import zoneStratosIdentityGetKeyHistory from '../../../lexicons/zone/stratos/identity/getKeyHistory.json' with { type: 'json' }
import zoneStratosIdentityResolveEnrollments from '../../../lexicons/zone/stratos/identity/resolveEnrollments.json' with { type: 'json' }
import zoneStratosRepoHydrateRecord from '../../../lexicons/zone/stratos/repo/hydrateRecord.json' with { type: 'json' }
import zoneStratosRepoHydrateRecords from '../../../lexicons/zone/stratos/repo/hydrateRecords.json' with { type: 'json' }
import zoneStratosRepoImportRepo from '../../../lexicons/zone/stratos/repo/importRepo.json' with { type: 'json' }
import zoneStratosRepoCreateRecord from '../../../lexicons/zone/stratos/repo/createRecord.json' with { type: 'json' }
import zoneStratosRepoPutRecord from '../../../lexicons/zone/stratos/repo/putRecord.json' with { type: 'json' }
import zoneStratosRepoDeleteRecord from '../../../lexicons/zone/stratos/repo/deleteRecord.json' with { type: 'json' }
import zoneStratosRepoApplyWrites from '../../../lexicons/zone/stratos/repo/applyWrites.json' with { type: 'json' }
import zoneStratosRepoUploadBlob from '../../../lexicons/zone/stratos/sync/uploadBlob.json' with { type: 'json' }
import zoneStratosModerationCreateLabel from '../../../lexicons/zone/stratos/moderation/createLabel.json' with { type: 'json' }
import zoneStratosModerationDefs from '../../../lexicons/zone/stratos/moderation/defs.json' with { type: 'json' }
import zoneStratosModerationGetBlob from '../../../lexicons/zone/stratos/moderation/getBlob.json' with { type: 'json' }
import zoneStratosModerationGetRecord from '../../../lexicons/zone/stratos/moderation/getRecord.json' with { type: 'json' }
import zoneStratosModerationQueryLabels from '../../../lexicons/zone/stratos/moderation/queryLabels.json' with { type: 'json' }
import zoneStratosServerListDomains from '../../../lexicons/zone/stratos/server/listDomains.json' with { type: 'json' }
import zoneStratosSpaceGetRecord from '../../../lexicons/zone/stratos/space/getRecord.json' with { type: 'json' }
import zoneStratosSpaceGetSpaceCredential from '../../../lexicons/zone/stratos/space/getSpaceCredential.json' with { type: 'json' }
import zoneStratosSpaceListBlobs from '../../../lexicons/zone/stratos/space/listBlobs.json' with { type: 'json' }
import zoneStratosSpaceListRepos from '../../../lexicons/zone/stratos/space/listRepos.json' with { type: 'json' }
import zoneStratosSyncGetBlob from '../../../lexicons/zone/stratos/sync/getBlob.json' with { type: 'json' }
import zoneStratosSyncGetRepo from '../../../lexicons/zone/stratos/sync/getRepo.json' with { type: 'json' }
import zoneStratosSyncListRecordPaths from '../../../lexicons/zone/stratos/sync/listRecordPaths.json' with { type: 'json' }
import zoneStratosSyncListRepoOps from '../../../lexicons/zone/stratos/sync/listRepoOps.json' with { type: 'json' }
import zoneStratosSyncSubscribeRecords from '../../../lexicons/zone/stratos/sync/subscribeRecords.json' with { type: 'json' }

export const stratosLexicons: LexiconDoc[] = [
  ...atprotoLexicons,
  appBskyRichtextFacet as LexiconDoc,
  appBskyEmbedImages as LexiconDoc,
  appBskyEmbedVideo as LexiconDoc,
  appBskyEmbedExternal as LexiconDoc,
  appBskyEmbedRecord as LexiconDoc,
  appBskyEmbedRecordWithMedia as LexiconDoc,
  appBskyEmbedGallery as LexiconDoc,
  appBskyEmbedDefs as LexiconDoc,
  appBskyFeedLike as LexiconDoc,
  appBskyFeedRepost as LexiconDoc,
  comAtprotoRepoStrongRef as LexiconDoc,
  comAtprotoLabelDefs as LexiconDoc,
  zoneStratosBoundaryCheckpoint as LexiconDoc,
  zoneStratosBoundaryOperation as LexiconDoc,
  zoneStratosAdminGetBoundaryAuditState as LexiconDoc,
  zoneStratosAdminListBoundaryOps as LexiconDoc,
  zoneStratosSyncListBoundaries as LexiconDoc,
  zoneStratosAdminBoundaryDefs as LexiconDoc,
  zoneStratosAdminCreateBoundary as LexiconDoc,
  zoneStratosAdminUpdateBoundary as LexiconDoc,
  zoneStratosAdminDeactivateBoundary as LexiconDoc,
  zoneStratosAdminReactivateBoundary as LexiconDoc,
  zoneStratosAdminListBoundaries as LexiconDoc,
  zoneStratosServerListRooms as LexiconDoc,

  zoneStratosActorEnrollment as LexiconDoc,
  zoneStratosAdminListEnrollments as LexiconDoc,
  zoneStratosAdminGetRepoHost as LexiconDoc,
  zoneStratosAdminAddAdmin as LexiconDoc,
  zoneStratosAdminListAdmins as LexiconDoc,
  zoneStratosAdminRemoveAdmin as LexiconDoc,
  zoneStratosAdminSetActive as LexiconDoc,
  zoneStratosAdminListPdsSyncStatus as LexiconDoc,
  zoneStratosAdminRequeuePdsSync as LexiconDoc,
  zoneStratosEmbedImages as LexiconDoc,
  zoneStratosBoundaryDefs as LexiconDoc,
  zoneStratosDefs as LexiconDoc,
  zoneStratosEnrollmentStatus as LexiconDoc,
  zoneStratosEnrollmentUnenroll as LexiconDoc,
  zoneStratosFeedPost as LexiconDoc,
  zoneStratosFeedGetTimeline as LexiconDoc,
  zoneStratosFeedgenDescribeFeed as LexiconDoc,
  zoneStratosFeedgenGetBlob as LexiconDoc,
  zoneStratosFeedgenGetFeed as LexiconDoc,
  zoneStratosFeedgenGetModerationPostThread as LexiconDoc,
  zoneStratosFeedgenGetPosts as LexiconDoc,
  zoneStratosFeedgenGetPostThread as LexiconDoc,
  zoneStratosFeedgenListNotifications as LexiconDoc,
  zoneStratosIdentityResolveEnrollments as LexiconDoc,
  zoneStratosIdentityGetKeyHistory as LexiconDoc,
  zoneStratosRepoHydrateRecord as LexiconDoc,
  zoneStratosRepoHydrateRecords as LexiconDoc,
  zoneStratosRepoImportRepo as LexiconDoc,
  zoneStratosRepoCreateRecord as LexiconDoc,
  zoneStratosRepoPutRecord as LexiconDoc,
  zoneStratosRepoDeleteRecord as LexiconDoc,
  zoneStratosRepoApplyWrites as LexiconDoc,
  zoneStratosRepoUploadBlob as LexiconDoc,
  zoneStratosModerationCreateLabel as LexiconDoc,
  zoneStratosModerationDefs as LexiconDoc,
  zoneStratosModerationGetBlob as LexiconDoc,
  zoneStratosModerationGetRecord as LexiconDoc,
  zoneStratosModerationQueryLabels as LexiconDoc,
  zoneStratosServerListDomains as LexiconDoc,
  zoneStratosSpaceGetRecord as LexiconDoc,
  zoneStratosSpaceGetSpaceCredential as LexiconDoc,
  zoneStratosSpaceListBlobs as LexiconDoc,
  zoneStratosSpaceListRepos as LexiconDoc,
  zoneStratosSyncGetBlob as LexiconDoc,
  zoneStratosSyncGetRepo as LexiconDoc,
  zoneStratosSyncListRecordPaths as LexiconDoc,
  zoneStratosSyncListRepoOps as LexiconDoc,
  zoneStratosSyncSubscribeRecords as LexiconDoc,
]

export interface LexiconProvider {
  getAll: () => LexiconDoc[]
  get: (id: string) => LexiconDoc | undefined
}

/**
 * Default lexicon provider that combines Stratos lexicons with custom lexicons.
 */
export class DefaultLexiconProvider implements LexiconProvider {
  private lexicons: Map<string, LexiconDoc>

  constructor(customLexicons: LexiconDoc[] = []) {
    this.lexicons = new Map()
    for (const doc of [...stratosLexicons, ...customLexicons]) {
      this.lexicons.set(doc.id, doc)
    }
  }

  /**
   * Get all lexicons.
   * @returns Array of lexicon documents.
   */
  getAll(): LexiconDoc[] {
    return Array.from(this.lexicons.values())
  }

  /**
   * Get a specific lexicon by ID.
   * @param id
   * @returns Lexicon document or undefined if not found.
   */
  get(id: string): LexiconDoc | undefined {
    return this.lexicons.get(id)
  }
}
