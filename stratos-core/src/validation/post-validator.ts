import { StratosValidationError } from '../types.js'
import { BaseValidator, type RepoRecord } from './base.js'
import { assertStratosEmbedAllowed, isStratosUri } from './post-rules.js'

interface ReplyRef {
  root?: { uri?: unknown }
  parent?: { uri?: unknown }
}

/**
 * Validates stratos post-records for domain boundaries and cross-namespace isolation.
 */
export class PostValidator extends BaseValidator {
  collection = 'zone.stratos.feed.post'

  /**
   * Validate a post-record.
   * @param record - The record to validate.
   * @param parentBoundaries - The boundaries of the parent record, if this is a reply.
   * @throws StratosValidationError if the record is invalid.
   */
  validate(record: RepoRecord, parentBoundaries?: string[]): void {
    this.assertBoundaryPresence(record.boundary)
    this.validateBoundaryDomains(record.boundary)

    if (record.reply) {
      this.assertReplyIsolation(record.reply)
      this.assertReplyBoundaryConsistency(
        record.boundary as { values: Array<{ value: string }> },
        parentBoundaries,
      )
    }

    if (record.embed) {
      this.assertNoCrossNamespaceEmbed(record.embed)
    }
  }

  /**
   * Asserts that a reply is isolated from its parent and root.
   * @param reply - The reply to validate.
   * @throws StratosValidationError if the reply is not isolated.
   * @private
   */
  private assertReplyIsolation(reply: ReplyRef): void {
    const parentUri = reply.parent?.uri
    const rootUri = reply.root?.uri
    if (
      typeof parentUri !== 'string' ||
      typeof rootUri !== 'string' ||
      !isStratosUri(parentUri) ||
      !isStratosUri(rootUri)
    ) {
      throw new StratosValidationError(
        'Replies cannot cross namespace boundaries',
        'CrossNamespaceReply',
      )
    }
  }

  /**
   * Asserts that a reply boundary is a subset of the parent boundaries.
   * @param boundary - The boundary to validate.
   * @param parentBoundaries - The boundaries of the parent record, if this is a reply.
   * @throws StratosValidationError if the boundary is not a subset of the parent boundaries.
   * @private
   */
  private assertReplyBoundaryConsistency(
    boundary: { values: Array<{ value: string }> },
    parentBoundaries?: string[],
  ): void {
    if (!parentBoundaries) return

    const currentDomains = boundary.values.map((d) => d.value)
    for (const domain of currentDomains) {
      if (!parentBoundaries.includes(domain)) {
        throw new StratosValidationError(
          'expands beyond parent boundaries',
          'ReplyBoundaryEscalation',
        )
      }
    }
  }

  private assertNoCrossNamespaceEmbed(embed: unknown): void {
    try {
      assertStratosEmbedAllowed(
        embed,
        this.config.allowPublicQuoteEmbeds
          ? 'allow-public-records'
          : 'stratos-only',
      )
    } catch (err) {
      if (err instanceof StratosValidationError) {
        throw new StratosValidationError(
          'Stratos records cannot embed non-Stratos content',
          'CrossNamespaceEmbed',
          { cause: err },
        )
      }
      throw err
    }
  }
}
