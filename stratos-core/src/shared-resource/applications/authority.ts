import {
  isPositiveSafeInteger,
  sameGrant,
  sameResource,
  type Actor,
  type Grant,
  type ResourceKey,
} from './types.js'

export type DelegatedAction = 'edit' | 'publish'

interface DelegationScope {
  representedDid: string
  resource: ResourceKey
  collection: string
  spaceUris: readonly string[]
  action: DelegatedAction
}

interface Validity {
  startsAtMs: number
  expiresAtMs: number
  revoked: boolean
}

export interface DelegationGrant extends Validity {
  grant: Grant
  issuerDid: string
  appId: string
  integrationId: string
  scope?: Partial<DelegationScope>
}

export interface OrganizationAdoption extends Validity {
  kind: 'adopted'
  integrationId: string
  organizationDid: string
  appId: string
  grant: Grant
}

export type IntegrationAuthority = { kind: 'personal' } | OrganizationAdoption

export interface DelegatedActionRequest extends Omit<
  DelegationScope,
  'action'
> {
  action: string
  actor: Actor
  grant: Grant
  issuerDid: string
  nowMs: number
}

export interface CurrentAuthorityScope extends Omit<
  DelegationScope,
  'spaceUris'
> {
  spaceUri: string
  grant: Grant
  issuerDid: string
  appId: string
  integrationId: string
  nowMs: number
  authority: { kind: 'personal' } | { kind: 'adopted'; organizationDid: string }
}

// The composer supplies current issuer or organizational authority from trusted state.
export type ReadCurrentAuthority = (
  scope: CurrentAuthorityScope,
) => boolean | undefined

function isCurrent(validity: Validity, nowMs: number): boolean {
  return (
    validity.revoked === false &&
    Number.isSafeInteger(validity.startsAtMs) &&
    Number.isSafeInteger(validity.expiresAtMs) &&
    validity.startsAtMs <= nowMs &&
    nowMs < validity.expiresAtMs
  )
}

function matchesScope(
  request: DelegatedActionRequest,
  scope: DelegationGrant['scope'],
): boolean {
  const { resource, representedDid } = request
  return (
    scope?.action === request.action &&
    scope.representedDid === representedDid &&
    resource.sharedDid === representedDid &&
    scope.resource !== undefined &&
    sameResource(scope.resource, resource) &&
    scope.collection === request.collection
  )
}

function matchRequestedSpaces(
  requested: readonly string[],
  scope: DelegationGrant['scope'],
): string[] | undefined {
  const allowed = scope?.spaceUris
  if (requested.length === 0 || allowed === undefined) return undefined

  const matched: string[] = []
  for (let index = 0; index < requested.length; index++) {
    if (!Object.hasOwn(requested, index)) return undefined
    const spaceUri = requested[index]
    if (typeof spaceUri !== 'string') return undefined
    const isGranted = allowed.some(
      (entry, index) => Object.hasOwn(allowed, index) && entry === spaceUri,
    )
    if (!isGranted) return undefined
    matched.push(spaceUri)
  }
  return matched
}

function getAuthority(
  integration: IntegrationAuthority,
  grant: DelegationGrant,
  nowMs: number,
): CurrentAuthorityScope['authority'] | undefined {
  if (integration.kind === 'personal') return { kind: 'personal' }
  if (
    integration.integrationId !== grant.integrationId ||
    integration.appId !== grant.appId ||
    !sameGrant(integration.grant, grant.grant) ||
    !isCurrent(integration, nowMs)
  )
    return undefined
  return { kind: 'adopted', organizationDid: integration.organizationDid }
}

export function allowsDelegatedAction(
  request: DelegatedActionRequest,
  grant: DelegationGrant | undefined,
  integration: IntegrationAuthority | undefined,
  readCurrentAuthority: ReadCurrentAuthority,
): boolean {
  const { actor, action, nowMs, spaceUris } = request
  if (
    actor.kind !== 'application' ||
    (action !== 'edit' && action !== 'publish') ||
    !Number.isSafeInteger(nowMs) ||
    grant === undefined ||
    integration === undefined ||
    !isCurrent(grant, nowMs) ||
    !isPositiveSafeInteger(grant.grant.generation)
  )
    return false

  const { scope, appId, issuerDid, integrationId } = grant
  if (
    appId !== actor.appId ||
    issuerDid !== request.issuerDid ||
    !sameGrant(grant.grant, request.grant) ||
    !matchesScope(request, scope)
  )
    return false

  const matchedSpaces = matchRequestedSpaces(spaceUris, scope)
  if (matchedSpaces === undefined) return false

  const authority = getAuthority(integration, grant, nowMs)
  if (authority === undefined) return false

  return matchedSpaces.every(
    (spaceUri) =>
      readCurrentAuthority({
        authority,
        appId,
        issuerDid,
        integrationId,
        grant: grant.grant,
        action,
        representedDid: request.representedDid,
        resource: request.resource,
        collection: request.collection,
        spaceUri,
        nowMs,
      }) === true,
  )
}
