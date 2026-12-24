---
title: Shared resources (ADR 001)
audience: Stratos maintainers and reviewers
decisionType: Internal design for accepted conceptual decisions
status: Offline and partial
---

## Design status

The accepted decisions are in Stratos ADR 001, an internal document that is not
public. They are conceptual decisions. This page describes an offline model of
them.

The model has six parts, called lanes. Each lane is a directory in
`stratos-core/src/shared-resource/`: 001 `identity/`, 002 `groups/`, 003
`keepers/`, 004 `publication/`, 005 `lifecycle/` and 006 `applications/`.

The model is `stratos-core/src/shared-resource/workflow.ts`. It is an internal
entry that tests use. It has no HTTP endpoint, storage, Lexicon or package export.
It does not host shared resources, and no host has enforced its rules. Existing
boundaries, enrollments, custody and records are unchanged.

`startWorkflow` admits one seed and takes one environment. After that, only the
operations in `workflowOperations` change state. Each operation takes the state,
an authenticated actor and a plain-data request. A refusal returns the identical
state.

The environment supplies the clock, space grant decisions, delivery outcomes,
recovery evidence and host handover evidence. The workflow parses each answer. A
request never carries a current time, a boolean right or an executed marker.

### Where each decision comes from

| Operation                                   | Authority                                                                                                                                                                 |
| ------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Grant or withdraw space access              | The space authority port, for the authenticated actor. Lane 002 applies it.                                                                                               |
| Invite, revoke, accept, change roles, leave | Lane 002.                                                                                                                                                                 |
| Share                                       | An audience path in the target space, and authority over the resource: an audience path where it is placed. A resource with no placement takes its seeded initial sharer. |
| Unshare                                     | An audience path in the space of an active placement.                                                                                                                     |
| Review an audience and save an edit         | Edit authority in every active audience space, and at least one active audience.                                                                                          |
| Deliver                                     | A current publish path, or a delegated publish action, for the key space and for a space with an active placement.                                                        |
| Delivery status                             | A manager or publisher path in that space, while the resource is served.                                                                                                  |
| Propose, approve, accept, cancel            | Lane 003.                                                                                                                                                                 |
| Execute, move host, assess succession       | A lane 003 direct keeper. Repository deletion also needs that keeper's retention review.                                                                                  |
| Recover a keeper                            | Lane 003 with verified evidence from the environment.                                                                                                                     |
| Archive and restore                         | A lane 002 manager role in a space where the resource has an active placement.                                                                                            |
| Delete a resource                           | A lane 003 direct keeper with a recorded retention review.                                                                                                                |
| Delete a repository                         | The executed lane 003 decision, applied by lane 005.                                                                                                                      |
| Fork                                        | The fork fixture facts of the seed, and a lane 001 read of the source.                                                                                                    |
| Replay a backup                             | A service actor. The result depends only on current tombstones and lifecycle.                                                                                             |
| Delegated action, personal                  | Lane 006, and the issuer's own lane 002 path for that action and space now.                                                                                               |
| Delegated action, adopted                   | Lane 006, and a current adoption whose organization DID is the resource's shared DID.                                                                                     |
| Audit read                                  | Keeper: direct keeper. Space or resource manager: a lane 002 manager role.                                                                                                |

Archive and restore, and the audit read of a space or resource manager, count
group grants only. They use `managesSpace`, which asks for a manager role through
a group membership, so a direct `manager` grant to a person does not satisfy
them. Delivery status, share and unshare use an audience path instead, and a
direct `manager` grant still gives one.

### Which scenario carries each cross-lane rule

| Rule                                              | Scenarios | Evidence                                                                                 |
| ------------------------------------------------- | --------- | ---------------------------------------------------------------------------------------- |
| No read without a current grant                   | (a), (c)  | An uninvited, unaccepted or withdrawn reader gets the missing answer.                    |
| No read without an eligible lifecycle             | (e), (f)  | Resource and repository deletion give the missing answer to every reader.                |
| No publication fact without a successful delivery | (c), (g)  | A failed, pending or discarded delivery adds no confirmed fact. A fork starts with none. |
| Stale work cannot reopen serving or publication   | (c), (e)  | An old grant generation is discarded. A backup replay yields nothing after deletion.     |

The model test runs 200 sequences with a fixed seed. After each step it parses
each lane state, checks each identity and compares refused states by reference.

### What was checked

- Seam schema field tables and seed admission.
- Operation tests, scenario tests (a) to (i), state checks and the model test.
- Type checking, lint, format and a scoped mutation run of `workflow.ts` and
  `schema.ts`.

These checks use fixtures and fake evidence. They prove nothing about a host, a
network, a signature or a stored database.

### What would enable adoption

1. The owner settles the decisions below.
2. A protocol contract defines identity bindings, record layout and history
   storage.
3. A host shows that it enforces revision grants on direct reads, history,
   attachments and previews.
4. Durable storage gives the same serialization that the in-memory state gives.
5. A separate plan approves a pilot.

## ADR acceptance scenarios

Each row of the ADR table "Acceptance scenarios" has one row here.

- **(i)** an offline assertion, named by file and test.
- **(ii)** an existing runtime fact with independent evidence.
- **(iii)** an open contract or owner decision.

No row is class (ii). The current service enforces boundaries, not shared
resources, so we cite no runtime behaviour. An offline assertion does not close an
open runtime gate.

Files: W `shared-resource-workflow.test.ts`; I, G, K, P, L, A are the identity,
groups, keepers, publication, lifecycle and applications tests with the same
prefix.

