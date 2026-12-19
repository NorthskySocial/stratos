import type express from 'express'
import type { Logger } from '@northskysocial/stratos-core'

export type EnrollmentRedirectErrorCode =
  | 'EnrollmentDenied'
  | 'AccessDenied'
  | 'InvalidScope'
  | 'InvalidState'
  | 'AuthorizationError'
  | 'CallbackError'

export interface FailureRedirectDeps {
  res: express.Response
  redirectTo: string | undefined
  allowedSchemes: string[]
  errorCode: EnrollmentRedirectErrorCode
  logger: Logger | undefined
}

/**
 * Parse a stored redirect target and enforce its scheme before redirecting, or
 * return `undefined` so the caller can fall back to JSON.
 */
export function parseAllowedRedirectUrl(
  redirectTo: string | null | undefined,
  allowedSchemes: string[],
  logger: Logger | undefined,
): URL | undefined {
  if (!redirectTo) return undefined

  let url: URL
  try {
    url = new URL(redirectTo)
  } catch {
    logger?.warn({}, 'stored redirect is not a valid URL; answering with JSON')
    return undefined
  }

  if (!allowedSchemes.includes(url.protocol)) {
    logger?.warn(
      { origin: url.origin },
      'stored redirect uses a disallowed scheme; answering with JSON',
    )
    return undefined
  }

  return url
}

/**
 * Redirect the browser back to a verified caller target with a fixed failure
 * code, or return `false` so the caller can fall back to JSON.
 */
export function trySendFailureRedirect(deps: FailureRedirectDeps): boolean {
  const { res, redirectTo, allowedSchemes, errorCode, logger } = deps
  const url = parseAllowedRedirectUrl(redirectTo, allowedSchemes, logger)
  if (!url) return false

  url.searchParams.set('stratos_enrolled', 'false')
  url.searchParams.set('error', errorCode)
  url.searchParams.delete('stratos_enrollment')
  res.redirect(url.toString())
  return true
}
