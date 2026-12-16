import { createHash, randomUUID } from 'node:crypto'
import { constants as fsConstants, existsSync } from 'node:fs'
import {
  access,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import {
  basename,
  delimiter,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
} from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildAlphaPds } from './build-alpha-pds.js'
import type { PdsBuildReceipt, PdsSourcePin } from './build-alpha-pds.js'
import { CommandFailure, executeCommand, sha256File } from './command.js'
import {
  assertImageDigest,
  loadNovemberSources,
  manifestReadinessProblems,
  referenceHostPin,
} from './november/reference-host.js'
import type { NovemberSources } from './november/reference-host.js'
import {
  assertionsReachedBy,
  suiteExecutionOrder,
  validateAssertions,
  validateReviewReceipt,
} from './rules.js'
import type {
  AssertionResult,
  JourneyReport,
  ReviewReceipt,
  ScenarioSuite,
} from './rules.js'

export const MEMBER_PDS_IMAGE =
  'ghcr.io/bluesky-social/pds:0.4.600@sha256:56a265473c54e76aa69902f73a6ec6eb44d90b49a40526a725bcf69ec3e22f93'
export const ORDINARY_PDS_IMAGE =
  'ghcr.io/bluesky-social/pds:0.4.208@sha256:637083d9369dff85946fbcc12ae5fcce482322ff315d70c4b6004a0be9654bc8'

const harnessDirectory = dirname(fileURLToPath(import.meta.url))
const referencePdsSuites = new Set([
  'standard-credential-transport',
  'rust-production-interop',
  'november-interop',
])
const NOVEMBER_INSPECTOR_OWNER_HANDLE = 'user1.pds1.atmosbox.test'

/**
 * Suites that are written but never run by default: each refuses to start
 * until the caller names the reference PDS image by digest and the November
 * manifest says that host accepts the new spelling.
 */
export const PREPARED_SUITE_IDS: ReadonlySet<string> = new Set([
  'november-interop',
  'november-positive',
])
const rustProbeSuites = new Set(['rust-production-interop'])
interface SourcePins {
  atmosphereInABox: {
    version: string
    url: string
    revision: string
    releaseUrl: string
    assets: Record<string, string>
    pdsImage: string
  }
}

const sources = JSON.parse(
  await readFile(join(harnessDirectory, 'sources.json'), 'utf8'),
) as SourcePins

export interface RunnerDependencies {
  sourcePins?: SourcePins
  novemberSources?: NovemberSources
  runnerSource?: string
  buildPds?: (
    pin: PdsSourcePin,
    reportDirectory: string,
  ) => Promise<PdsBuildReceipt>
}

interface Options {
  sandboxDirectory: string
  source: string
  suite: string
  reportDirectory: string
  evidenceMode: 'review' | 'ci'
  reviewReceipt?: string
  pdsImageDigest?: string
  aiabBin?: string
}

/**
 * Evidence that binds a sandbox run to a candidate, its base, and an optional
 * independent review receipt.
 */
export interface SandboxEvidence {
  candidate: string
  base: string
  receipt?: ReviewReceipt
}

interface CommandResult {
  output: string
  exitCode: 0
}

/**
 * Parse sandbox runner arguments and select review or CI evidence mode.
 * @param args - Process arguments after the script name.
 * @returns Validated runner options.
 */
export function parseOptions(args: string[]): Options {
  const names: Record<string, keyof Omit<Options, 'evidenceMode'>> = {
    '--sandbox-dir': 'sandboxDirectory',
    '--source': 'source',
    '--suite': 'suite',
    '--report-dir': 'reportDirectory',
    '--review-receipt': 'reviewReceipt',
    '--pds-image-digest': 'pdsImageDigest',
    '--aiab-bin': 'aiabBin',
  }
  const options: Partial<Options> = {}
  let ciEvidence = false
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--ci-evidence') {
      if (ciEvidence) throw new Error('Invalid argument --ci-evidence')
      ciEvidence = true
      continue
    }
    const key = names[args[i]]
    const value = args[i + 1]
    if (!key || !value || value.startsWith('--') || options[key])
      throw new Error(`Invalid argument ${args[i] ?? ''}`)
    options[key] = value
    i++
  }
  for (const key of [
    'sandboxDirectory',
    'source',
    'reportDirectory',
  ] as const) {
    if (!options[key] || !isAbsolute(options[key]))
      throw new Error(`${key} must be an absolute path`)
  }
  if (!options.suite || !/^[a-z][a-z0-9-]*$/.test(options.suite))
    throw new Error('Invalid suite ID')
  if (options.pdsImageDigest) assertImageDigest(options.pdsImageDigest)
  if (ciEvidence && options.reviewReceipt)
    throw new Error('--ci-evidence and --review-receipt are mutually exclusive')
  if (ciEvidence && process.env.GITHUB_ACTIONS !== 'true')
    throw new Error('--ci-evidence is only valid in GitHub Actions')
  if (!ciEvidence && !options.reviewReceipt)
    throw new Error('--review-receipt is required outside GitHub Actions')
  if (options.reviewReceipt && !isAbsolute(options.reviewReceipt))
    throw new Error('reviewReceipt must be an absolute path')
  if (options.aiabBin && !isAbsolute(options.aiabBin))
    throw new Error('aiabBin must be an absolute path')
  return ciEvidence
    ? ({ ...options, evidenceMode: 'ci' } as Options)
    : ({ ...options, evidenceMode: 'review' } as Options)
}

/**
 * Resolve the candidate and base commits for the selected evidence mode.
 * @param options - Validated runner options.
 * @param source - Candidate checkout.
 * @returns Candidate, base, and the review receipt when one is required.
 */