| Area                       | Scenario                                                        | Class  | Offline assertion (i)                                                                                                                                                                                                                                                    | Open contract (iii)                                                                  |
| -------------------------- | --------------------------------------------------------------- | ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------ |
| Representation             | A contributor leaves                                            | i      | W: keeps the contributions of a contributor who leaves                                                                                                                                                                                                                   | none                                                                                 |
| Identity                   | The same DID changes hosts                                      | i, iii | W: moves the host of one DID and keeps identities and revisions                                                                                                                                                                                                          | Host handover contract                                                               |
| Identity proof             | An unrelated record copies an identifier                        | i, iii | I: requires a private binding even with accepted lineage, cached content and a checkpoint                                                                                                                                                                                | Cryptographic identity binding                                                       |
| Reconstruction             | The derived index is lost                                       | i, iii | I: rebuilds reader and exact-history decisions from private facts before and after withdrawal                                                                                                                                                                            | Authority layout and private reconstruction                                          |
| Placement                  | A revision appears in two spaces                                | i, iii | I: joins two placements to one lineage and separates equal IDs across DIDs                                                                                                                                                                                               | Native record encoding                                                               |
| Resolution                 | An authorized placement lags behind a private one               | i      | W: shows each reader only the authorized published state                                                                                                                                                                                                                 | none                                                                                 |
| Exact reference            | A caller knows the resource and revision                        | i, iii | W: shows each reader only the authorized published state; W: answers %s like a missing key and changes nothing                                                                                                                                                           | Who may share a resource                                                             |
| Roles                      | A contributor tries to expand audiences                         | i      | W: lets the contributor edit but not expand audiences                                                                                                                                                                                                                    | none                                                                                 |
| Role separation            | A keeper or operator lacks a read grant                         | i      | W: approves without any content right                                                                                                                                                                                                                                    | none                                                                                 |
| Group reuse                | A group receives grants across spaces                           | i      | G: preserves overlapping paths and scopes a reused group to each space                                                                                                                                                                                                   | none                                                                                 |
| Deferred groups            | A nested or external group claims membership                    | iii    | none                                                                                                                                                                                                                                                                     | Nested and external group provenance                                                 |
| Invitation                 | Recipient has not accepted                                      | i      | W: grants nothing before acceptance and refuses a changed preview                                                                                                                                                                                                        | none                                                                                 |
| Invitation race            | Invitation expires, is revoked, or loses inviter authority      | i      | W: refuses an expired invitation by the environment clock; W: issues, revokes and refuses a revoked invitation; W: does not activate an invitation after the inviter loses authority                                                                                     | none                                                                                 |
| Invitation meaning         | Permissions changed after preview                               | i      | W: grants nothing before acceptance and refuses a changed preview                                                                                                                                                                                                        | none                                                                                 |
| Membership change          | Existing permissions change materially                          | i, iii | W: changes roles, notifies and refuses what changes nothing                                                                                                                                                                                                              | Material-change threshold and delivery                                               |
| Keeper proposal            | Proposer tries to count twice                                   | i      | W: counts neither a replay nor a second DID of one human                                                                                                                                                                                                                 | none                                                                                 |
| Keeper appointment         | Incoming keeper accepts                                         | i      | K: records appointment acceptance and two approvals before executing exactly once; W: records no approval for an acceptance or a cancellation                                                                                                                            | none                                                                                 |
| Keeper validity            | An approver is removed before execution                         | i      | K: checks current direct appointments and governance version at execution                                                                                                                                                                                                | none                                                                                 |
| Keeper execution           | Proposal expires, is cancelled, changes context, or is replayed | i, iii | K: rejects invalid times and expires at equality; K: allows the current proposer to cancel and prevents reuse of the proposal ID; K: binds each operation to proposal ID, repository, version, action and target; W: applies a consumed repository deletion to every key | Execute-once persistence                                                             |
| Bootstrap                  | One keeper attempts transfer or repository deletion             | i      | W: denies a lone keeper a transfer or a repository deletion                                                                                                                                                                                                              | none                                                                                 |
| Recovery                   | Enabled operator fallback is used                               | i, iii | K: requires operator assistance to be enabled for this mandate; W: restores a named keeper from verified evidence only                                                                                                                                                   | Evidence validation; recovery reason vocabulary differs between governance and audit |
| Recovery limits            | Recovery attempts deletion or silent keeper removal             | i      | K: restores only the named keeper and emits scoped audit and notification effects                                                                                                                                                                                        | none                                                                                 |
| Concurrent edits           | Two saves use the same expected revision                        | i      | W: keeps one lineage with %s                                                                                                                                                                                                                                             | none                                                                                 |
| Audience race              | Audiences change during editing                                 | i      | W: requires a new review when the audience changes during editing                                                                                                                                                                                                        | none                                                                                 |
| Contributor privacy        | Contributor cannot review sufficient audience information       | i, iii | W: needs edit authority in every active audience space                                                                                                                                                                                                                   | Sufficient privacy-safe disclosure                                                   |
| Partial publication        | One placement succeeds and another fails                        | i      | W: shows a manager only the scoped delivery status                                                                                                                                                                                                                       | none                                                                                 |
| Retry                      | Failed publication is retried                                   | i      | W: retries under the original generation without a second edit                                                                                                                                                                                                           | none                                                                                 |
| Grant replacement          | Audience is removed and readded                                 | i      | W: cancels old jobs when a placement is withdrawn and shared again                                                                                                                                                                                                       | none                                                                                 |
| Share race                 | Share and edit occur concurrently                               | i, iii | P: starts a share at the head in either share versus save order; P: serializes unshare and completion and discards late retries after re-add                                                                                                                             | Durable serialization across restart                                                 |
| New audience               | Sharing starts after several revisions                          | i      | W: cancels old jobs when a placement is withdrawn and shared again                                                                                                                                                                                                       | none                                                                                 |
| Existing history           | Grant remains active                                            | i, iii | W: keeps each published revision readable while its grant is active                                                                                                                                                                                                      | Native history storage                                                               |
| History withdrawal         | Grant is withdrawn                                              | i, iii | W: cancels old jobs when a placement is withdrawn and shared again; I: keeps exact history readable through another current grant after withdrawal                                                                                                                       | Native history withdrawal                                                            |
| Native enforcement         | Caller reads the host directly                                  | iii    | none                                                                                                                                                                                                                                                                     | Host enforcement of revision grants                                                  |
| Attachments                | Preview requested without revision access                       | i, iii | W: serves attachments and previews of an authorized revision                                                                                                                                                                                                             | Native media and cache enforcement                                                   |
| Links                      | Readable resource links to private data                         | i      | W: gives one generic warning for an unavailable link; I: checks linked resources independently and returns the same unavailable result                                                                                                                                   | none                                                                                 |
| Deduplication              | Two resources use identical bytes                               | i, iii | W: keeps equal content in separate resources                                                                                                                                                                                                                             | Retention check before byte deletion                                                 |
| Discovery                  | Visitor sees a public group profile                             | i      | G: keeps whole outsider views identical when a private list gains a hidden member; W: shows only the opted-in view of a listed group                                                                                                                                     | none                                                                                 |
| Membership privacy         | One member opts into public visibility                          | i, iii | G: reveals only members who opt in when the group makes membership public                                                                                                                                                                                                | The opt-in operation                                                                 |
| Missing state              | Unauthorized caller probes a resource                           | i, iii | W: serves a confirmed revision to a current reader only; W: answers %s like a missing key and changes nothing; W: answers a departure like a world without the resource                                                                                                  | Errors, caches and side channels of a host                                           |
| Departure                  | One membership is removed                                       | i      | W: keeps the contributions of a contributor who leaves; L: preserves the same entitlement and grant in another space on departure                                                                                                                                        | none                                                                                 |
| Archive                    | Manager archives and restores                                   | i      | W: restores activity without restoring a withdrawn audience; W: keeps authorized reads and freezes activity while archived                                                                                                                                               | none                                                                                 |
| Resource deletion          | Authorized keeper deletes one resource                          | i, iii | W: deletes only for a keeper who reviewed the current retention                                                                                                                                                                                                          | Permission representation                                                            |
| Repository deletion        | One keeper proposes deletion                                    | i      | W: applies a consumed repository deletion to every key; W: denies a lone keeper a transfer or a repository deletion                                                                                                                                                      | none                                                                                 |
| Cleanup                    | Deletion accepted while cleanup is pending                      | i, iii | W: denies serving after deletion and resurrects nothing                                                                                                                                                                                                                  | Cleanup execution and tracking operations                                            |
| Backup restore             | Backup contains deleted data                                    | i, iii | W: denies serving after deletion and resurrects nothing                                                                                                                                                                                                                  | Backup operations                                                                    |
| Retention                  | Mandatory retention restricts cleanup                           | i, iii | W: deletes only for a keeper who reviewed the current retention                                                                                                                                                                                                          | Schedules and obligations                                                            |
| Privacy request            | Departing person requests personal-data deletion                | i, iii | W: records a privacy request without any membership change                                                                                                                                                                                                               | Handling of the request                                                              |
| Foreign copies             | Content exists on foreign hosts or was downloaded               | i, iii | L: denies the deleted key while reporting pending, failed and retained cleanup separately                                                                                                                                                                                | Foreign-host cleanup reporting                                                       |
| Fork authority             | Reader lacks fork permission or destination authority           | i, iii | W: refuses a fork by %s; W: refuses a fork with %s                                                                                                                                                                                                                       | Source of fork authority                                                             |
| Fork contents              | Fork selects one revision                                       | i, iii | W: forks one authorized revision into an independent resource; L: forks the pinned older revision with independent identity and only authorized attachments                                                                                                              | Attachments of a forked head                                                         |
| Fork independence          | Original grant is withdrawn                                     | i      | W: forks one authorized revision into an independent resource; W: names the source only through an explicit choice                                                                                                                                                       | none                                                                                 |
| Successor                  | Resource moves to another DID                                   | i, iii | L: keeps a different DID gated and preserves the original pin even with complete evidence; W: reads an exact pin with a successor present                                                                                                                                | Acceptance, approvals, grant review and continuity proof                             |
| Pinned state               | A successor exists                                              | i      | W: reads an exact pin with a successor present                                                                                                                                                                                                                           | none                                                                                 |
| Adoption                   | Existing records have equal hashes                              | i, iii | W: keeps equal content in separate resources                                                                                                                                                                                                                             | Explicit adoption mapping                                                            |
| Delegation                 | Application may publish but not share                           | i      | W: gives an application no audience or keeper authority                                                                                                                                                                                                                  | none                                                                                 |
| Personal application       | Issuer loses relevant authority                                 | i      | W: stops a personal delegation when the issuer loses the right                                                                                                                                                                                                           | none                                                                                 |
| Organizational application | Original individual departs                                     | i, iii | W: stops with the issuer, but keeps an adopted integration                                                                                                                                                                                                               | Adoption and revocation contract                                                     |
| Application governance     | Application submits keeper or recovery approval                 | i      | W: gives an application no audience or keeper authority                                                                                                                                                                                                                  | none                                                                                 |
| Attribution                | Application acts for a shared DID                               | i      | W: keeps actor, issuer and represented DID apart through a retry                                                                                                                                                                                                         | none                                                                                 |
| Audit privacy              | Keeper reads governance history                                 | i, iii | W: limits each reader to the current scopes; W: approves without any content right                                                                                                                                                                                       | Audit retention and representation                                                   |

