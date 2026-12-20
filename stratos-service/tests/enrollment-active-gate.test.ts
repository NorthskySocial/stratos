import { describe, expect, it, vi } from 'vitest'
import {
  EnrollmentDeniedError,
  type EnrollmentStoreReader,
} from '@northskysocial/stratos-core'
import { verifyEnrolled } from '../src/features/enrollment/internal/auth.js'

function deps(enrollment: unknown) {
  return {
    idResolver: {} as never,
    enrollmentStore: {
      getEnrollment: vi.fn(async () => enrollment),
    } as unknown as EnrollmentStoreReader,
    // Enrollment is closed, so an unenrolled DID is denied rather than
    // auto-enrolled; this isolates the active check.
    config: { open: false, allowList: [] } as never,
    logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() } as never,
  }
}

const ENROLLED = {
  did: 'did:plc:usagi',
  enrolledAt: '2026-01-01T00:00:00.000Z',
  signingKeyDid: 'did:key:zSailorMoon',
  active: true,
}

describe('verifyEnrolled', () => {
  it('admits an active member', async () => {
    await expect(
      verifyEnrolled('did:plc:usagi', deps(ENROLLED)),
    ).resolves.toBeUndefined()
  })

  it('denies a deactivated member', async () => {
    await expect(
      verifyEnrolled('did:plc:usagi', deps({ ...ENROLLED, active: false })),
    ).rejects.toBeInstanceOf(EnrollmentDeniedError)
  })

  it('wraps a failed eligibility check as VerificationFailed', async () => {
    // The allow-list provider throws a raw error. verifyEnrolled must wrap
    // it so callers see a structured denial, not an unhandled failure.
    const backendError = new Error('allowlist backend unreachable')
    const failingDeps = {
      ...deps(null),
      allowListProvider: {
        isAllowed: vi.fn(async () => {
          throw backendError
        }),
      } as never,
    }

    const err = await verifyEnrolled('did:plc:usagi', failingDeps).then(
      () => null,
      (e: unknown) => e,
    )

    expect(err).toBeInstanceOf(EnrollmentDeniedError)
    expect((err as EnrollmentDeniedError).reason).toBe('VerificationFailed')
    expect((err as EnrollmentDeniedError).message).toBe(
      'Enrollment verification failed',
    )
    expect((err as Error).cause).toBe(backendError)
  })

  it('does not readmit a deactivated member through auto-enrollment', async () => {
    // Enrollment open to everyone: without the active check, the deactivated
    // member would fall through and be readmitted.
    const openDeps = {
      ...deps({ ...ENROLLED, active: false }),
      config: { open: true, allowList: [] } as never,
    }

    await expect(
      verifyEnrolled('did:plc:usagi', openDeps),
    ).rejects.toBeInstanceOf(EnrollmentDeniedError)
  })

  it('logs the DID and reason when policy denies an unenrolled member', async () => {
    const info = vi.fn()
    const policyDeps = {
      ...deps(null),
      logger: { warn: vi.fn(), info, error: vi.fn() } as never,
    }

    await expect(
      verifyEnrolled('did:plc:usagi', policyDeps),
    ).rejects.toBeInstanceOf(EnrollmentDeniedError)

    expect(info).toHaveBeenCalledWith(
      { did: 'did:plc:usagi', reason: expect.any(String) },
      'enrollment policy denied account',
    )
  })

  it('denies an unenrolled member when no logger is configured', async () => {
    const quietDeps = { ...deps(null), logger: undefined }

    await expect(
      verifyEnrolled('did:plc:usagi', quietDeps),
    ).rejects.toBeInstanceOf(EnrollmentDeniedError)
  })

  it('reports a failed DID resolution as a failed check, not a policy denial', async () => {
    const info = vi.fn()
    const warn = vi.fn()
    const failedResolution = {
      ...deps(null),
      idResolver: {
        did: { resolve: vi.fn().mockRejectedValue(new Error('plc down')) },
      } as never,
      config: {
        open: false,
        allowList: [],
        allowedPdsEndpoints: ['x'],
      } as never,
      logger: { warn, info, error: vi.fn() } as never,
    }

    await expect(
      verifyEnrolled('did:plc:usagi', failedResolution),
    ).rejects.toBeInstanceOf(EnrollmentDeniedError)

    expect(warn).toHaveBeenCalledWith(
      { did: 'did:plc:usagi', reason: 'VerificationFailed' },
      'enrollment eligibility check failed',
    )
    expect(info).not.toHaveBeenCalled()
  })
})
