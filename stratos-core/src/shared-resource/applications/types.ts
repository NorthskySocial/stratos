export interface ResourceKey {
  sharedDid: string
  resourceId: string
}

export interface Revision {
  token: string
  ordinal: number
}

export interface Placement {
  spaceUri: string
  placementUri: string
}

export interface Grant {
  grantId: string
  generation: number
}

export interface HumanActor {
  kind: 'human'
  did: string
  subjectId: string
}

export interface ApplicationActor {
  kind: 'application'
  appId: string
}

export interface ServiceActor {
  kind: 'service'
  did: string
}

export type Actor = HumanActor | ApplicationActor | ServiceActor

export function isPositiveSafeInteger(value: number): boolean {
  return Number.isSafeInteger(value) && value > 0
}

export function sameResource(left: ResourceKey, right: ResourceKey): boolean {
  return (
    left.sharedDid === right.sharedDid && left.resourceId === right.resourceId
  )
}

export function sameGrant(left: Grant, right: Grant): boolean {
  return left.grantId === right.grantId && left.generation === right.generation
}