## Owner decisions

We list these decisions. We do not settle them for production.

### Assumptions that need confirmation

- **Human subject (assumption).** The model counts people by `subjectId`, and
  fixtures supply it. We have no evidence source for it. Two DIDs of one subject
  count once.
- **Keeper floor (assumption).** After bootstrap, lane 003 defers a removal that
  would leave no two distinct humans. The minimum keeper count is open.

### Open decisions

- Two active generations of one grant ID.
- Who creates a group and its first manager.
- How a member opts in to public visibility.
- The evidence source for the human subject of a keeper.
- The keeper floor.
- Who may fork, and who reserves a fork destination.
- Who may share a resource into a further space, and who makes the first share,
  including the first share of a fork.
- Who creates a resource and its lifecycle.
- Whether one shared DID can hold more than one repository.
- The adoption and revocation contract for an organizational integration.
- How a later revision or a fork gains attachments.
- Who may restore an archived resource that has no active placement.
- Where a resource manager's audit read scope comes from. The model uses a lane
  002 manager role in a space with an active placement.
- Who accepts a cross-DID succession. No lane creates an acceptance, so the model
  reports the unmet requirements and never proceeds.

### Decided for the offline model, not by the ADR

| Open question                                   | Model decision                                                                                       | Plain reason                                                   |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| Who may create or withdraw a space grant        | A space authority port decides for each actor.                                                       | A seeded role must not activate itself.                        |
| Where external evidence comes from              | One environment object, parsed on each call.                                                         | A request must not assert a time, a right or an execution.     |
| What privacy-safe audience review is sufficient | The editor needs edit authority in every active audience space.                                      | The review then discloses nothing hidden.                      |
| A contributor in only some audiences            | Cannot edit.                                                                                         | The same fail-closed rule.                                     |
| A resource with no placement                    | Cannot be edited.                                                                                    | No space supplies edit authority.                              |
| Who may unshare                                 | The same path that may share.                                                                        | Audience change is one scoped responsibility.                  |
| Who may share into a further space              | A holder of audience paths in both the target space and a space with an active placement.            | A target space alone must not grant authority over a resource. |
| Who makes the first share, including of a fork  | The seeded initial sharer, with an audience path in the target space. The fact gives no other right. | No lane names one, and a fork derives no right.                |
| Who may execute, move a host or ask succession  | A direct keeper of the repository.                                                                   | Only keepers govern the shared identity.                       |
| Who may trigger a backup restore                | A service actor. It gains no right.                                                                  | Restore is an operator action.                                 |
| How a review is trusted                         | The workflow records what it showed. A changed subject or version makes the record stale.            | A caller cannot assert a review.                               |
| When fork source attribution is visible         | When the actor can read the selected revision now. The caller still chooses public or private.       | A current reader already knows the source.                     |
| Recovery reason vocabulary                      | Audit `quorum-unavailable` without two distinct keepers before restore, else `keeper-unavailable`.   | The lane 003 reason stays in the workflow recovery record.     |

### Open contract found here

The recovery reason vocabulary differs between governance and audit. Lane 003
records `access-lost` or `identity-compromised`. Lane 006 accepts
`keeper-unavailable` or `quorum-unavailable`.

## Recorded limits

- An edit carries no attachments, so only an initial head has them.
- A forked head has no attachments. The fork result lists the copied attachment
  IDs.
- No operation records cleanup. Cleanup stays pending.
- The audit lane needs a resource for a grant change. A space grant with no
  active placement in that space adds no audit fact. The workflow still records
  the actor and the change.
- A departure, an appointment acceptance, a cancellation and a non-deletion
  execution add no audit fact. The model records none for them.
- `consumeAccessChange` needs an access change. The workflow calls it for a
  departure and an unshare. Archive restore takes its grant snapshot from the
  publication state.
- Every role change creates a notice. The notice threshold is open.
- The model does not check the author DID of a placement URI. Two resources can
  name one placement URI.
- A DID with two known subjects supplies no issuer identity for a delegation.
- A forked resource keeps private provenance in the workflow record.
- A service actor that replays a backup learns whether a key has a lifecycle
  and no deletion. This includes a reserved fork destination. We accept it,
  because the service actor is the operator and an operator already holds the
  data.
- After every placement is withdrawn, only the initial sharer can share the
  resource again.
- A manager of a further audience space gains archive and restore over the
  resource, and unshare of the placement in that space.
- A departure and an unshare return no read path. A caller learns what remains
  readable by reading.
- A host change returns no pin, because a keeper holds no content right.
- A deleted resource is missing to audience review and delivery status. A holder
  of current authority in its space can still unshare it. Other changes get a
  refusal reason such as `frozen`.
- A used operation ID gets `duplicate-operation` before the authority check.
- An archived or deleted resource keeps its audit facts and audit scopes.

## Seam schema coverage

The seam is `stratos-core/src/shared-resource/schema.ts`. The workflow parses a
value there before the value reaches a lane. The source decisions are in Stratos
ADR 001.

### How to read the tables

- A schema name without a prefix is exported by `schema.ts`.
- `groups.` marks a schema that lane 002 exports from `groups/types.ts`.
- `?` marks an optional field.
- A schema keeps declared fields and drops the rest.
- Identifiers are non-empty strings. Content, names and obligations are free text.
- Ordinals, generations and versions are positive safe integers, but a retention policy version is an identifier.
- Instants are safe integers.
- The type checks at the end of `schema.ts` compare each schema with its lane type.
- Lane 002 types come from the lane schemas, so they cannot drift.

### Rules that are stricter than a lane type

| Schema                            | Rule                                                        | Reason                                       |
| --------------------------------- | ----------------------------------------------------------- | -------------------------------------------- |
| `placementSchema`                 | `spaceUri` is the space of `placementUri`.                  | A placement is in exactly one space.         |
| `attributionSchema`               | `issuerDid` is present only for an application actor.       | Only a delegated action has an issuer.       |
| `editAuthoritySchema`             | `representedDid` is the resource `sharedDid`.               | Lane 004 does not compare them.              |
| `delegatedActionRequestSchema`    | The actor is an application. The action is edit or publish. | Lane 006 denies every other request.         |
| `auditInputSchema`                | `representedDid` is the resource `sharedDid`.               | `createAuditFact` throws otherwise.          |
| `auditFactSchema`                 | The same rule applies to stored facts.                      | Stored facts come from `createAuditFact`.    |
| `auditInputSchema` `attempt`      | A positive safe integer.                                    | An attempt counts from one.                  |
| `keeperGovernanceSchema` lifetime | `maxProposalLifetimeMs` is a positive safe integer.         | Lane 003 denies every proposal otherwise.    |
| Fork source and destination       | A key that may be `undefined` may be absent.                | JSON drops a key whose value is `undefined`. |

