import { type IdResolver } from '@atproto/identity'
import {
  type EnrollmentConfig,
  EnrollmentDeniedError,
  type EnrollmentStoreReader,
  type Logger,
} from '@northskysocial/stratos-core'
import { type AllowListProvider } from './allow-list.js'
import { assertEnrollment } from './validation.js'

export interface EnrollmentAuthDeps {
  idResolver: IdResolver
  enrollmentStore: EnrollmentStoreReader
  config: EnrollmentConfig
  allowListProvider?: AllowListProvider
  logger?: Logger
}

/**
 * Verify that a DID is enrolled in the service.
 *
 * @param did - DID to verify
 * @param deps - Dependencies for enrollment verification
 * @throws EnrollmentDeniedError if the DID is not enrolled or was deactivated
 */
export async function verifyEnrolled(
  did: string,
  deps: EnrollmentAuthDeps,
): Promise<void> {
  const enrollment = await deps.enrollmentStore.getEnrollment(did)
  if (enrollment) {
    // A deactivated enrollment still has a row, so an enrolled-or-not check
    // would let a suspended member keep working. Deny before falling through
    // to the auto-enrollment path, which would otherwise readmit them.
    if (!enrollment.active) {
      deps.logger?.warn({ did }, 'request denied: enrollment is deactivated')
      throw new EnrollmentDeniedError(
        'Enrollment is deactivated',
        'NotInAllowlist',
      )
    }
    return
  }

  // Not in our DB, check if they are eligible for auto-enrollment
  try {
    await assertEnrollment(
      deps.config,
      did,
      deps.idResolver,
      deps.allowListProvider,
    )
  } catch (err) {
    // DID is not allowed, or enrollment is closed
    if (err instanceof EnrollmentDeniedError) {
      if (err.reason === 'VerificationFailed') {
        deps.logger?.warn(
          { did, reason: err.reason },
          'enrollment eligibility check failed',
        )
      } else {
        deps.logger?.info(
          { did, reason: err.reason },
          'enrollment policy denied account',
        )
      }
      throw err
    }
    deps.logger?.error({ err, did }, 'failed to verify enrollment eligibility')
    // 'VerificationFailed' marks a failed check, not a policy denial.
    // The status endpoint must not report it as an authoritative denial.
    throw new EnrollmentDeniedError(
      'Enrollment verification failed',
      'VerificationFailed',
      { cause: err },
    )
  }
}
