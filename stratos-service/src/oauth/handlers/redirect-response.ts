import type express from 'express'
import type { Logger } from '@northskysocial/stratos-core'

export type EnrollmentRedirectErrorCode =
  | 'EnrollmentDenied'
  | 'AccessDenied'
  | 'InvalidScope'
  | 'InvalidState'
  | 'AuthorizationError'
  | 'CallbackError'

/**
 * Redirect the browser back to a verified caller target with a fixed failure
 * code, or return `false` so the caller can fall back to JSON.
 */
export function trySendFailureRedirect(deps: {
  res: express.Response
  redirectTo: string | undefined
  allowedSchemes: string[]
  errorCode: EnrollmentRedirectErrorCode
  logger: Logger | undefined
}): boolean {
  const { res, redirectTo, allowedSchemes, errorCode, logger } = deps
  if (!redirectTo) return false

  let url: URL
  try {
    url = new URL(redirectTo)
  } catch {
    logger?.warn({}, 'stored redirect is not a valid URL; answering with JSON')
    return false
  }

  if (!allowedSchemes.includes(url.protocol)) {
    logger?.warn(
      { origin: url.origin },
      'stored redirect uses a disallowed scheme; answering with JSON',
    )
    return false
  }

  url.searchParams.set('stratos_enrolled', 'false')
  url.searchParams.set('error', errorCode)
  url.searchParams.delete('stratos_enrollment')
  res.redirect(url.toString())
  return true
}