`attributionSchema` is a plain union. Its discriminator is `actor.kind`.

### Shared fields

| Field             | Contents                                     | Schema                       |
| ----------------- | -------------------------------------------- | ---------------------------- |
| `resource`        | `sharedDid`, `resourceId`                    | `resourceKeySchema`          |
| `revision`        | `token`, `ordinal`                           | `revisionSchema`             |
| `placement`       | `spaceUri`, `placementUri`                   | `placementSchema`            |
| `grant`           | `grantId`, `generation`                      | `grantSchema`                |
| `confirmed`       | `resource`, `revision`, `placement`, `grant` | `confirmedPublicationSchema` |
| `actor`           | human, application or service                | `actorSchema`                |
| `attribution`     | `actor`, `representedDid`, `issuerDid?`      | `attributionSchema`          |
| `audienceVersion` | positive safe integer                        | `audienceVersionSchema`      |
| `nowMs`           | instant                                      | `instantSchema`              |
| `expiresAtMs`     | instant                                      | `instantSchema`              |
| `lifecycle`       | `serving`, `editing`, `publication`          | `lifecycleSchema`            |

### Lane types

| Lane | Type                           | Fields                                                                                                                                  | Schema                                     |
| ---- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 001  | `ResourceKey`                  | `sharedDid`, `resourceId`                                                                                                               | `resourceKeySchema`                        |
| 001  | `RevisionIdentity`             | `token`, `ordinal`                                                                                                                      | `revisionSchema`                           |
| 001  | `RevisionReference`            | `resource`, `revision`                                                                                                                  | `revisionReferenceSchema`                  |
| 001  | `Placement`                    | `spaceUri`, `placementUri`                                                                                                              | `placementSchema`                          |
| 001  | `GrantIdentity`                | `grantId`, `generation`                                                                                                                 | `grantSchema`                              |
| 001  | `PlacementGrant`               | `placement`, `grant`                                                                                                                    | `audienceGrantSchema`                      |
| 001  | `ConfirmedPublication`         | `resource`, `revision`, `placement`, `grant`                                                                                            | `confirmedPublicationSchema`               |
| 001  | `Attachment`                   | `reference`, `content`, `preview?`                                                                                                      | `attachmentSchema`                         |
| 001  | `ContentCandidate`             | `resource`, `revision`, `placement`, `grant`, `body`, `attachments`                                                                     | `contentCandidateSchema`                   |
| 001  | `PublicationFacts`             | `accepted`, `confirmed`                                                                                                                 | `publicationFactsSchema`                   |
| 001  | `LifecycleDecision`            | `serving`, `editing`, `publication`                                                                                                     | `lifecycleSchema`                          |
| 002  | `HumanActor`                   | `kind`, `did`, `subjectId`                                                                                                              | `groups.humanActorSchema`                  |
| 002  | `Actor`                        | human; `kind`, `appId`; or `kind`, `did`                                                                                                | `actorSchema` (`groups.actorSchema`)       |
| 002  | `GroupId`                      | branded identifier                                                                                                                      | `groups.groupIdSchema`                     |
| 002  | `GrantRef`                     | `grantId`, `generation`                                                                                                                 | `grantSchema` (`groups.grantRefSchema`)    |
| 002  | `Role`                         | reader, contributor, publisher, manager                                                                                                 | `groups.roleSchema`                        |
| 002  | `Action`                       | read, contribute, publish, expand-audience, manage-membership                                                                           | `groups.actionSchema`                      |
| 002  | `ScopedRole`                   | `spaceUri`, `role`                                                                                                                      | `groups.scopedRoleSchema`                  |
| 002  | `GroupProfile`                 | `groupId`, `name`, `listed`, `membershipVisibility`, `meaningVersion`                                                                   | `groups.profileSchema`                     |
| 002  | `GroupMembership`              | `groupId`, `member`, `roles`, `publicOptIn`                                                                                             | `groups.membershipSchema`                  |
| 002  | `DirectGrant`                  | `kind`, `grant`, `spaceUri`, `roles`, `grantee`                                                                                         | `groups.directGrantSchema`                 |
| 002  | `GroupGrant`                   | `kind`, `grant`, `spaceUri`, `roles`, `groupId`                                                                                         | `groups.groupGrantSchema`                  |
| 002  | `SpaceEntitlement`             | direct or group                                                                                                                         | `groups.entitlementSchema`                 |
| 002  | `GroupState`                   | `groups`, `memberships`, `activeGrants`                                                                                                 | `groups.groupStateSchema`                  |
| 002  | `InvitationOffer`              | `invitationId`, `recipientDid`, `groupId`, `permissions`, `expiresAtMs`                                                                 | `groups.invitationOfferSchema`             |
| 002  | `Invitation`                   | offer fields, `inviter`, `status`                                                                                                       | `groups.invitationSchema`                  |
| 002  | `InvitationState`              | `groups`, `invitations`                                                                                                                 | `groups.invitationStateSchema`             |
| 002  | `ReviewedPermission`           | `spaceUri`, `role`, `grants`                                                                                                            | `groups.reviewedPermissionSchema`          |
| 002  | `InvitationPreview`            | `invitationId`, `inviterDid`, `recipientDid`, `groupId`, `groupName`, `meaningVersion`, `expiresAtMs`, `permissions`                    | `groups.previewSchema`                     |
| 002  | `AccessPath`                   | `kind`, `grant`, `groupId` for a group path                                                                                             | `groups.accessPathSchema`                  |
| 002  | `MembershipNotice`             | `groupId`, `recipientDid`, `spaceUri`, `kind`                                                                                           | `groups.membershipNoticeSchema`            |
| 002  | `GroupView`                    | `profile` (`groupId`, `name`), `memberDids`                                                                                             | `groups.groupViewSchema`                   |
| 002  | `EntitlementChange`            | `kind`, `state`, `intents`                                                                                                              | `groups.entitlementChangeSchema`           |
| 002  | `RoleChangeResult`             | `kind`, `state`, `intents`                                                                                                              | `groups.roleChangeResultSchema`            |
| 002  | `InvitationChange`             | `kind`, `state`                                                                                                                         | `groups.invitationChangeSchema`            |
| 002  | `Acceptance`                   | `kind`, `state`, `intents`, `preview` for a new review                                                                                  | `groups.acceptanceSchema`                  |
| 002  | `RoleChange`                   | `groupId`, `member`, `spaceUri`, `previous`, `next`                                                                                     | `groups.roleChangeSchema`                  |
| 003  | `HumanActor`                   | `kind`, `did`, `subjectId`                                                                                                              | `groups.humanActorSchema`                  |
| 003  | `GovernanceActor`              | human, application or service                                                                                                           | `actorSchema`                              |
| 003  | `RepositoryScope`              | `sharedDid`, `repositoryDid`                                                                                                            | `repositoryScopeSchema`                    |
| 003  | `CriticalAction`               | `kind`; `targetDid` except for delete-repository                                                                                        | `criticalActionSchema`                     |
| 003  | `ProposalIntent`               | `proposalId`, `repository`, `governanceVersion`, `action`                                                                               | `proposalIntentSchema`                     |
| 003  | `KeeperProposal`               | `intent`, `expiresAtMs`, `proposer`, `approver?`, `acceptance?`, `status`                                                               | `keeperProposalSchema`                     |
| 003  | `RecoveryMandate`              | `mandateId`, `keeper`, `operatorAssistance`                                                                                             | `recoveryMandateSchema`                    |
| 003  | `KeeperGovernance`             | `repository`, `governanceVersion`, `phase`, `maxProposalLifetimeMs`, `directKeepers`, `proposals`, `recoveryMandates`                   | `keeperGovernanceSchema`                   |
| 003  | `RecoveryRequest`              | `operationId`, `repository`, `targetDid`, `reason?`                                                                                     | `recoveryRequestSchema`                    |
| 003  | `VerifiedRecoveryEvidence`     | `kind`, `mandateId`, `repository`, `governanceVersion`, `targetDid`, `presenter`                                                        | `recoveryEvidenceSchema`                   |
| 003  | `GovernanceEvent`              | `kind`, `intent`                                                                                                                        | `governanceEventSchema`                    |
| 003  | `CompletedGovernanceDecision`  | `kind`, `intent`                                                                                                                        | `governanceDecisionSchema`                 |
| 003  | `KeeperRestoration`            | `audit` (`kind`, `operationId`, `repository`, `method`, `reason`), `notification` (`kind`, `operationId`, `repository`, `recipientDid`) | `keeperRestorationSchema`                  |
| 004  | `ResourceKey`                  | `sharedDid`, `resourceId`                                                                                                               | `resourceKeySchema`                        |
| 004  | `Revision`                     | `token`, `ordinal`                                                                                                                      | `revisionSchema`                           |
| 004  | `Placement`                    | `spaceUri`, `placementUri`                                                                                                              | `placementSchema`                          |
| 004  | `Grant`                        | `grantId`, `generation`                                                                                                                 | `grantSchema`                              |
| 004  | `AudienceGrant`                | `placement`, `grant`                                                                                                                    | `audienceGrantSchema`                      |
| 004  | `ConfirmedPublication`         | `resource`, `revision`, `placement`, `grant`                                                                                            | `confirmedPublicationSchema`               |
| 004  | `Actor`                        | human, application or service                                                                                                           | `actorSchema`                              |
| 004  | `Attribution`                  | `representedDid`, `actor`, `issuerDid?`                                                                                                 | `attributionSchema`                        |
| 004  | `LifecycleDecision`            | `resource`, `serving`, `editing`, `publication`                                                                                         | `boundLifecycleSchema`                     |
| 004  | `EditAuthority`                | `resource`, `attribution`                                                                                                               | `editAuthoritySchema`                      |
| 004  | `AudienceReview`               | `resource`, `attribution`, `audienceVersion`, `reviewed`                                                                                | `audienceReviewSchema`                     |
| 004  | `EditDecisions`                | `authority?`, `lifecycle?`, `review?`                                                                                                   | `editDecisionsSchema`                      |
| 004  | `PlacementAuthority`           | `resource`, `placement`, `operation`                                                                                                    | `placementAuthoritySchema`                 |
| 004  | `EditDraft`                    | `expectedHead`, `audienceVersion`, `token`, `content`                                                                                   | `editDraftSchema`                          |
| 004  | `AcceptedRevision`             | `revision`, `content`                                                                                                                   | `acceptedRevisionSchema`                   |
| 004  | `EditEvent`                    | `resource`, `revision`, `attribution`                                                                                                   | `editEventSchema`                          |
| 004  | `DeliveryKey`                  | `resource`, `revision`, `placement`, `grant`                                                                                            | `deliveryKeySchema`                        |
| 004  | `DeliveryStatus`               | pending, successful, failed                                                                                                             | `deliveryStatusSchema`                     |
| 004  | `DeliveryIntent`               | `key`, `status`                                                                                                                         | `deliveryIntentSchema`                     |
| 004  | `PublicationState`             | `resource`, `audienceVersion`, `audience`, `head`, `revisions`, `edits`, `intents`, `confirmed`                                         | `publicationStateSchema`                   |
| 005  | `ResourceKey`                  | `sharedDid`, `resourceId`                                                                                                               | `resourceKeySchema`                        |
| 005  | `Revision`                     | `token`, `ordinal`                                                                                                                      | `revisionSchema`                           |
| 005  | `Grant`                        | `grantId`, `generation`                                                                                                                 | `grantSchema`                              |
| 005  | `LifecyclePolicy`              | `serving`, `editing`, `publication`                                                                                                     | `lifecycleSchema`                          |
| 005  | `ResourceLifecycle`            | `resource`, `status`                                                                                                                    | `resourceLifecycleSchema`                  |
| 005  | `ScopedPermission` archive     | `resource`, `action`                                                                                                                    | `archivePermissionSchema`                  |
| 005  | `ScopedPermission` delete      | `resource`, `action`                                                                                                                    | `deletePermissionSchema`                   |
| 005  | `ScopedPermission` fork        | `resource`, `action`                                                                                                                    | `forkPermissionSchema`                     |
| 005  | `ScopedPermission` create      | `resource`, `action`                                                                                                                    | `createForkPermissionSchema`               |
| 005  | `GrantSnapshot`                | `resource`, `audienceVersion`, `grants`                                                                                                 | `grantSnapshotSchema`                      |
| 005  | `MemberReadPath`               | `resource`, `subjectId`, `spaceUri`, `entitlementId`, `grant`                                                                           | `memberReadPathSchema`                     |
| 005  | `AccessChange`                 | `kind`; `withdrawnPath`, or `resource` and `grant`                                                                                      | `accessChangeSchema`                       |
| 005  | `DeletionScope`                | `kind`; `resource` or `sharedDid`                                                                                                       | `deletionScopeSchema`                      |
| 005  | `RetentionPolicy`              | `scope`, `version`, `obligations`                                                                                                       | `retentionPolicySchema`                    |
| 005  | `RetentionDisclosure`          | `kind`, `policy` when disclosed                                                                                                         | `retentionDisclosureSchema`                |
| 005  | `DeletionCleanup`              | `placements`, `attachments`, `backups`, `foreign`                                                                                       | `deletionCleanupSchema`                    |
| 005  | `Tombstone`                    | `kind`; `resource`, or `sharedDid` and `decisionId`                                                                                     | `tombstoneSchema`                          |
| 005  | `DeletionRecord`               | `tombstone`, `cleanup`                                                                                                                  | `deletionRecordSchema`                     |
| 005  | `TombstoneSnapshot`            | `sharedDid`, `deletions`                                                                                                                | `tombstoneSnapshotSchema`                  |
| 005  | `RepositoryDeletionDecision`   | `kind`, `decisionId`, `sharedDid`, `action.kind`                                                                                        | `repositoryDeletionDecisionSchema`         |
| 005  | `ResourcePin`                  | `resource`, `revision`                                                                                                                  | `resourcePinSchema`                        |
| 005  | `ForkSource`                   | `lifecycle`, `tombstones?`, `selected`, `confirmed?`, `readable?`, `permission?`                                                        | `forkSourceSchema`                         |
| 005  | `ForkSource.selected`          | `pin`, `state`, `attachmentIds`                                                                                                         | `forkSourceSchema.selected`                |
| 005  | `ForkSource.confirmed`         | `resource`, `revision`, `placement`, `grant`                                                                                            | `forkSourceSchema.confirmed`               |
| 005  | `ForkSource.readable`          | confirmed fields, `attachmentIds`, `sourceAttributionVisible`                                                                           | `forkSourceSchema.readable`                |
| 005  | `ForkDestination`              | `resource`, `firstToken`, `reservation?`, `tombstones?`                                                                                 | `forkDestinationSchema`                    |
| 005  | `RepositoryHead`               | `sharedDid`, `writableHost`, `generation`, `pins`                                                                                       | `repositoryHeadSchema`                     |
| 005  | `FencedHostHandover`           | `kind`, `sharedDid`, `sourceHost`, `sourceGeneration`, `destinationHost`                                                                | `hostHandoverSchema`                       |
| 005  | `SuccessionEvidence`           | `sourceAcceptance?`, `destinationAcceptance?`, `grantReview?`, `verifiedPrivateContinuity?`                                             | `successionEvidenceSchema`                 |
| 005  | Succession acceptance          | `kind`, `sharedDid`, `action` (`kind`, `original`, `destination`)                                                                       | `successionEvidenceSchema`                 |
| 005  | Succession scope               | `original`, `destination`                                                                                                               | `successionEvidenceSchema`                 |
| 006  | `ResourceKey`                  | `sharedDid`, `resourceId`                                                                                                               | `resourceKeySchema`                        |
| 006  | `Revision`                     | `token`, `ordinal`                                                                                                                      | `revisionSchema`                           |
| 006  | `Placement`                    | `spaceUri`, `placementUri`                                                                                                              | `placementSchema`                          |
| 006  | `Grant`                        | `grantId`, `generation`                                                                                                                 | `grantSchema`                              |
| 006  | `Actor`                        | human, application or service                                                                                                           | `actorSchema`                              |
| 006  | `DelegationGrant`              | `startsAtMs`, `expiresAtMs`, `revoked`, `grant`, `issuerDid`, `appId`, `integrationId`, `scope?`                                        | `delegationGrantSchema`                    |
| 006  | Delegation scope, each `?`     | `representedDid`, `resource`, `collection`, `spaceUris`, `action`                                                                       | `delegationGrantSchema.scope`              |
| 006  | `IntegrationAuthority`         | `kind` personal, or an adoption                                                                                                         | `integrationAuthoritySchema`               |
| 006  | `OrganizationAdoption`         | `kind`, `integrationId`, `organizationDid`, `appId`, `grant`, `startsAtMs`, `expiresAtMs`, `revoked`                                    | `integrationAuthoritySchema`               |
| 006  | `DelegatedActionRequest`       | `representedDid`, `resource`, `collection`, `spaceUris`, `action`, `actor`, `grant`, `issuerDid`, `nowMs`                               | `delegatedActionRequestSchema`             |
| 006  | `AuditInput`                   | `representedDid`, `operationId`, `actor`, `issuerDid?`, outcome fields below                                                            | `auditInputSchema`                         |
| 006  | `AuditFact`                    | as `AuditInput`; a direct actor keeps `kind` and `did`                                                                                  | `auditFactSchema`                          |
| 006  | Outcome `edit`                 | `operation`, `resource`, `revision`                                                                                                     | both audit schemas                         |
| 006  | Outcome `publication`          | `operation`, `resource`, `revision`, `placement`, `grant`, `attempt`, `result`                                                          | both audit schemas                         |
| 006  | Outcome `grant-change`         | `operation`, `resource`, `spaceUri`, `grant`, `result`                                                                                  | both audit schemas                         |
| 006  | Outcome `keeper-approval`      | `operation`, `result`                                                                                                                   | both audit schemas                         |
| 006  | Outcome `recovery`             | `operation`, `reason`, `result`                                                                                                         | both audit schemas                         |
| 006  | Outcome `repository-lifecycle` | `operation`, `transition`, `result`                                                                                                     | both audit schemas                         |
| 006  | Outcome `resource-lifecycle`   | `operation`, `resource`, `transition`, `result`                                                                                         | both audit schemas                         |
| 006  | `AuditReadScope`               | `representedDid`, `kind`; `spaceUri` or `resource` for a manager                                                                        | `auditReadScopeSchema`                     |
| 006  | `CurrentAuthorityScope`        | `authority`, `appId`, `issuerDid`, `integrationId`, `grant`, `action`, `representedDid`, `resource`, `collection`, `spaceUri`, `nowMs`  | Not parsed. The lane sends it to the port. |