export async function resolveEvidence(
  options: Options,
  source: string,
): Promise<SandboxEvidence> {
  const candidate = await git(source, 'rev-parse', 'HEAD')
  let base: string
  let receipt: ReviewReceipt | undefined
  if (options.evidenceMode === 'ci') {
    base = process.env.GITHUB_BASE_SHA
      ? process.env.GITHUB_BASE_SHA
      : await git(source, 'rev-parse', '--verify', `${candidate}^`).catch(
          () => '',
        )
  } else {
    const reviewData = JSON.parse(
      await readFile(options.reviewReceipt!, 'utf8'),
    ) as unknown
    const claimedBase =
      reviewData !== null &&
      typeof reviewData === 'object' &&
      !Array.isArray(reviewData)
        ? (reviewData as Record<string, unknown>).baseSha
        : undefined
    receipt = validateReviewReceipt(
      reviewData,
      candidate,
      typeof claimedBase === 'string' ? claimedBase : '',
    )
    base = receipt.baseSha
  }
  const resolvedBase = await git(
    source,
    'rev-parse',
    '--verify',
    `${base}^{commit}`,
  ).catch(() => '')
  if (resolvedBase !== base)
    throw new Error('Evidence base is not a commit in the candidate checkout')
  try {
    await command(
      'git',
      ['merge-base', '--is-ancestor', base, candidate],
      source,
    )
  } catch {
    throw new Error('Evidence base must be an ancestor of the candidate')
  }
  return { candidate, base, receipt }
}

export class SandboxCommandFailure extends Error {
  constructor(
    readonly stdout: string,
    readonly stderr: string,
    message: string,
    readonly exitCode?: number,
  ) {
    super(message)
  }
}

export async function command(
  file: string,
  args: string[],
  cwd: string,
  env?: NodeJS.ProcessEnv,
): Promise<CommandResult> {
  try {
    const output = await executeCommand(file, args, {
      cwd,
      env: env ?? process.env,
    })
    return { output, exitCode: 0 }
  } catch (error) {
    if (error instanceof CommandFailure) {
      throw new SandboxCommandFailure(
        error.stdout,
        error.stderr,
        `${file} ${args[0] ?? ''} exited ${error.code ?? 'unknown'}`,
        typeof error.code === 'number' ? error.code : undefined,
      )
    }
    throw new Error(`${file} ${args[0] ?? ''} exited unknown`)
  }
}

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await command('git', args, cwd)).output.trim()
}

function aiabAssetName(version: string): string {
  const osMap: Partial<Record<NodeJS.Platform, string>> = {
    linux: 'linux',
    darwin: 'darwin',
  }
  const archMap: Partial<Record<NodeJS.Architecture, string>> = {
    x64: 'amd64',
    arm64: 'arm64',
  }
  const os = osMap[process.platform]
  const arch = archMap[process.arch]
  if (!os || !arch)
    throw new Error(
      `Unsupported platform for AiaB v${version}: ${process.platform}/${process.arch}`,
    )
  return `aiab_v${version}_${os}_${arch}.tar.gz`
}

async function findExecutableOnPath(
  name: string,
  envPath: string,
): Promise<string | undefined> {
  for (const dir of envPath.split(delimiter)) {
    if (!dir) continue
    const candidate = join(dir, name)
    try {
      await access(candidate, fsConstants.X_OK)
      return candidate
    } catch {
      continue
    }
  }
  return undefined
}

export interface ResolvedAiabBinary {
  bin: string
  versionOutput: string
}

export async function resolveAiabBinary(
  sandboxDirectory: string,
  pin: SourcePins['atmosphereInABox'],
  explicitBin?: string,
  envPath = process.env.PATH ?? '',
): Promise<ResolvedAiabBinary> {
  if (pin.pdsImage !== MEMBER_PDS_IMAGE)
    throw new Error('Pinned AiaB pdsImage does not match MEMBER_PDS_IMAGE')
  let bin: string
  if (explicitBin) {
    if (!existsSync(explicitBin))
      throw new Error(`AiaB binary not found at ${explicitBin}`)
    bin = explicitBin
  } else {
    const onPath = await findExecutableOnPath('aiab', envPath)
    if (onPath) {
      bin = onPath
    } else {
      const assetName = aiabAssetName(pin.version)
      const expectedSha = pin.assets[assetName]
      if (!expectedSha)
        throw new Error(`No SHA-256 pin recorded for AiaB asset ${assetName}`)
      const cacheDir = join(sandboxDirectory, `aiab-v${pin.version}`)
      const cachedBin = join(cacheDir, 'aiab')
      const cachedTar = join(cacheDir, assetName)
      const hasValidCache =
        existsSync(cachedBin) &&
        existsSync(cachedTar) &&
        (await sha256File(cachedTar)) === expectedSha
      if (!hasValidCache) {
        await mkdir(cacheDir, { recursive: true, mode: 0o700 })
        const response = await fetch(`${pin.releaseUrl}/${assetName}`)
        if (!response.ok)
          throw new Error(
            `Failed to download AiaB ${assetName}: HTTP ${response.status}`,
          )
        const bytes = Buffer.from(await response.arrayBuffer())
        await writeFile(cachedTar, bytes, { mode: 0o600 })
        if ((await sha256File(cachedTar)) !== expectedSha) {
          await rm(cachedTar, { force: true })
          throw new Error(`Downloaded AiaB ${assetName} SHA-256 differs`)
        }
        const extractDir = await mkdtemp(join(cacheDir, 'extract-'))
        try {
          await command('tar', ['-xzf', cachedTar, '-C', extractDir], cacheDir)
          const extracted = await listRelativeFiles(extractDir)
          const match = extracted.find((rel) => basename(rel) === 'aiab')
          if (!match)
            throw new Error(
              `Downloaded AiaB ${assetName} does not contain an aiab binary`,
            )
          await copyFile(join(extractDir, match), cachedBin)
          await chmod(cachedBin, 0o755)
        } finally {
          await rm(extractDir, { recursive: true, force: true })
        }
      }
      bin = cachedBin
    }
  }
  const versionOutput = (
    await command(bin, ['--version'], dirname(bin))
  ).output.trim()
  const expectedVersion = `aiab version v${pin.version}`
  if (versionOutput !== expectedVersion)
    throw new Error(
      `Expected ${expectedVersion}, got: ${versionOutput || '(empty)'}`,
    )
  return { bin, versionOutput }
}