### Lane types with no schema of their own

| Lane | Type                      | Fields                                       | Reason or covering schema                                                |
| ---- | ------------------------- | -------------------------------------------- | ------------------------------------------------------------------------ |
| 001  | `PublicationAuthority`    | `readPublicationFacts`                       | A port. Its result is `publicationFactsSchema`.                          |
| 001  | `ResolutionInputs`        | four read ports                              | Ports. The operation table names each result schema.                     |
| 001  | `VisibleRevision`         | `revision`, `body`                           | Lane output to the caller.                                               |
| 001  | `ReadResult`              | `kind`, `value`                              | Lane output to the caller.                                               |
| 001  | `LinkedRevisionResult`    | `kind`, `value`                              | Lane output to the caller.                                               |
| 003  | `RecoveryReason`          | closed set                                   | Covered by `recoveryRequestSchema.reason`.                               |
| 003  | `NoGovernanceEffect`      | `kind`, `state`                              | Lane outcome. The state is `keeperGovernanceSchema`.                     |
| 003  | `GovernanceResult`        | `kind`, `state`, `effect`                    | Lane outcome. Each effect has a schema.                                  |
| 004  | `EditResult`              | `kind`, `state`                              | Lane outcome. The state is `publicationStateSchema`.                     |
| 004  | `AudienceChange`          | `kind`, `state`                              | Lane outcome. The state is `publicationStateSchema`.                     |
| 004  | `DeliveryEligibility`     | closed set                                   | Lane output to the caller.                                               |
| 004  | `DeliveryResult`          | `kind`, `state`, `confirmed`                 | State and confirmed fact have schemas.                                   |
| 004  | `PlacementDeliveryStatus` | `revision`, `status`                         | Lane output to the caller.                                               |
| 005  | `CleanupStatus`           | closed set                                   | Covered by `deletionCleanupSchema`.                                      |
| 005  | `PersonalPrivacyRequest`  | `kind`, `resource`, `subjectId`              | Lane output to the caller.                                               |
| 005  | `ArchiveOutcome`          | `kind`, `state`                              | Lane outcome. The state is `resourceLifecycleSchema`.                    |
| 005  | `DeletionOutcome`         | `kind`, `current`, `record`                  | State and record have schemas.                                           |
| 005  | `ForkedResource`          | pin, state, attachments, grants, attribution | Lane output. A pin is parsed when it enters an operation.                |
| 005  | `HostChangeOutcome`       | `kind`, `head`                               | Lane outcome. The state is `repositoryHeadSchema`.                       |
| 005  | `SuccessionRequirement`   | closed set                                   | Lane output to the caller.                                               |
| 005  | `SuccessionOutcome`       | `kind`, `original`, `missing`                | Lane output to the caller.                                               |
| 006  | `HumanActor`              | `kind`, `did`, `subjectId`                   | Covered by `actorSchema`.                                                |
| 006  | `ApplicationActor`        | `kind`, `appId`                              | Covered by `actorSchema`.                                                |
| 006  | `ServiceActor`            | `kind`, `did`                                | Covered by `actorSchema`.                                                |
| 006  | `DelegatedAction`         | edit, publish                                | Covered by `delegationGrantSchema`.                                      |
| 006  | `ReadCurrentAuthority`    | port                                         | Its result is `currentAuthorityPortResultSchema`. It is not a seed fact. |

### Operations

The workflow parses each argument in the second column. It parses each port
result in the third column. Lane state is not parsed on each call.

An outcome in the last column has no schema when the lane builds it from parsed
values and state. A value that moves to another lane is parsed as an argument of
that operation.

| Operation                          | Argument schema                    | Port or decision result                                                                                              | Lane state and outcome                                               |
| ---------------------------------- | ---------------------------------- | -------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| 001 `buildPublicationView`         | `buildPublicationViewArgs`         | none                                                                                                                 | Returns a port.                                                      |
| 001 `resolveConfirmedPublications` | `resolveConfirmedPublicationsArgs` | none                                                                                                                 | Confirmed facts: `confirmedPublicationSchema`.                       |
| 001 `readExactRevision`            | `readExactRevisionArgs`            | `publicationFactsSchema`, `lifecyclePortResultSchema`, `currentGrantsPortResultSchema`, `candidatesPortResultSchema` | `ReadResult` leaves the workflow. No schema.                         |
| 001 `readLatestRevision`           | `readLatestRevisionArgs`           | the same four ports                                                                                                  | `ReadResult` leaves the workflow. No schema.                         |
| 001 `readAttachment`               | `readAttachmentArgs`               | the same four ports                                                                                                  | `ReadResult` leaves the workflow. No schema.                         |
| 001 `readPreview`                  | `readPreviewArgs`                  | the same four ports                                                                                                  | `ReadResult` leaves the workflow. No schema.                         |
| 001 `readLinkedRevision`           | `readLinkedRevisionArgs`           | the same four ports                                                                                                  | `LinkedRevisionResult` leaves the workflow. No schema.               |
| 002 `addEntitlement`               | `addEntitlementArgs`               | `entitlementDecisionSchema`                                                                                          | `groups.groupStateSchema`; `groups.entitlementChangeSchema`.         |
| 002 `withdrawEntitlement`          | `withdrawEntitlementArgs`          | `withdrawalDecisionSchema`                                                                                           | `groups.groupStateSchema`; `groups.entitlementChangeSchema`.         |
| 002 `findMembership`               | `findMembershipArgs`               | none                                                                                                                 | `groups.membershipSchema`.                                           |
| 002 `findGroup`                    | `findGroupArgs`                    | none                                                                                                                 | `groups.profileSchema`.                                              |
| 002 `currentAccessPaths`           | `currentAccessPathsArgs`           | none                                                                                                                 | `groups.accessPathSchema`.                                           |
| 002 `canManageMembership`          | `canManageMembershipArgs`          | none                                                                                                                 | A boolean. No schema.                                                |
| 002 `grantablePaths`               | `grantablePathsArgs`               | none                                                                                                                 | `groups.grantRefSchema`.                                             |
| 002 `leaveGroup`                   | `leaveGroupArgs`                   | none                                                                                                                 | `groups.groupStateSchema`.                                           |
| 002 `changeMembershipRoles`        | `changeMembershipRolesArgs`        | `notificationDecisionSchema`                                                                                         | `groups.roleChangeResultSchema`.                                     |
| 002 `viewGroup`                    | `viewGroupArgs`                    | none                                                                                                                 | `groups.groupViewSchema`.                                            |
| 002 `issueInvitation`              | `issueInvitationArgs`              | none                                                                                                                 | `groups.invitationStateSchema`; `groups.invitationChangeSchema`.     |
| 002 `revokeInvitation`             | `revokeInvitationArgs`             | none                                                                                                                 | `groups.invitationStateSchema`; `groups.invitationChangeSchema`.     |
| 002 `previewInvitation`            | `previewInvitationArgs`            | none                                                                                                                 | `groups.previewSchema`.                                              |
| 002 `acceptInvitation`             | `acceptInvitationArgs`             | none                                                                                                                 | `groups.invitationStateSchema`; `groups.acceptanceSchema`.           |
| 003 `propose`                      | `proposeArgs`                      | none                                                                                                                 | `keeperGovernanceSchema`; `governanceEventSchema`.                   |
| 003 `approve`                      | `approveArgs`                      | none                                                                                                                 | `keeperGovernanceSchema`; `governanceEventSchema`.                   |
| 003 `acceptAppointment`            | `acceptAppointmentArgs`            | none                                                                                                                 | `keeperGovernanceSchema`; `governanceEventSchema`.                   |
| 003 `cancel`                       | `cancelArgs`                       | none                                                                                                                 | `keeperGovernanceSchema`; `governanceEventSchema`.                   |
| 003 `execute`                      | `executeArgs`                      | none                                                                                                                 | `keeperGovernanceSchema`; `governanceDecisionSchema`.                |
| 003 `restoreKeeper`                | `restoreKeeperArgs`                | `recoveryEvidenceSchema` as the `evidence` argument                                                                  | `keeperGovernanceSchema`; `keeperRestorationSchema`.                 |
| 004 `startPublication`             | `startPublicationArgs`             | none                                                                                                                 | `publicationStateSchema`.                                            |
| 004 `saveEdit`                     | `saveEditArgs`                     | `editDecisionsSchema` as the `decisions` argument                                                                    | `publicationStateSchema`. Result kind has no schema.                 |
| 004 `sharePlacement`               | `sharePlacementArgs`               | `placementAuthoritySchema`, `boundLifecycleSchema` as arguments                                                      | `publicationStateSchema`. Result kind has no schema.                 |
| 004 `unsharePlacement`             | `unsharePlacementArgs`             | `placementAuthoritySchema` as an argument                                                                            | `publicationStateSchema`. Result kind has no schema.                 |
| 004 `checkDelivery`                | `checkDeliveryArgs`                | `boundLifecycleSchema` as an argument                                                                                | Eligibility leaves the workflow. No schema.                          |
| 004 `recordDelivery`               | `recordDeliveryArgs`               | `boundLifecycleSchema` as an argument                                                                                | `publicationStateSchema`; `confirmedPublicationSchema`.              |
| 004 `viewPlacementStatus`          | `viewPlacementStatusArgs`          | `placementAuthoritySchema` as an argument                                                                            | Status rows leave the workflow. No schema.                           |
| 005 `lifecyclePolicy`              | `lifecyclePolicyArgs`              | none                                                                                                                 | Reads lifecycle and tombstones; `lifecycleSchema`.                   |
| 005 `consumeAccessChange`          | `consumeAccessChangeArgs`          | `grantSnapshotSchema` as the `current` argument                                                                      | `grantSchema`, `memberReadPathSchema`.                               |
| 005 `archiveResource`              | `archiveResourceArgs`              | `archivePermissionSchema` as an argument                                                                             | `resourceLifecycleSchema`.                                           |
| 005 `restoreArchive`               | `restoreArchiveArgs`               | `archivePermissionSchema`, `grantSnapshotSchema` as arguments                                                        | `resourceLifecycleSchema`.                                           |
| 005 `requestPersonalPrivacy`       | `requestPersonalPrivacyArgs`       | none                                                                                                                 | The request leaves the workflow. No schema.                          |
| 005 `discloseRetention`            | `discloseRetentionArgs`            | none                                                                                                                 | Reads a policy; `retentionDisclosureSchema`.                         |
| 005 `deleteResource`               | `deleteResourceArgs`               | `deletePermissionSchema`, `retentionDisclosureSchema` as arguments                                                   | `tombstoneSnapshotSchema`; `deletionRecordSchema`.                   |
| 005 `deleteRepository`             | `deleteRepositoryArgs`             | `repositoryDeletionDecisionSchema`, `retentionDisclosureSchema` as arguments                                         | `tombstoneSnapshotSchema`; `deletionRecordSchema`.                   |
| 005 `canAllocateResource`          | `canAllocateResourceArgs`          | none                                                                                                                 | A boolean. No schema.                                                |
| 005 `recordCleanup`                | `recordCleanupArgs`                | none                                                                                                                 | `tombstoneSnapshotSchema`.                                           |
| 005 `restoreCapturedResource`      | `restoreCapturedResourceArgs`      | none                                                                                                                 | `resourceLifecycleSchema`.                                           |
| 005 `forkResource`                 | `forkResourceArgs`                 | permissions inside the arguments                                                                                     | The fork result has no schema. Its pin is parsed on reuse.           |
| 005 `changeRepositoryHost`         | `changeRepositoryHostArgs`         | `hostHandoverSchema` as the `handover` argument                                                                      | `repositoryHeadSchema`.                                              |
| 005 `assessSuccession`             | `assessSuccessionArgs`             | evidence inside the arguments                                                                                        | The assessment leaves the workflow. No schema.                       |
| 006 `allowsDelegatedAction`        | `allowsDelegatedActionArgs`        | `currentAuthorityPortResultSchema`                                                                                   | Reads `delegationGrantSchema`, `integrationRecordSchema`. A boolean. |
| 006 `createAuditFact`              | `createAuditFactArgs`              | none                                                                                                                 | `auditFactSchema`.                                                   |
| 006 `viewAudit`                    | `viewAuditArgs`                    | none                                                                                                                 | Reads `auditFactSchema`; returns audit facts.                        |