export function sanitizeOutput(output: string): string {
  const redacted = output
    .replace(
      /-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g,
      '[REDACTED]',
    )
    .replace(
      /(["']?(?:[a-z0-9]*[_-])*(?:admin[_-]?password|password|access[_-]?jwt|refresh[_-]?jwt|private[_-]?key|client[_-]?secret|signing[_-]?key|d|p|q|dp|dq|qi|k)["']?\s*[:=]\s*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,}\]]+)/gi,
      '$1[REDACTED]',
    )
    .replace(
      /(^|[\s,{])((?:["']?(?:password|pass|token|secret|api[_-]?key)["']?)\s*[:=]\s*["']?)[^"'\s,}\]]+/gim,
      '$1$2[REDACTED]',
    )
    .replace(
      /((?:proxy-)?authorization["']?\s*[:=]\s*["']?(?:bearer|basic|dpop)\s+)[^\s,]+/gi,
      '$1[REDACTED]',
    )
    .replace(
      /([?&](?:access_token|api[_-]?key|password|pass|token|secret)=)[^&\s]+/gi,
      '$1[REDACTED]',
    )
    .replace(/(https?:\/\/[^\s:/]+:)[^@\s]+@/gi, '$1[REDACTED]@')
    .trim()
  if (!redacted) return ''
  const outputLimit = 8_000
  if (redacted.length <= outputLimit) return redacted
  const truncationMarker = '\n[output truncated; showing beginning and end]\n'
  const retainedLength = outputLimit - truncationMarker.length
  const beginningLength = Math.ceil(retainedLength / 2)
  const endingLength = Math.floor(retainedLength / 2)
  return `${redacted.slice(0, beginningLength)}${truncationMarker}${redacted.slice(-endingLength)}`
}

function logStepOutput(name: string, output: string): void {
  const sanitized = sanitizeOutput(output)
  if (sanitized) console.log(`AiaB [${name}] output:\n${sanitized}`)
}

async function logFailedUpDiagnostics(
  composeFile: string,
  projectName: string,
  atmosphere: string,
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const composeArgs = [
    'compose',
    '--file',
    composeFile,
    '--project-name',
    projectName,
    '--project-directory',
    atmosphere,
  ]
  for (const [name, args] of [
    ['up:build', [...composeArgs, 'build', '--progress', 'plain']],
    ['up:status', [...composeArgs, 'ps', '--all', '--format', 'json']],
  ]) {
    console.log(`AiaB [${name}]: docker ${args.join(' ')}`)
    try {
      logStepOutput(
        name,
        (await command('docker', args, atmosphere, env)).output,
      )
    } catch (error) {
      if (error instanceof SandboxCommandFailure) {
        logStepOutput(name, error.stdout)
        logStepOutput(name, error.stderr)
      }
    }
  }
}

async function discoverSuites(source: string): Promise<ScenarioSuite[]> {
  const suiteDirectory = join(source, 'test/spaces-alignment/scenarios')
  const files = (await readdir(suiteDirectory)).filter((file) =>
    /^[a-z][a-z0-9-]*\.ts$/.test(file),
  )
  const tracked = new Set(
    (
      await git(source, 'ls-files', '--', 'test/spaces-alignment/scenarios')
    ).split('\n'),
  )
  const suites: ScenarioSuite[] = []
  for (const file of files) {
    if (!tracked.has(`test/spaces-alignment/scenarios/${file}`))
      throw new Error(`Untracked scenario: ${file}`)
    const module = (await import(
      pathToFileURL(join(suiteDirectory, file)).href
    )) as { suite?: ScenarioSuite }
    if (!module.suite) throw new Error(`Scenario ${file} has no suite export`)
    suites.push(module.suite)
  }
  return suites
}

export async function ensureSeparatePaths(options: Options): Promise<void> {
  const source = await realpath(options.source)
  const sandbox = existsSync(options.sandboxDirectory)
    ? await realpath(options.sandboxDirectory)
    : resolve(options.sandboxDirectory)
  const report = resolve(options.reportDirectory)
  if (existsSync(report))
    throw new Error('Report directory already exists; use a fresh private path')
  for (const [left, right] of [
    [source, sandbox],
    [source, report],
    [sandbox, report],
  ]) {
    if (
      left === right ||
      !relative(left, right).startsWith('..') ||
      !relative(right, left).startsWith('..')
    ) {
      throw new Error(
        'Source, sandbox and report paths must not alias or contain each other',
      )
    }
  }
}

async function listRelativeFiles(
  root: string,
  prefix = '',
): Promise<string[]> {
  const entries = await readdir(join(root, prefix), { withFileTypes: true })
  const files: string[] = []
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name
    if (entry.isDirectory()) {
      files.push(...(await listRelativeFiles(root, rel)))
    } else if (entry.isFile()) {
      files.push(rel)
    }
  }
  return files
}

async function exportSources(
  aiab: ResolvedAiabBinary,
  source: string,
  candidate: string,
  workspace: string,
  env: NodeJS.ProcessEnv,
): Promise<{
  atmosphereFingerprint: string
  templateHashes: Record<string, string>
}> {
  const atmosphere = join(workspace, 'atmosphereinabox')
  const stratos = join(workspace, 'stratos')
  await mkdir(atmosphere)
  await mkdir(stratos)
  await command(aiab.bin, ['init', '.'], atmosphere, env)
  const extractedFiles = (await listRelativeFiles(atmosphere)).sort()
  const fingerprint = createHash('sha256')
  fingerprint.update(`${aiab.versionOutput}\n`)
  for (const file of extractedFiles) {
    const fileHash = await sha256File(join(atmosphere, file))
    fingerprint.update(`${file}\0${fileHash}\n`)
  }
  const atmosphereFingerprint = fingerprint.digest('hex')
  const candidateArchive = join(workspace, 'candidate-source.tar')
  await command(
    'git',
    ['archive', '--format=tar', '--output', candidateArchive, candidate],
    source,
  )
  await command('tar', ['-xf', candidateArchive, '-C', stratos], workspace)
  const templateHashes = await installAtmosphereAssets(
    join(stratos, 'test/spaces-alignment/atmosphere'),
    atmosphere,
  )
  return { atmosphereFingerprint, templateHashes }
}

const feedgenComponent = {
  id: 'feedgen-ng-e2e',
  file: 'stacks/feedgen-ng-e2e.yaml',
  application: 'feedgen-ng-e2e',
  definition: 'stacks/feedgen-ng-e2e.definition.json',
}

const feedgenPreset = {
  applications: ['lexicon-authority', 'feedgen-ng-e2e'],
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export async function installAtmosphereAssets(
  assets: string,
  atmosphere: string,
): Promise<Record<string, string>> {
  const pdsPath = join(atmosphere, 'compose/pds.yaml')
  const pdsTemplate = await readFile(pdsPath, 'utf8')
  if (pdsTemplate.split(MEMBER_PDS_IMAGE).length !== 2)
    throw new Error('Pinned AiaB spaces PDS image is missing or ambiguous')
  const stackSource = await readFile(
    join(assets, 'stacks/feedgen-ng-e2e.yaml'),
    'utf8',
  )
  if (stackSource.split(ORDINARY_PDS_IMAGE).length !== 2)
    throw new Error('Pinned ordinary PDS image is missing or ambiguous')
  const componentsPath = join(atmosphere, 'stacks/components.json')
  const componentsData = JSON.parse(
    await readFile(componentsPath, 'utf8'),
  ) as unknown
  if (!Array.isArray(componentsData) || !componentsData.every(isRecord))
    throw new Error('AiaB components registry has an invalid shape')
  const existingComponent = componentsData.find(
    (component) => component.id === feedgenComponent.id,
  )
  if (existingComponent && !sameJson(existingComponent, feedgenComponent))
    throw new Error('AiaB component ID conflicts with feedgen-ng-e2e')

  const presetsPath = join(atmosphere, 'stacks/presets.json')
  const presetsData = JSON.parse(await readFile(presetsPath, 'utf8')) as unknown
  if (!isRecord(presetsData))
    throw new Error('AiaB presets registry has an invalid shape')
  const existingPreset = presetsData['feedgen-ng-e2e']
  if (existingPreset !== undefined && !sameJson(existingPreset, feedgenPreset))
    throw new Error('AiaB preset ID conflicts with feedgen-ng-e2e')

  const hashes: Record<string, string> = {
    'compose/pds.yaml': await sha256File(pdsPath),
  }
  for (const path of [
    'stacks/lexicon-authority.definition.json',
    'examples/lexicon-fixtures/zone.stratos.space.feed.json',
    'stacks/feedgen-ng-e2e.yaml',
    'stacks/feedgen-ng-e2e.definition.json',
    'stacks/feedgen-ng-e2e-browser.Dockerfile',
    'stacks/feedgen-ng-local/identity.Dockerfile',
    'stacks/feedgen-ng-local/feedgen-identity.mjs',
    'runtime/feedgen-ng-e2e-browser.mjs',
  ]) {
    const destination = join(atmosphere, path)
    await mkdir(dirname(destination), { recursive: true })
    await copyFile(join(assets, path), destination)
    hashes[path] = await sha256File(destination)
  }
  if (!existingComponent) componentsData.push(feedgenComponent)
  if (existingPreset === undefined)
    presetsData['feedgen-ng-e2e'] = feedgenPreset
  await writeFile(componentsPath, JSON.stringify(componentsData))
  await writeFile(presetsPath, JSON.stringify(presetsData))
  hashes['stacks/components.json'] = await sha256File(componentsPath)
  hashes['stacks/presets.json'] = await sha256File(presetsPath)
  return hashes
}

function sandboxEnvironment(dockerConfig: string): NodeJS.ProcessEnv {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith('COMPOSE_'),
      ),
    ),
    DOCKER_CONFIG: dockerConfig,
    COMPOSE_PROFILES: '',
  }
}

async function labelContainerFiles(
  paths: string[],
  cwd: string,
): Promise<void> {
  try {
    await command('selinuxenabled', [], cwd)
  } catch {
    return
  }
  await command('chcon', ['-t', 'container_file_t', ...paths], cwd)
}

/**
 * A prepared suite starts only when the caller names the reference PDS image
 * by digest and the November manifest records the cutover evidence for it.
 */
export function requirePreparedRunConditions(
  suiteId: string,
  pdsImageDigest: string | undefined,
  sources: NovemberSources,
): void {
  if (!pdsImageDigest)
    throw new Error(
      `${suiteId} is prepared and runs only with --pds-image-digest naming the reference PDS image`,
    )
  const problems = manifestReadinessProblems(sources)
  const probedDigest = sources.cutoverEvidence.uriProbe?.imageDigest
  if (problems.length === 0 && probedDigest !== pdsImageDigest)
    problems.push('--pds-image-digest differs from uriProbe.imageDigest')
  if (problems.length > 0)
    throw new Error(
      `${suiteId} is prepared and the November manifest is not ready: ${problems.join('; ')}`,
    )
}

export async function runSandbox(
  options: Options,
  dependencies: RunnerDependencies = {},
): Promise<void> {
  const pins = dependencies.sourcePins ?? sources
  await ensureSeparatePaths(options)
  const source = await realpath(options.source)
  const evidence = await resolveEvidence(options, source)
  const { candidate, base, receipt } = evidence
  if (await git(source, 'status', '--porcelain', '--untracked-files=all'))
    throw new Error('Candidate work is dirty')
  if (
    source !==
    (await realpath(
      dependencies.runnerSource ?? join(harnessDirectory, '../..'),
    ))
  )
    throw new Error('Runner must execute from the candidate checkout')
  const suites = suiteExecutionOrder(
    options.suite,
    await discoverSuites(source),
  )
  const novemberSources = dependencies.novemberSources ?? loadNovemberSources()
  if (PREPARED_SUITE_IDS.has(options.suite))
    requirePreparedRunConditions(
      options.suite,
      options.pdsImageDigest,
      novemberSources,
    )
  const aiab = await resolveAiabBinary(
    options.sandboxDirectory,
    pins.atmosphereInABox,
    options.aiabBin,
  )
  await mkdir(options.reportDirectory, { recursive: false, mode: 0o700 })
  const workspace = await mkdtemp(join(tmpdir(), 'stratos-spaces-alignment-'))
  const projectName = `stratos-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const atmosphere = join(workspace, 'atmosphereinabox')
  const composeFile = join(atmosphere, 'compose.yaml')
  const dockerConfig = join(workspace, 'docker-config')
  const childEnvironment = sandboxEnvironment(dockerConfig)
  const steps: Array<{ name: string; exitCode: 0 }> = []
  const results: Record<string, AssertionResult[]> = {}
  const assertionsReached: Record<string, readonly string[]> = {}
  let novemberInterop: JourneyReport | undefined
  let pdsServices: Record<string, unknown> | undefined
  let referencePds: PdsBuildReceipt | undefined
  let failedStep = 'docker-config'
  let gateError: unknown
  let summary: Record<string, unknown> | undefined
  const runStep = async (
    name: string,
    file: string,
    args: string[],
  ): Promise<string> => {
    failedStep = name
    console.log(`AiaB [${name}]: ${file} ${args.join(' ')}`)
    try {
      const result = await command(file, args, atmosphere, childEnvironment)
      if (name !== 'seed') logStepOutput(name, result.output)
      steps.push({ name, exitCode: result.exitCode })
      return result.output
    } catch (error) {
      if (error instanceof SandboxCommandFailure && name !== 'seed') {
        logStepOutput(name, error.stdout)
        logStepOutput(name, error.stderr)
      }
      if (name === 'up' && existsSync(composeFile))
        await logFailedUpDiagnostics(
          composeFile,
          projectName,
          atmosphere,
          childEnvironment,
        )
      throw error
    }
  }
  try {
    await mkdir(dockerConfig, { mode: 0o700 })
    if (basename(aiab.bin) === 'aiab') {
      childEnvironment.PATH = `${dirname(aiab.bin)}${delimiter}${childEnvironment.PATH ?? ''}`
    } else {
      const binDir = join(workspace, 'bin')
      await mkdir(binDir, { mode: 0o700 })
      await symlink(aiab.bin, join(binDir, 'aiab'))
      childEnvironment.PATH = `${binDir}${delimiter}${childEnvironment.PATH ?? ''}`
    }
    failedStep = 'export-sources'
    const { atmosphereFingerprint, templateHashes } = await exportSources(
      aiab,
      source,
      candidate,
      workspace,
      childEnvironment,
    )
    if (suites.some((suite) => referencePdsSuites.has(suite.id))) {
      failedStep = 'build-reference-pds'
      const referencePin = referenceHostPin(novemberSources)
      const referenceReport = join(workspace, 'reference-pds')
      await mkdir(referenceReport, { mode: 0o700 })
      referencePds = await (dependencies.buildPds ?? buildAlphaPds)(
        referencePin,
        referenceReport,
      )
    }
    if (rustProbeSuites.has(options.suite)) {
      failedStep = 'prepare-browser-dockerfile'
      const browserDockerfile = join(
        atmosphere,
        'stacks/feedgen-ng-e2e-browser.Dockerfile',
      )
      const original = await readFile(browserDockerfile, 'utf8')
      const rustDockerfile = await readFile(
        join(workspace, 'stratos/stratos-feedgen-ng/Dockerfile'),
        'utf8',
      )
      const cargoCommand =
        'RUN cargo build --locked --release --package stratos-feedgen-ng'
      const builderSource = rustDockerfile.split('FROM debian:')[0]
      if (!builderSource.includes(cargoCommand))
        throw new Error('Rust cargo build command is missing')
      const driverPath = 'runtime/feedgen-ng-e2e-browser.mjs'
      if (!original.includes(driverPath))
        throw new Error('Browser driver path is missing')
      const builder = rustDockerfile
        .split('FROM debian:')[0]
        .replace(
          cargoCommand,
          'RUN cargo build --locked --release --package stratos-feedgen-ng --example space_interop_probe',
        )
      await writeFile(
        browserDockerfile,
        builder +
          original.replace(
            driverPath,
            'test/spaces-alignment/atmosphere/runtime/feedgen-ng-e2e-browser.mjs',
          ) +
          '\nCOPY --from=builder /workspace/target/release/examples/space_interop_probe /usr/local/bin/space_interop_probe\n',
      )
      templateHashes['stacks/feedgen-ng-e2e-browser.Dockerfile'] =
        await sha256File(browserDockerfile)
    }
    failedStep = 'prepare-stack'
    const stackPath = join(atmosphere, 'stacks/feedgen-ng-e2e.yaml')
    const sourceStack = await readFile(stackPath, 'utf8')
    const stack = rustProbeSuites.has(options.suite)
      ? sourceStack.replace(
          'context: .\n      dockerfile: stacks/feedgen-ng-e2e-browser.Dockerfile',
          'context: ../stratos\n      dockerfile: ../atmosphereinabox/stacks/feedgen-ng-e2e-browser.Dockerfile',
        )
      : sourceStack
    await writeFile(stackPath, stack)

    if (options.suite === 'november-interop') {
      failedStep = 'prepare-november-webapp'
      const templates = join(
        workspace,
        'stratos/test/spaces-alignment/templates',
      )
      const webappStack = join(templates, 'november-webapp.yaml')
      const webappDefinition = join(
        templates,
        'november-webapp.definition.json',
      )
      const stack = await readFile(stackPath, 'utf8')
      if (stack.split('\nvolumes:\n').length !== 2)
        throw new Error('Sandbox stack does not contain one volume declaration')
      const service = (await readFile(webappStack, 'utf8'))
        .trimEnd()
        .split('\n')
        .map((line) => `  ${line}`)
        .join('\n')
      const ownerOrigin = `https://${NOVEMBER_INSPECTOR_OWNER_HANDLE}`
      const withWebapp = stack.replace('\nvolumes:\n', `\n${service}\n\nvolumes:\n`)
      await writeFile(
        stackPath,
        withWebapp.includes(ownerOrigin)
          ? withWebapp
          : withWebapp.replace(
              'IDENTITY_PRIVATE_ORIGINS: ',
              `IDENTITY_PRIVATE_ORIGINS: ${ownerOrigin},`,
            ),
      )

      const definitionPath = join(
        atmosphere,
        'stacks/feedgen-ng-e2e.definition.json',
      )
      const definition = JSON.parse(
        await readFile(definitionPath, 'utf8'),
      ) as Record<string, unknown[]>
      const extra = JSON.parse(
        await readFile(webappDefinition, 'utf8'),
      ) as Record<string, unknown[]>
      for (const key of ['services', 'routes'])
        definition[key].push(...extra[key])
      await writeFile(definitionPath, JSON.stringify(definition))
      templateHashes['stacks/november-webapp.yaml'] =
        await sha256File(webappStack)
      templateHashes['stacks/november-webapp.definition.json'] =
        await sha256File(webappDefinition)
    }

    if (referencePds) {
      const referenceImageId = referencePds.imageId
      const referenceStack = await readFile(
        join(
          workspace,
          'stratos/test/spaces-alignment/templates/reference-pds.yaml',
        ),
        'utf8',
      )
      if (!referenceStack.includes('${REFERENCE_PDS_IMAGE_ID}'))
        throw new Error('Reference PDS image placeholder is missing')
      await writeFile(
        stackPath,
        (await readFile(stackPath, 'utf8')).replace(
          '\nvolumes:\n',
          () =>
            '\n' +
            referenceStack
              .replace('${REFERENCE_PDS_IMAGE_ID}', referenceImageId)
              .split('\n')
              .map((line) => (line ? '  ' + line : line))
              .join('\n') +
            '\nvolumes:\n  feedgen-e2e-pds-reference-data: {}\n',
        ),
      )
      const definitionPath = join(
        atmosphere,
        'stacks/feedgen-ng-e2e.definition.json',
      )
      const definition = JSON.parse(
        await readFile(definitionPath, 'utf8'),
      ) as Record<string, unknown[]>
      const extraPath = join(
        workspace,
        'stratos/test/spaces-alignment/templates/reference-pds.definition.json',
      )
      const extra = JSON.parse(await readFile(extraPath, 'utf8')) as Record<
        string,
        unknown[]
      >
      for (const key of ['services', 'routes', 'secrets', 'volumeInit'])
        definition[key].push(...extra[key])
      const browser = (
        definition.services as Array<{
          service: string
          secretFiles?: unknown[]
        }>
      ).find((service) => service.service === 'feedgen-e2e-browser')!
      if (rustProbeSuites.has(options.suite)) {
        browser.secretFiles!.push({
          secret: 'feedgen-e2e-signing-key',
          name: 'probe-service-signing-key',
          uid: 1001,
          gid: 1001,
        })
      }
      browser.secretFiles!.push({
        secret: 'feedgen-e2e-reference-admin',
        name: 'reference-admin-password',
        uid: 1001,
        gid: 1001,
      })
      await writeFile(definitionPath, JSON.stringify(definition))
      const updatedStack = (await readFile(stackPath, 'utf8')).replace(
        'IDENTITY_PRIVATE_ORIGINS: ',
        'IDENTITY_PRIVATE_ORIGINS: https://reference-pds-e2e.atmosbox.test,https://faye.reference-pds-e2e.atmosbox.test,https://edward.reference-pds-e2e.atmosbox.test,https://rustfaye.reference-pds-e2e.atmosbox.test,https://rustedward.reference-pds-e2e.atmosbox.test,',
      )
      await writeFile(stackPath, updatedStack)
      templateHashes['stacks/reference-pds.yaml'] = await sha256File(
        join(
          workspace,
          'stratos/test/spaces-alignment/templates/reference-pds.yaml',
        ),
      )
      templateHashes['stacks/reference-pds.definition.json'] =
        await sha256File(extraPath)
    }

    if (options.suite === 'rust-production-interop') {
      await writeFile(
        stackPath,
        (await readFile(stackPath, 'utf8')).replace(
          "      STRATOS_PORT: '3100'",
          "      STRATOS_SPACE_HTTP_CREDENTIAL_TTL_SECONDS: '10'\n      STRATOS_PORT: '3100'",
        ),
      )
    }
    await runStep('create', aiab.bin, [
      'create',
      '--pds',
      '1',
      '--users-per-pds',
      '2',
      '--preset',
      'feedgen-ng-e2e',
      '--project',
      projectName,
      '--subnet',
      'auto',
    ])
    if (!existsSync(composeFile))
      throw new Error('Sandbox did not generate compose.yaml')
    const sandboxManifest = JSON.parse(
      await readFile(join(atmosphere, 'state/manifest.json'), 'utf8'),
    ) as { domain?: string }
    if (sandboxManifest.domain !== 'atmosbox.test')
      throw new Error(
        'Pinned sandbox domain differs from the OAuth route templates',
      )
    const pdsSecrets = JSON.parse(
      await readFile(join(atmosphere, 'state/pds1.secrets.json'), 'utf8'),
    ) as { adminPassword: string }
    await writeFile(
      join(atmosphere, 'state/browser-pds-admin'),
      pdsSecrets.adminPassword,
      { mode: 0o444 },
    )
    const secretFilesDir = join(
      atmosphere,
      'state/apps/feedgen-ng-e2e/secret-files',
    )
    const ordinarySecretName = existsSync(
      join(secretFilesDir, 'feedgen-e2e-ordinary-admin'),
    )
      ? 'feedgen-e2e-ordinary-admin'
      : 'ordinary-admin-password'
    const applicationSecrets = [
      'feedgen-e2e-browser-password',
      'feedgen-e2e-signing-key',
      'feedgen-e2e-storage-key',
      ordinarySecretName,
    ].map((secret) => join(secretFilesDir, secret))
    await labelContainerFiles(
      [join(atmosphere, 'state/browser-pds-admin'), ...applicationSecrets],
      atmosphere,
    )
    await runStep('check', aiab.bin, ['check'])
    await runStep('up', aiab.bin, ['up', '--build'])
    failedStep = 'verify-pds-images'
    const inspectService = async (service: string, image: string) => {
      const container = (
        await command(
          'docker',
          [
            'compose',
            '--file',
            composeFile,
            '--project-name',
            projectName,
            '--project-directory',
            atmosphere,
            'ps',
            '-q',
            service,
          ],
          atmosphere,
          childEnvironment,
        )
      ).output.trim()
      if (!container)
        throw new Error(`Missing running container for ${service}`)
      const actual = (
        await command(
          'docker',
          ['inspect', '--format', '{{.Image}}', container],
          atmosphere,
          childEnvironment,
        )
      ).output.trim()
      const expected = (
        await command(
          'docker',
          ['image', 'inspect', '--format', '{{.Id}}', image],
          atmosphere,
          childEnvironment,
        )
      ).output.trim()
      if (!/^sha256:[0-9a-f]{64}$/.test(actual) || actual !== expected)
        throw new Error(`Running ${service} image does not match ${image}`)
      return actual
    }
    const memberImageId = await inspectService('pds1', MEMBER_PDS_IMAGE)
    const ordinaryImageId = await inspectService(
      'feedgen-e2e-pds-ordinary',
      ORDINARY_PDS_IMAGE,
    )
    const referenceImageId = referencePds
      ? await inspectService('feedgen-e2e-pds-reference', referencePds.imageId)
      : undefined
    pdsServices = {
      primary: {
        service: 'pds1',
        image: MEMBER_PDS_IMAGE,
        imageId: memberImageId,
      },
      ordinary: {
        service: 'feedgen-e2e-pds-ordinary',
        image: ORDINARY_PDS_IMAGE,
        imageId: ordinaryImageId,
      },
      ...(referencePds
        ? {
            reference: {
              service: 'feedgen-e2e-pds-reference',
              imageId: referenceImageId,
              build: referencePds,
            },
          }
        : {}),
    }
    await runStep('seed', aiab.bin, ['seed'])
    failedStep = 'prepare-browser-accounts'
    const state = JSON.parse(
      await readFile(join(atmosphere, 'state/accounts.json'), 'utf8'),
    ) as {
      accounts?: Record<string, { did?: string; password?: string }>
    }
    const spacesAccounts = Object.fromEntries(
      Object.entries(state.accounts ?? {})
        .filter(([handle]) => /^user[12]\.pds1\./.test(handle))
        .map(([handle, account]) => [
          handle,
          { did: account.did, password: account.password },
        ]),
    )
    if (
      Object.keys(spacesAccounts).length !== 2 ||
      Object.values(spacesAccounts).some(
        (account) => !account.did || !account.password,
      )
    ) {
      throw new Error('AiaB did not seed both spaces PDS accounts')
    }
    const accounts = { ...spacesAccounts }
    if (options.suite === 'november-interop') {
      const owner = state.accounts?.[NOVEMBER_INSPECTOR_OWNER_HANDLE]
      if (!owner?.did || !owner.password)
        throw new Error('AiaB did not seed the spaces PDS inspector owner')
      accounts[NOVEMBER_INSPECTOR_OWNER_HANDLE] = {
        did: owner.did,
        password: owner.password,
      }
    }
    const browserAccounts = join(atmosphere, 'state/browser-accounts.json')
    await writeFile(browserAccounts, JSON.stringify({ accounts }), {
      mode: 0o444,
    })
    await chmod(browserAccounts, 0o444)
    for (const suite of suites) {
      failedStep = `suite:${suite.id}`
      console.log(`AiaB [suite:${suite.id}]`)
      try {
        results[suite.id] = await suite.run({
          sandboxDirectory: atmosphere,
          composeFile,
          projectName,
          scratchDirectory: workspace,
          ...(suite.id === 'november-interop'
            ? {
                recordJourneyReport: (report: JourneyReport) => {
                  novemberInterop = report
                },
              }
            : {}),
          runCommand: async (file, args, cwd) =>
            (await command(file, args, cwd, childEnvironment)).output,
        })
      } catch (error) {
        const reached = assertionsReachedBy(error)
        if (reached)
          assertionsReached[suite.id] = reached.filter((id) =>
            suite.requiredAssertions.includes(id),
          )
        throw error
      }
      validateAssertions(suite, results[suite.id])
    }
    failedStep = 'write-receipt'
    await enforceReportContents(options.reportDirectory)
    summary = {
      candidateSha: candidate,
      baseSha: base,
      evidenceMode: options.evidenceMode,
      ...(receipt
        ? {
            reviewedSha: receipt.candidateSha,
            reviews: summarizeReviews(receipt),
          }
        : {}),
      atmosphereSourceSha: pins.atmosphereInABox.revision,
      atmosphereFingerprint,
      templateHashes,
      referencePds,
      pdsServices,
      projectName,
      ...(novemberInterop ? { novemberInterop } : {}),
      suites: suites.map((suite) => ({
        id: suite.id,
        requiredAssertions: suite.requiredAssertions,
        ...(suite.coverage ? { coverage: suite.coverage } : {}),
        passed: results[suite.id].length,
        skipped: 0,
        failed: 0,
      })),
      steps,
    }
  } catch (error) {
    gateError = error
  }

  const cleanup: Record<string, unknown> = {}
  const cleanupErrors: Error[] = []
  if (existsSync(composeFile)) {
    try {
      await command(
        'docker',
        [
          'compose',
          '--file',
          composeFile,
          '--project-name',
          projectName,
          '--project-directory',
          atmosphere,
          'down',
          '--volumes',
          '--remove-orphans',
        ],
        atmosphere,
        childEnvironment,
      )
      cleanup.compose = { status: 'passed', exitCode: 0 }
    } catch (error) {
      const message = 'Cleanup command failed'
      cleanup.compose = { status: 'failed', error: message }
      cleanup.recoveryComposeFile = composeFile
      cleanupErrors.push(new Error(`Sandbox cleanup failed: ${message}`))
    }
  } else {
    cleanup.compose = { status: 'not-needed' }
  }
  for (const [imageKind, image] of [
    ['referenceImage', referencePds],
  ] as const) {
    if (image) {
      try {
        await command(
          'docker',
          ['image', 'rm', image.imageTag],
          atmosphere,
          childEnvironment,
        )
        cleanup[imageKind] = {
          status: 'passed',
          exitCode: 0,
          tag: image.imageTag,
        }
      } catch (error) {
        const message = 'Cleanup command failed'
        cleanup[imageKind] = {
          status: 'failed',
          error: message,
          tag: image.imageTag,
        }
        cleanupErrors.push(new Error(`PDS image cleanup failed: ${message}`))
      }
    }
  }
  cleanup.status = cleanupErrors.length === 0 ? 'passed' : 'failed'
  if (cleanupErrors.length > 0) {
    const cleanupError =
      cleanupErrors.length === 1
        ? cleanupErrors[0]
        : new AggregateError(cleanupErrors, 'Sandbox cleanup failed')
    gateError = gateError
      ? new AggregateError(
          [gateError, cleanupError],
          'Sandbox gate and cleanup failed',
        )
      : cleanupError
  }

  await enforceReportContents(options.reportDirectory)
  if (gateError) {
    await writeFile(
      join(options.reportDirectory, 'failure.json'),
      JSON.stringify(
        {
          candidateSha: candidate,
          baseSha: base,
          evidenceMode: options.evidenceMode,
          projectName,
          failedStep,
          completedSteps: steps,
          assertionsReached,
          ...(pdsServices ? { pdsServices } : {}),
          ...(novemberInterop ? { novemberInterop } : {}),
          error: 'Sandbox gate failed',
          cleanup,
        },
        null,
        2,
      ),
      { mode: 0o600 },
    )
    if (cleanup.status !== 'failed')
      await rm(workspace, { recursive: true, force: true })
    throw gateError
  }

  await writeFile(
    join(options.reportDirectory, 'receipt.json'),
    JSON.stringify({ ...summary, cleanup }, null, 2),
    { mode: 0o600 },
  )
  await rm(workspace, { recursive: true, force: true })
}

export async function enforceReportContents(directory: string): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true }))
    await rm(join(directory, entry.name), { recursive: true })
}

function summarizeReviews(
  receipt: ReviewReceipt,
): Record<
  string,
  { model: string; sessionId: string; evidenceRef: string; verdict: string }
> {
  return Object.fromEntries(
    (['standards', 'spec'] as const).map((kind) => [
      kind,
      {
        model: receipt.reviews[kind].model,
        sessionId: receipt.reviews[kind].sessionId,
        evidenceRef: receipt.reviews[kind].evidenceRef,
        verdict: receipt.reviews[kind].verdict,
      },
    ]),
  )
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  runSandbox(parseOptions(process.argv.slice(2))).catch((error) => {
    console.error('Sandbox gate failed')
    process.exitCode = 1
  })
}