The workflow derives the `readCurrentAuthority` answer. A personal authority uses the
issuer's own lane 002 path for that action and space now. An adopted authority
uses a current adoption. Its organization DID equals the resource `sharedDid`.

`workflow.ts` builds each request shape from seam schemas. It calls the lane 002
access queries `currentAccessPaths` and `canManageMembership` with values that a
seam schema already parsed, and lane 002 parses them again. It starts each seeded
publication from the admitted seed, which holds the shapes of
`startPublicationArgs`. It does not call `buildPublicationViewArgs`,
`resolveConfirmedPublications`, `findGroup`, `findMembership`, `grantablePaths`,
`recordCleanup` or `canAllocateResource` itself.

We leave out the comparison, copy and list helpers of each lane. The workflow
supplies no outside value to them. `emptyGroupState` takes no value.

### Seed facts and identities

`seedSchema` and `admitSeed` admit one seed. Admission refuses the whole seed on
any failure. The seed root, each resource row and each fork destination row refuse
an unknown key. Other rows drop it.

Entitlements, invitations, proposals, publication state, deletions and audit facts
start empty. Admission refuses such a row as a fact that a seed may not hold. The
reason is `invalid-seed`, for one row or for a duplicate. `stateViolations` checks
the identity of these facts in a running state.

An edit carries no attachments, so only an initial head has them. A forked head has no
attachments. The owner question is how a later revision or a fork gains
attachments.

Fork permissions, fork-destination reservations and initial sharers are fixture
facts. No lane derives them, and ADR 001 does not say who holds them. An initial
sharer gives no read, edit or governance right. It counts only for a share while
the resource has no active placement, so a row for a fork destination does
nothing until the fork succeeds.

| Lane | Seed field              | Fact                                                                              | Unique identity                              | Refusal                                                    |
| ---- | ----------------------- | --------------------------------------------------------------------------------- | -------------------------------------------- | ---------------------------------------------------------- |
| 002  | `groups`                | Group profile with its meaning version                                            | group ID                                     | `duplicate-group-profile`                                  |
| 002  | `memberships`           | Founding membership with its public opt-in                                        | group ID, member DID, subject                | `duplicate-membership`                                     |
| 002  | `memberships`           | Acceptance treats the DID alone as a member                                       | group ID, member DID                         | `duplicate-group-member-did`                               |
| 002  | none                    | Entitlements start empty                                                          | grant ID, generation                         | Any row is `invalid-seed`.                                 |
| 002  | none                    | Invitations start empty                                                           | invitation ID                                | Any row is `invalid-seed`.                                 |
| 003  | `governance`            | State of a repository in `initial-bootstrap`                                      | `sharedDid`, `repositoryDid`                 | `duplicate-governance`                                     |
| 003  | `governance`            | Lane 005 deletes a repository by `sharedDid` alone                                | `sharedDid`                                  | `duplicate-shared-did-governance`                          |
| 003  | `directKeepers`         | Exactly one direct keeper                                                         | DID                                          | A second row is `invalid-seed`.                            |
| 003  | `recoveryMandates`      | Recovery mandates of the repository                                               | mandate ID within the repository             | `duplicate-recovery-mandate`                               |
| 003  | `proposals`             | Empty                                                                             | proposal ID within the repository            | Any row is `invalid-seed`.                                 |
| 003  | `maxProposalLifetimeMs` | Longest proposal lifetime                                                         | one per repository                           | `invalid-seed`                                             |
| 004  | `resources.head`        | Initial head for `startPublication`                                               | resource key                                 | `duplicate-resource`                                       |
| 004  | `forkDestinations`      | Reserved resource key with no head                                                | resource key, across both resource lists     | `duplicate-resource`                                       |
| 004  | none                    | Publication state, audience and revisions start empty                             | placement; revision token; revision ordinal  | Any such field is `invalid-seed`.                          |
| 001  | `resources.attachments` | Attachments of the initial head                                                   | reference within one head                    | `duplicate-attachment`                                     |
| 005  | `lifecycles`            | One lifecycle per resource and fork destination                                   | resource key                                 | `duplicate-lifecycle`                                      |
| 005  | `lifecycles`            | Each resource key has a lifecycle, and the reverse                                | resource key                                 | `resource-without-lifecycle`, `lifecycle-without-resource` |
| 005  | `tombstones`            | One snapshot per shared DID, with no deletion                                     | shared DID                                   | `duplicate-tombstone-snapshot`                             |
| 005  | `tombstones`            | Each resource key DID has a snapshot                                              | shared DID                                   | `resource-without-tombstone-snapshot`                      |
| 005  | `deletions`             | Empty                                                                             | tombstone scope                              | Any row is `invalid-seed`.                                 |
| 005  | `repositoryHeads`       | One repository head per shared DID                                                | shared DID                                   | `duplicate-repository-head`                                |
| 005  | `repositoryHeads`       | Each resource key DID has a repository head                                       | shared DID                                   | `resource-without-repository-head`                         |
| 005  | `repositoryHeads.pins`  | Pins of one repository head                                                       | resource key, token, ordinal within one head | `duplicate-repository-pin`                                 |
| 005  | `repositoryHeads.pins`  | A pin names a seeded resource of that shared DID at its seeded head revision      | resource key, token, ordinal                 | `repository-pin-without-seeded-head`                       |
| 005  | `retentionPolicies`     | Retention policies                                                                | scope                                        | `duplicate-retention-policy`                               |
| 005  | `forkPermissions`       | Fixture fact: a human may fork a resource                                         | DID, subject and resource key                | `duplicate-fork-permission`                                |
| 005  | `forkPermissions`       | A fork permission names a seeded resource                                         | resource key                                 | `fork-permission-without-resource`                         |
| 005  | `forkReservations`      | Fixture fact: a human may reserve a fork destination                              | DID, subject and resource key                | `duplicate-fork-reservation`                               |
| 005  | `forkReservations`      | A reservation names a reserved fork destination                                   | resource key                                 | `fork-reservation-without-destination`                     |
| 004  | `initialSharers`        | Fixture fact: a human makes the first share of a resource (`initialSharerSchema`) | resource key and DID                         | `duplicate-initial-sharer`                                 |
| 004  | `initialSharers`        | The row names a seeded resource or a reserved fork destination                    | resource key                                 | `initial-sharer-without-resource`                          |
| 006  | `delegationGrants`      | Delegation grants                                                                 | grant ID, generation                         | `duplicate-delegation-grant`                               |
| 006  | `integrations`          | One authority, personal or an adoption (`integrationRecordSchema`)                | integration ID                               | `duplicate-integration-authority`                          |
| 006  | `integrations`          | Each delegation grant has an authority                                            | integration ID                               | `delegation-without-integration-authority`                 |
| 006  | none                    | Audit facts start empty                                                           | none                                         | Any such field is `invalid-seed`.                          |

A seed row with a human names a DID and a subject. The seed row schemas are
`profileSchema` and `membershipSchema` from lane 002, `keeperGovernanceSchema`,
`acceptedRevisionSchema`, `attachmentSchema`, `resourceKeySchema`,
`resourceLifecycleSchema`, `tombstoneSnapshotSchema`, `repositoryHeadSchema`,
`retentionPolicySchema`, `delegationGrantSchema`, `integrationRecordSchema` and
`forkHolderSchema`, which `initialSharerSchema` also names. A governance row allows the bootstrap phase, one keeper and no
proposal. A tombstone row allows no deletion.
