import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import {
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  MEMBER_PDS_IMAGE,
  ORDINARY_PDS_IMAGE,
  command,
  enforceReportContents,
  ensureSeparatePaths,
  installAtmosphereAssets,
  parseOptions,
  resolveAiabBinary,
  resolveEvidence,
  runSandbox,
  sanitizeOutput,
} from './run-sandbox.js'
import { loadNovemberSources } from './november/reference-host.js'
import type { NovemberSources } from './november/reference-host.js'

import { runScenario } from './scenarios/standard-credential-transport.driver.mjs'

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>()
  return { ...actual, readFile: vi.fn(actual.readFile) }
})

const temporary: string[] = []
const originalPath = process.env.PATH

async function directory(): Promise<string> {
  const path = await mkdtemp(join(tmpdir(), 'stratos-runner-test-'))
  temporary.push(path)
  return path
}

const REFERENCE_REVISION = '1f510f8e36a973f6fd055da349b586918805ae66'
const PROBED_DIGEST =
  'sha256:7edcfdfe1c6e2638de00b1d718d8702bce321389595711aab9f8008b3e269350'

// A manifest that names a different artifact and carries complete cutover
// evidence, so the runner can be exercised past its refusal.
function readyNovemberSources(): NovemberSources {
  return structuredClone(loadNovemberSources())
}

function defaultSourcePins() {
  return {
    atmosphereInABox: {
      version: '1.0.0',
      url: 'https://tangled.org/kandake.africa/atmosphereinabox',
      revision: 'e3b32aab6b177b9c6727ba42c9304397a800add4',
      releaseUrl:
        'https://github.com/Ashex/atmosphereinabox/releases/download/v1.0.0',
      assets: {},
      pdsImage: MEMBER_PDS_IMAGE,
    },
  }
}

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  process.env.PATH = originalPath
  delete process.env.RUNNER_TEST_WRONG_IMAGE
  delete process.env.RUNNER_TEST_FAIL_STEP
  delete process.env.RUNNER_TEST_REACHED_FAILURE
  delete process.env.RUNNER_TEST_NOVEMBER_FAILURE
  delete process.env.RUNNER_TEST_EMPTY_ASSERTIONS
  delete process.env.RUNNER_TEST_MISSING_ACCOUNT
  delete process.env.RUNNER_TEST_INVALID_ACCOUNT
  delete process.env.RUNNER_TEST_IMPOSTOR_ACCOUNT
  delete process.env.RUNNER_TEST_FAIL_PDS_BUILD
  delete process.env.RUNNER_TEST_DOCKER_LOG
  delete process.env.RUNNER_TEST_FAIL_CLEANUP
  delete process.env.COMPOSE_FILE
  delete process.env.COMPOSE_PROJECT_NAME
  delete process.env.RUNNER_TEST_DOCKER_CONFIG_PREFIX
  delete process.env.GITHUB_ACTIONS
  delete process.env.GITHUB_BASE_SHA
  await Promise.all(
    temporary
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true })),
  )
})

function git(repo: string, ...args: string[]): string {
  return execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8' }).trim()
}

function initializeRepo(repo: string): void {
  execFileSync('git', ['init', '-q', repo])
  git(repo, 'config', 'user.name', 'Spike Spiegel')
  git(repo, 'config', 'user.email', 'spike@example.test')
}

describe('sandbox preflight', () => {
  it('parses review and CI evidence modes', () => {
    const args = [
      '--sandbox-dir',
      '/tmp/aiab',
      '--source',
      '/tmp/source',
      '--suite',
      'baseline',
      '--report-dir',
      '/tmp/report',
      '--review-receipt',
      '/tmp/review.json',
    ]
    expect(parseOptions(args).suite).toBe('baseline')
    expect(parseOptions(args).evidenceMode).toBe('review')
    expect(() => parseOptions(args.slice(0, -2))).toThrow()
    expect(() => parseOptions([...args, '--suite', 'other'])).toThrow()
    expect(() =>
      parseOptions([...args.slice(0, 3), 'relative', ...args.slice(4)]),
    ).toThrow()
    expect(() =>
      parseOptions([...args.slice(0, 5), '--report-dir', ...args.slice(6)]),
    ).toThrow('Invalid argument')
    expect(() => parseOptions([...args, '--unknown', 'value'])).toThrow(
      'Invalid argument',
    )
    expect(() =>
      parseOptions([...args.slice(0, 5), 'bad/id', ...args.slice(6)]),
    ).toThrow('Invalid suite ID')
    expect(() =>
      parseOptions([...args, '--aiab-bin', 'relative/aiab']),
    ).toThrow('aiabBin must be an absolute path')
    expect(
      parseOptions([...args, '--aiab-bin', '/usr/local/bin/aiab']).aiabBin,
    ).toBe('/usr/local/bin/aiab')
    const ciArgs = args.slice(0, -2)
    delete process.env.GITHUB_ACTIONS
    expect(() => parseOptions([...ciArgs, '--ci-evidence'])).toThrow(
      'only valid in GitHub Actions',
    )
    process.env.GITHUB_ACTIONS = 'true'
    expect(parseOptions([...ciArgs, '--ci-evidence']).evidenceMode).toBe('ci')
    expect(() =>
      parseOptions([...ciArgs, '--ci-evidence', '--review-receipt', '/tmp/r']),
    ).toThrow('mutually exclusive')
    expect(() =>
      parseOptions([...ciArgs, '--ci-evidence', '--ci-evidence']),
    ).toThrow('Invalid argument')
  })

  it('resolves review and CI evidence against the candidate', async () => {
    const root = await directory()
    const repo = join(root, 'repo')
    await mkdir(repo)
    initializeRepo(repo)
    await writeFile(join(repo, 'first.txt'), 'first')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'First')
    const base = git(repo, 'rev-parse', 'HEAD')
    await writeFile(join(repo, 'second.txt'), 'second')
    git(repo, 'add', '.')
    git(repo, 'commit', '-qm', 'Second')
    const candidate = git(repo, 'rev-parse', 'HEAD')
    const reviewReceipt = join(root, 'review.json')
    await writeFile(
      reviewReceipt,
      JSON.stringify({
        candidateSha: candidate,
        baseSha: base,
        reviews: {
          standards: {
            model: 'gpt-6.1-sol',
            verdict: 'approved',
            reviewedSha: candidate,
            sessionId: 'standards',
            evidenceRef: 'private:standards',
            unresolvedBlockingFindings: 0,
          },
          spec: {
            model: 'gpt-6.1-sol',
            verdict: 'approved',
            reviewedSha: candidate,
            sessionId: 'spec',
            evidenceRef: 'private:spec',
            unresolvedBlockingFindings: 0,
          },
        },
      }),
    )
    const common = {
      sandboxDirectory: join(root, 'sandbox'),
      source: repo,
      suite: 'baseline',
      reportDirectory: join(root, 'report'),
    }
    await expect(
      resolveEvidence(
        { ...common, evidenceMode: 'review', reviewReceipt },
        repo,
      ),
    ).resolves.toMatchObject({ candidate, base })
    process.env.GITHUB_ACTIONS = 'true'
    process.env.GITHUB_BASE_SHA = base
    await expect(
      resolveEvidence({ ...common, evidenceMode: 'ci' }, repo),
    ).resolves.toMatchObject({ candidate, base, receipt: undefined })
    delete process.env.GITHUB_BASE_SHA
    await expect(
      resolveEvidence({ ...common, evidenceMode: 'ci' }, repo),
    ).resolves.toMatchObject({ candidate, base })
    process.env.GITHUB_BASE_SHA = 'f'.repeat(40)
    await expect(
      resolveEvidence({ ...common, evidenceMode: 'ci' }, repo),
    ).rejects.toThrow('Evidence base is not a commit')
  })

  it('rejects source, sandbox, or report aliasing and reused report paths', async () => {
    const root = await directory()
    const source = await directory()
    const sandbox = await directory()
    const options = {
      source,
      sandboxDirectory: sandbox,
      reportDirectory: join(root, 'report'),
      suite: 'baseline',
      evidenceMode: 'review' as const,
      reviewReceipt: join(root, 'review.json'),
    }
    await expect(ensureSeparatePaths(options)).resolves.toBeUndefined()
    await expect(
      ensureSeparatePaths({ ...options, reportDirectory: source }),
    ).rejects.toThrow()
    await expect(
      ensureSeparatePaths({ ...options, sandboxDirectory: source }),
    ).rejects.toThrow()
    await expect(
      ensureSeparatePaths({
        ...options,
        reportDirectory: join(source, 'private'),
      }),
    ).rejects.toThrow('must not alias or contain')
    await writeFile(options.reportDirectory, '')
    await expect(ensureSeparatePaths(options)).rejects.toThrow()
  })

  it('resolves and verifies the pinned aiab binary', async () => {
    const root = await directory()
    const sandbox = join(root, 'sandbox')
    const explicit = join(root, 'custom-aiab')
    const pathBinDir = join(root, 'path-bin')
    await mkdir(sandbox)
    await mkdir(pathBinDir)
    const writeFakeAiab = async (target: string, versionText: string) => {
      await writeFile(
        target,
        `#!/bin/sh\nif [ "$1" = "--version" ]; then echo "${versionText}"; fi\n`,
        { mode: 0o755 },
      )
    }
    await writeFakeAiab(explicit, 'aiab version v1.0.0')
    await writeFakeAiab(join(pathBinDir, 'aiab'), 'aiab version v1.0.0')
    const shadowingDir = join(root, 'shadow-path')
    await mkdir(join(shadowingDir, 'aiab'), { recursive: true })
    const pin = defaultSourcePins().atmosphereInABox
    await expect(
      resolveAiabBinary(sandbox, pin, explicit, ''),
    ).resolves.toEqual({
      bin: explicit,
      versionOutput: 'aiab version v1.0.0',
    })
    await expect(
      resolveAiabBinary(
        sandbox,
        pin,
        undefined,
        `${shadowingDir}:${pathBinDir}`,
      ),
    ).resolves.toEqual({
      bin: join(pathBinDir, 'aiab'),
      versionOutput: 'aiab version v1.0.0',
    })
    await expect(
      resolveAiabBinary(sandbox, pin, join(root, 'missing'), ''),
    ).rejects.toThrow('AiaB binary not found')
    await writeFakeAiab(explicit, 'aiab version v0.7.4')
    await expect(resolveAiabBinary(sandbox, pin, explicit, '')).rejects.toThrow(
      'Expected aiab version v1.0.0, got: aiab version v0.7.4',
    )
    await expect(
      resolveAiabBinary(
        sandbox,
        { ...pin, pdsImage: 'ghcr.io/bluesky-social/pds:0.4.208' },
        explicit,
        '',
      ),
    ).rejects.toThrow('Pinned AiaB pdsImage does not match MEMBER_PDS_IMAGE')

    const archiveStage = join(root, 'archive-stage')
    const archiveFile = join(root, 'aiab.tar.gz')
    await mkdir(archiveStage)
    await writeFakeAiab(join(archiveStage, 'aiab'), 'aiab version v1.0.0')
    execFileSync('tar', ['-czf', archiveFile, '-C', archiveStage, 'aiab'])
    const archiveBytes = await readFile(archiveFile)
    const archiveSha = createHash('sha256').update(archiveBytes).digest('hex')
    const osName = process.platform === 'darwin' ? 'darwin' : 'linux'
    const archName = process.arch === 'arm64' ? 'arm64' : 'amd64'
    const assetName = `aiab_v1.0.0_${osName}_${archName}.tar.gz`
    const fetchMock = vi.fn(
      async () => new Response(archiveBytes, { status: 200 }),
    )
    vi.stubGlobal('fetch', fetchMock)
    const downloadSandbox = join(root, 'download-sandbox')
    const downloadPin = { ...pin, assets: { [assetName]: archiveSha } }
    const downloaded = await resolveAiabBinary(
      downloadSandbox,
      downloadPin,
      undefined,
      '',
    )
    expect(downloaded.versionOutput).toBe('aiab version v1.0.0')
    expect(fetchMock).toHaveBeenCalledTimes(1)
    const cached = await resolveAiabBinary(
      downloadSandbox,
      downloadPin,
      undefined,
      '',
    )
    expect(cached).toEqual(downloaded)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await writeFakeAiab(downloaded.bin, 'aiab version tampered')
    const recovered = await resolveAiabBinary(
      downloadSandbox,
      downloadPin,
      undefined,
      '',
    )
    expect(recovered).toEqual(downloaded)
    expect(fetchMock).toHaveBeenCalledTimes(1)

    const nestedStage = join(root, 'nested-stage')
    const nestedArchive = join(root, 'aiab-nested.tar.gz')
    await mkdir(join(nestedStage, 'aiab_v1.0.0'), { recursive: true })
    await writeFakeAiab(
      join(nestedStage, 'aiab_v1.0.0/aiab'),
      'aiab version v1.0.0',
    )
    execFileSync('tar', [
      '-czf',
      nestedArchive,
      '-C',
      nestedStage,
      'aiab_v1.0.0',
    ])
    const nestedBytes = await readFile(nestedArchive)
    const nestedSha = createHash('sha256').update(nestedBytes).digest('hex')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(nestedBytes, { status: 200 })),
    )
    const nestedSandbox = join(root, 'nested-sandbox')
    const nestedResolved = await resolveAiabBinary(
      nestedSandbox,
      { ...pin, assets: { [assetName]: nestedSha } },
      undefined,
      '',
    )
    expect(nestedResolved.versionOutput).toBe('aiab version v1.0.0')
    expect(
      (await readdir(join(nestedSandbox, 'aiab-v1.0.0'))).filter((name) =>
        name.startsWith('extract-'),
      ),
    ).toEqual([])

    const emptyStage = join(root, 'empty-stage')
    const emptyArchive = join(root, 'aiab-empty.tar.gz')
    await mkdir(emptyStage)
    await writeFile(join(emptyStage, 'README.md'), 'no binary\n')
    execFileSync('tar', ['-czf', emptyArchive, '-C', emptyStage, 'README.md'])
    const emptyBytes = await readFile(emptyArchive)
    const emptySha = createHash('sha256').update(emptyBytes).digest('hex')
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(emptyBytes, { status: 200 })),
    )
    await expect(
      resolveAiabBinary(
        join(root, 'missing-bin-sandbox'),
        { ...pin, assets: { [assetName]: emptySha } },
        undefined,
        '',
      ),
    ).rejects.toThrow(
      `Downloaded AiaB ${assetName} does not contain an aiab binary`,
    )

    await expect(
      resolveAiabBinary(
        join(root, 'bad-sha-sandbox'),
        { ...pin, assets: { [assetName]: '0'.repeat(64) } },
        undefined,
        '',
      ),
    ).rejects.toThrow(`Downloaded AiaB ${assetName} SHA-256 differs`)
  })

  it('redacts command secrets before logging', () => {
    const output = sanitizeOutput(
      [
        'password=plain-secret',
        '{"token":"json-secret","safe":"value"}',
        'Authorization: Bearer bearer-secret',
        'https://example.test/callback?access_token=query-secret&safe=value',
      ].join('\n'),
    )
    expect(output).toContain('password=[REDACTED]')
    expect(output).toContain('"token":"[REDACTED]"')
    expect(output).toContain('"safe":"value"')
    expect(output).toContain('Authorization: Bearer [REDACTED]')
    expect(output).toContain('access_token=[REDACTED]&safe=value')
    expect(output).not.toContain('plain-secret')
    expect(output).not.toContain('json-secret')
    expect(output).not.toContain('bearer-secret')
    expect(output).not.toContain('query-secret')
  })

  it('clears metadata, non-metadata files, directories and links from reports', async () => {
    const root = await directory()
    await writeFile(join(root, 'receipt.json'), 'receipt secret')
    await writeFile(join(root, 'failure.json'), 'failure secret')
    await writeFile(join(root, 'candidate-source.tar'), 'canary')
    await mkdir(join(root, 'browser-assets'))
    await enforceReportContents(root)
    expect(await readdir(root)).toEqual([])
  })

  it.each([
    'adminPassword',
    'ADMIN_PASSWORD',
    'PDS_ADMIN_PASSWORD',
    'accessJwt',
    'access_jwt',
    'refreshJwt',
    'REFRESH_JWT',
    'privateKey',
    'private_key',
    'ORDINARY_PDS_JWT_SECRET',
    'ORDINARY_PDS_ROTATION_KEY',
    'PDS_PLC_ROTATION_KEY_K256_PRIVATE_KEY_HEX',
    'd',
    'p',
    'q',
    'dp',
    'dq',
    'qi',
    'k',
  ])('redacts %s canaries', (key) => {
    expect(
      sanitizeOutput(JSON.stringify({ [key]: 'canary secret' })),
    ).not.toContain('canary')
    expect(sanitizeOutput(`${key}=canary`)).not.toContain('canary')
  })

  it('redacts Basic credentials and PEM private keys', () => {
    expect(sanitizeOutput('Authorization: Basic canary')).not.toContain(
      'canary',
    )
    expect(
      sanitizeOutput(
        '-----BEGIN EC PRIVATE KEY-----\ncanary\n-----END EC PRIVATE KEY-----',
      ),
    ).not.toContain('canary')
  })

  it('retains a sanitized terminal failure when output is truncated', () => {
    const output = sanitizeOutput(
      `initial install output\n${'download progress\n'.repeat(600)}token=tail-secret\nfinal install failure`,
    )
    expect(output).toContain('initial install output')
    expect(output).toContain('[output truncated; showing beginning and end]')
    expect(output).toContain('token=[REDACTED]')
    expect(output).toContain('final install failure')
    expect(output).not.toContain('tail-secret')
    expect(output.length).toBeLessThanOrEqual(8_000)
  })

  it('treats nonzero child exits as failures', async () => {
    const cwd = await directory()
    await expect(
      command(process.execPath, ['-e', 'process.exit(7)'], cwd),
    ).rejects.toThrow('exited 7')
  })

  it('exports the reviewed candidate, runs the pinned sandbox steps, and writes a sanitized receipt', async () => {
    const root = await directory()
    const privateTemp = join(root, 'tmp')
    await mkdir(privateTemp)
    vi.stubEnv('TMPDIR', privateTemp)
    const candidateRepo = join(root, 'candidate')
    const sandboxRepo = join(root, 'sandbox')
    const bin = join(root, 'bin')
    const reportDirectory = join(root, 'report')
    await mkdir(candidateRepo)
    await mkdir(sandboxRepo)
    await mkdir(bin)
    initializeRepo(candidateRepo)
    initializeRepo(sandboxRepo)
    await writeFile(join(candidateRepo, 'README.md'), 'Faye baseline\n')
    git(candidateRepo, 'add', '.')
    git(candidateRepo, 'commit', '-qm', 'Add baseline')
    const baseSha = git(candidateRepo, 'rev-parse', 'HEAD')
    await mkdir(join(candidateRepo, 'test/spaces-alignment/scenarios'), {
      recursive: true,
    })
    await mkdir(join(candidateRepo, 'test/spaces-alignment/templates'), {
      recursive: true,
    })
    await writeFile(
      join(candidateRepo, 'test/spaces-alignment/scenarios/baseline.ts'),
      `export const suite = { id: 'baseline', requiredAssertions: ['browser-pass'], async run(context) {
        const output = await context.runCommand('docker', ['compose', '--file', context.composeFile, 'run'], context.sandboxDirectory)
        if (process.env.RUNNER_TEST_REACHED_FAILURE) throw Object.assign(new Error('Browser failed'), { reachedAssertions: ['browser-pass', 'secret-looking-word'] })
        if (!output.includes('browser-ok')) throw new Error('Browser failed')
        if (process.env.RUNNER_TEST_EMPTY_ASSERTIONS) return []
        return [{ id: 'browser-pass', status: 'passed' }]
      } }\n`,
    )
    await cp(
      new URL('./atmosphere', import.meta.url),
      join(candidateRepo, 'test/spaces-alignment/atmosphere'),
      { recursive: true },
    )
    await writeFile(
      join(
        candidateRepo,
        'test/spaces-alignment/scenarios/standard-credential-transport.ts',
      ),
      `export const suite = { id: 'standard-credential-transport', requiredAssertions: ['reference-pass'], async run() { return [{ id: 'reference-pass', status: 'passed' }] } }`,
    )
    await writeFile(
      join(
        candidateRepo,
        'test/spaces-alignment/scenarios/rust-production-interop.ts',
      ),
      `export const suite = { id: 'rust-production-interop', requiredAssertions: ['rust-pass'], async run() { return [{ id: 'rust-pass', status: 'passed' }] } }`,
    )
    await writeFile(
      join(
        candidateRepo,
        'test/spaces-alignment/scenarios/november-interop.ts',
      ),
      `export const suite = { id: 'november-interop', requiredAssertions: ['journey-pass', 'journey-followup'], async run(context) {
        const failed = process.env.RUNNER_TEST_NOVEMBER_FAILURE
        const evidence = [{ id: 'journey-pass', tier: 'pinned-host', observation: 'Read observed', artifact: 'browser' }]
        if (!failed) evidence.push({ id: 'journey-followup', tier: 'pinned-host', observation: 'Feed observed', artifact: 'browser' })
        context.recordJourneyReport({ outstanding: failed ? ['journey-followup'] : [], evidence, failedGroups: failed ? ['feed'] : [] })
        if (failed) throw Object.assign(new Error('November failed with secret-looking-word'), { reachedAssertions: ['journey-pass'] })
        return evidence.map(({ id }) => ({ id, status: 'passed' }))
      } }`,
    )
    for (const file of [
      'reference-pds.yaml',
      'reference-pds.definition.json',
      'november-webapp.yaml',
      'november-webapp.definition.json',
    ]) {
      await writeFile(
        join(candidateRepo, 'test/spaces-alignment/templates', file),
        await readFile(new URL('./templates/' + file, import.meta.url)),
      )
    }
    await mkdir(join(candidateRepo, 'stratos-feedgen-ng'))
    await writeFile(
      join(candidateRepo, 'stratos-feedgen-ng/Dockerfile'),
      await readFile(
        new URL('../../stratos-feedgen-ng/Dockerfile', import.meta.url),
      ),
    )
    git(candidateRepo, 'add', '.')
    git(candidateRepo, 'commit', '-qm', 'Add candidate')
    await writeFile(join(candidateRepo, 'README.md'), 'Faye reviewed update\n')
    git(candidateRepo, 'add', 'README.md')
    git(candidateRepo, 'commit', '-qm', 'Refine candidate')
    const candidateSha = git(candidateRepo, 'rev-parse', 'HEAD')
    git(candidateRepo, 'checkout', '-qb', 'unrelated', baseSha)
    await writeFile(join(candidateRepo, 'unrelated.txt'), 'Different branch\n')
    git(candidateRepo, 'add', 'unrelated.txt')
    git(candidateRepo, 'commit', '-qm', 'Unrelated review base')
    const unrelatedSha = git(candidateRepo, 'rev-parse', 'HEAD')
    git(candidateRepo, 'checkout', '-q', candidateSha)
    git(
      candidateRepo,
      'tag',
      '-a',
      '-m',
      'Annotated review base',
      'review-base',
      baseSha,
    )
    const tagSha = git(candidateRepo, 'rev-parse', 'review-base')

    await mkdir(join(sandboxRepo, 'stacks'))
    await mkdir(join(sandboxRepo, 'runtime'))
    await mkdir(join(sandboxRepo, 'compose'))
    await writeFile(
      join(sandboxRepo, 'compose/pds.yaml'),
      `services:\n  pds1:\n    image: ${MEMBER_PDS_IMAGE}\n`,
    )
    await writeFile(
      join(sandboxRepo, 'stacks/feedgen-ng-e2e.yaml'),
      'services: {}\n',
    )
    await writeFile(
      join(sandboxRepo, 'stacks/feedgen-ng-e2e.definition.json'),
      '{}\n',
    )
    await writeFile(
      join(sandboxRepo, 'stacks/feedgen-ng-e2e-clubhouse.yaml'),
      'services: {}\n',
    )
    await writeFile(
      join(sandboxRepo, 'runtime/feedgen-ng-e2e-browser.mjs'),
      'console.log("original")\n',
    )
    await writeFile(
      join(sandboxRepo, 'stacks/feedgen-ng-e2e-clubhouse.definition.json'),
      '{}\n',
    )
    await writeFile(
      join(sandboxRepo, 'stacks/feedgen-ng-e2e-browser.Dockerfile'),
      'FROM browser\nCOPY runtime/feedgen-ng-e2e-browser.mjs /runner/driver.mjs\n',
    )
    await writeFile(join(sandboxRepo, 'stacks/components.json'), '[]')
    await writeFile(join(sandboxRepo, 'stacks/presets.json'), '{}')
    const installFixture = join(root, 'install-fixture')
    await cp(sandboxRepo, installFixture, { recursive: true })
    const assets = new URL('./atmosphere', import.meta.url).pathname
    const installed = await installAtmosphereAssets(assets, installFixture)
    expect(await installAtmosphereAssets(assets, installFixture)).toEqual(
      installed,
    )
    await writeFile(join(installFixture, 'compose/pds.yaml'), 'unrelated drift')
    await expect(
      installAtmosphereAssets(assets, installFixture),
    ).rejects.toThrow('missing or ambiguous')
    const sourcePins = defaultSourcePins()
    const revision = sourcePins.atmosphereInABox.revision
    const reviewReceipt = join(root, 'review.json')
    const review = {
      candidateSha,
      baseSha,
      reviews: {
        standards: {
          model: 'gpt-5.6-terra',
          verdict: 'approved',
          reviewedSha: candidateSha,
          sessionId: 'standards-faye',
          evidenceRef: 'private:standards-faye',
          unresolvedBlockingFindings: 0,
        },
        spec: {
          model: 'gpt-5.6-terra',
          verdict: 'approved',
          reviewedSha: candidateSha,
          sessionId: 'spec-faye',
          evidenceRef: 'private:spec-faye',
          unresolvedBlockingFindings: 0,
        },
      },
    }
    await writeFile(reviewReceipt, JSON.stringify(review))
    const accountLabels: string[] = []
    await expect(
      runScenario({
        open: async () => ({ close: async () => {} }),
        prepare: async (_browser, name) => {
          accountLabels.push(name)
          if (accountLabels.length === 2)
            throw new Error('Reference account labels captured')
          return {
            account: { did: `did:plc:${name}`, seedText: name },
            page: name,
          }
        },
        delegation: async () => {
          throw new Error('No exchange expected while capturing labels')
        },
        remove: async () => {
          throw new Error('No removal expected while capturing labels')
        },
      }),
    ).rejects.toThrow('Reference account labels captured')
    expect(accountLabels).toEqual(['faye', 'edward'])
    const referenceOrigins = [
      'https://reference-pds-e2e.atmosbox.test',
      ...[...accountLabels, 'rustfaye', 'rustedward'].map(
        (name) => `https://${name}.reference-pds-e2e.atmosbox.test`,
      ),
      'https://pds1.atmosbox.test',
      'https://user1.pds1.atmosbox.test',
      'https://user2.pds1.atmosbox.test',
      'https://motoko.pds1.atmosbox.test',
      'https://batou.pds1.atmosbox.test',
      'https://asuka.pds1.atmosbox.test',
      'https://pds-ordinary-e2e.atmosbox.test',
      'https://user1.pds-ordinary-e2e.atmosbox.test',
      'https://user2.pds-ordinary-e2e.atmosbox.test',
    ]
    const fakeAiab = `#!/usr/bin/env node
const fs = require('node:fs')
const assert = require('node:assert/strict')
const args = process.argv.slice(2)
if (args[0] === '--version') {
  console.log('aiab version v1.0.0')
  process.exit(0)
}
assert.ok(process.env.DOCKER_CONFIG?.startsWith(process.env.RUNNER_TEST_DOCKER_CONFIG_PREFIX))
assert.equal(fs.statSync(process.env.DOCKER_CONFIG).mode & 0o777, 0o700)
assert.equal(process.env.COMPOSE_FILE, undefined)
assert.equal(process.env.COMPOSE_PROJECT_NAME, undefined)
if (args[0] === 'init') {
  assert.deepEqual(args, ['init', '.'])
  fs.mkdirSync('compose', { recursive: true })
  fs.mkdirSync('stacks', { recursive: true })
  fs.mkdirSync('runtime', { recursive: true })
  fs.writeFileSync('compose/pds.yaml', 'services:\\n  pds1:\\n    image: ${MEMBER_PDS_IMAGE}\\n')
  fs.writeFileSync('stacks/feedgen-ng-e2e.yaml', 'services: {}\\n')
  fs.writeFileSync('stacks/feedgen-ng-e2e.definition.json', '{}\\n')
  fs.writeFileSync('stacks/feedgen-ng-e2e-browser.Dockerfile', 'FROM browser\\nCOPY runtime/feedgen-ng-e2e-browser.mjs /runner/driver.mjs\\n')
  fs.writeFileSync('runtime/feedgen-ng-e2e-browser.mjs', 'console.log("original")\\n')
  fs.writeFileSync('stacks/components.json', '[]')
  fs.writeFileSync('stacks/presets.json', '{}')
  process.exit(0)
}
if (args[0] === 'create') {
  assert.deepEqual(args.slice(0, -3), [
    'create', '--pds', '1', '--users-per-pds', '2',
    '--preset', 'feedgen-ng-e2e', '--project'
  ])
  assert.match(args.at(-3), /^stratos-[0-9a-f]{12}$/)
  assert.deepEqual(args.slice(-2), ['--subnet', 'auto'])
  const components = JSON.parse(fs.readFileSync('stacks/components.json', 'utf8'))
  assert.ok(fs.readFileSync('compose/pds.yaml', 'utf8').includes('${MEMBER_PDS_IMAGE}'))
  assert.ok(components.some(component => component.application === 'feedgen-ng-e2e'))
  assert.equal(components.filter(component => component.application === 'feedgen-ng-e2e').length, 1)
  const presets = JSON.parse(fs.readFileSync('stacks/presets.json', 'utf8'))
  assert.deepEqual(presets['feedgen-ng-e2e'], {
    applications: ['lexicon-authority', 'feedgen-ng-e2e']
  })
}
if (args[0] === 'check') {
  assert.deepEqual(args, ['check'])
  const stack = fs.readFileSync('compose.yaml', 'utf8')
  assert.ok(stack.startsWith('# orchestration fixture'))
  const browserDockerfile = fs.readFileSync('stacks/feedgen-ng-e2e-browser.Dockerfile', 'utf8')
  if (browserDockerfile.includes('AS builder')) {
    assert.ok(stack.includes('context: ../stratos\\n      dockerfile: ../atmosphereinabox/stacks/feedgen-ng-e2e-browser.Dockerfile'))
    assert.ok(stack.includes("STRATOS_SPACE_HTTP_CREDENTIAL_TTL_SECONDS: '10'"))
    assert.ok(browserDockerfile.includes('RUN cargo build --locked --release --package stratos-feedgen-ng --example space_interop_probe'))
    assert.ok(browserDockerfile.includes('COPY --from=builder /workspace/target/release/examples/space_interop_probe /usr/local/bin/space_interop_probe'))
    assert.ok(browserDockerfile.includes('COPY --chown=pwuser:pwuser test/spaces-alignment/atmosphere/runtime/feedgen-ng-e2e-browser.mjs /runner/feedgen-ng-e2e-browser.mjs'))
    const definition = JSON.parse(fs.readFileSync('stacks/feedgen-ng-e2e.definition.json', 'utf8'))
    assert.ok(definition.services.find(s => s.service === 'feedgen-e2e-browser').secretFiles.some(s => s.name === 'probe-service-signing-key' && s.secret === 'feedgen-e2e-signing-key' && s.uid === 1001 && s.gid === 1001))
  } else {
    assert.ok(!stack.includes('STRATOS_SPACE_HTTP_CREDENTIAL_TTL_SECONDS'))
  }
  assert.ok(stack.includes('pds1:'))
  assert.ok(stack.includes('feedgen-e2e-pds-ordinary:'))
  assert.ok(stack.includes('${ORDINARY_PDS_IMAGE}'))
  assert.ok(!stack.includes('SPACES_PDS_IMAGE_ID'))
  const origins = stack.match(/IDENTITY_PRIVATE_ORIGINS: (.+)/)[1].split(',')
  if (stack.includes('feedgen-e2e-pds-reference:')) {
    assert.deepEqual(origins, [
      ...${JSON.stringify(referenceOrigins.slice(0, 5))},
      ...${JSON.stringify(referenceOrigins.slice(5))}
    ])
    const reference = fs.readFileSync('../stratos/test/spaces-alignment/templates/reference-pds.yaml', 'utf8')
      .replace('\${REFERENCE_PDS_IMAGE_ID}', stack.includes('sha256:${'b'.repeat(64)}') ? 'sha256:${'b'.repeat(64)}' : 'sha256:${'c'.repeat(64)}')
      .split('\\n')
      .map(line => line ? '  ' + line : line)
      .join('\\n')
    assert.ok(stack.includes('\\n' + reference + '\\nvolumes:\\n  feedgen-e2e-pds-reference-data: {}\\n'), 'Preserve the entire reference template, including every Compose shell escape')
  } else {
    assert.deepEqual(origins, ${JSON.stringify(referenceOrigins.slice(5))})
  }
}
if (args[0] === 'up') assert.deepEqual(args, ['up', '--build'])
if (args[0] === 'seed') assert.deepEqual(args, ['seed'])
if (process.env.RUNNER_TEST_FAIL_STEP && process.argv.includes(process.env.RUNNER_TEST_FAIL_STEP)) {
  console.error('password=synthetic-secret')
  process.exit(7)
}
if (args[0] === 'create') {
  fs.writeFileSync('compose.yaml', '# orchestration fixture' + String.fromCharCode(10) + fs.readFileSync('compose/pds.yaml', 'utf8') + fs.readFileSync('stacks/feedgen-ng-e2e.yaml', 'utf8'))
  fs.mkdirSync('state/apps/feedgen-ng-e2e/secret-files', { recursive: true })
  fs.writeFileSync('state/pds1.secrets.json', JSON.stringify({adminPassword: 'synthetic-admin'}))
  for (const secret of ['feedgen-e2e-browser-password', 'feedgen-e2e-signing-key', 'feedgen-e2e-storage-key', 'feedgen-e2e-ordinary-admin'])
    fs.writeFileSync('state/apps/feedgen-ng-e2e/secret-files/' + secret, 'synthetic-secret')
  fs.writeFileSync('state/manifest.json', JSON.stringify({
    domain: process.env.RUNNER_TEST_WRONG_DOMAIN ? 'atmosbox.internal' : 'atmosbox.test'
  }))
}
if (args[0] === 'seed') {
  fs.mkdirSync('state', { recursive: true })
  fs.writeFileSync('state/accounts.json', JSON.stringify({ accounts: {
    'user1.pds1.atmosbox.test': { did: 'did:plc:motoko', password: 'synthetic-alpha', phase: 'ready' },
    ...(process.env.RUNNER_TEST_MISSING_ACCOUNT ? {} : {
    'user2.pds1.atmosbox.test': { did: process.env.RUNNER_TEST_INVALID_ACCOUNT ? '' : 'did:plc:batou', password: 'synthetic-unused-alpha' }
    }),
    ...(process.env.RUNNER_TEST_IMPOSTOR_ACCOUNT ? {
      'user3.pds1.atmosbox.test': { did: 'did:plc:jet', password: 'synthetic-three' },
      'user2.pdsX.atmosbox.test': { did: 'did:plc:jet', password: 'synthetic-three' },
      'prefix-user1.pds1.atmosbox.test': { did: 'did:plc:jet', password: 'synthetic-three' }
    } : {})
  } }))
}
`
    const fakeDocker = `#!/usr/bin/env node
const fs = require('node:fs')
const assert = require('node:assert/strict')
const args = process.argv.slice(2)
assert.ok(process.env.DOCKER_CONFIG?.startsWith(process.env.RUNNER_TEST_DOCKER_CONFIG_PREFIX))
assert.equal(fs.statSync(process.env.DOCKER_CONFIG).mode & 0o777, 0o700)
assert.equal(process.env.COMPOSE_FILE, undefined)
assert.equal(process.env.COMPOSE_PROJECT_NAME, undefined)
if (args.includes('build')) {
  assert.ok(args.includes('--progress'))
  assert.ok(args.includes('plain'))
  fs.appendFileSync(process.env.RUNNER_TEST_DOCKER_LOG, 'build ' + process.env.DOCKER_CONFIG + '\\n')
}
if (args.includes('ps') && args.includes('-q')) {
  console.log(args.at(-1))
} else if (args[0] === 'inspect') {
  const svc = args.at(-1)
  if (svc === 'pds1') {
    console.log('sha256:' + (process.env.RUNNER_TEST_WRONG_IMAGE ? 'd' : 'a').repeat(64))
  } else if (svc === 'feedgen-e2e-pds-ordinary') {
    console.log('sha256:' + 'e'.repeat(64))
  } else {
    console.log(fs.readFileSync('compose.yaml', 'utf8').match(/image: (sha256:[a-f0-9]{64})/)[1])
  }
} else if (args[0] === 'image' && args[1] === 'inspect') {
  const image = args.at(-1)
  if (image === '${MEMBER_PDS_IMAGE}') console.log('sha256:' + 'a'.repeat(64))
  else if (image === '${ORDINARY_PDS_IMAGE}') console.log('sha256:' + 'e'.repeat(64))
  else console.log(image)
} else if (args.includes('ps')) {
  assert.ok(args.includes('--all'))
  assert.ok(args.includes('--format'))
  assert.ok(args.includes('json'))
  fs.appendFileSync(process.env.RUNNER_TEST_DOCKER_LOG, 'ps ' + process.env.DOCKER_CONFIG + '\\n')
  console.log(JSON.stringify([{ Service: 'feedgen-e2e-rust', State: 'exited', Status: 'Exited (1)' }]))
}
if (args.includes('run')) {
  const composeFile = args[args.indexOf('--file') + 1]
  assert.ok(composeFile.endsWith('/compose.yaml'))
  assert.ok(fs.existsSync(composeFile))
  assert.equal(fs.statSync('state/browser-accounts.json').mode & 0o777, 0o444)
  const accounts = JSON.parse(fs.readFileSync('state/browser-accounts.json', 'utf8')).accounts
  assert.equal(Object.keys(accounts).length, 2)
  assert.deepEqual(accounts['user1.pds1.atmosbox.test'], {
    did: 'did:plc:motoko',
    password: 'synthetic-alpha'
  })
  assert.equal(accounts['user2.pds1.atmosbox.test'].password, 'synthetic-unused-alpha')
  console.log('browser-ok')
}
if (args.includes('down')) {
  const composeFile = args[args.indexOf('--file') + 1]
  assert.ok(composeFile.endsWith('/compose.yaml'))
  assert.ok(fs.existsSync(composeFile))
  assert.ok(args.includes('--project-name'))
  assert.ok(args.includes('--volumes'))
  assert.ok(args.includes('--remove-orphans'))
  fs.appendFileSync(process.env.RUNNER_TEST_DOCKER_LOG, process.env.DOCKER_CONFIG + '\\n')
  if (process.env.RUNNER_TEST_FAIL_CLEANUP) process.exit(9)
}
if (args[0] === 'image' && args[1] === 'rm') {
  assert.match(args[2], /^stratos-spaces-pds-[0-9a-f-]+:local$/)
  fs.appendFileSync(process.env.RUNNER_TEST_DOCKER_LOG, 'image rm ' + args[2] + '\\n')
  if (process.env.RUNNER_TEST_FAIL_IMAGE) process.exit(8)
}
`
    await writeFile(join(bin, 'aiab'), fakeAiab, { mode: 0o755 })
    await writeFile(join(bin, 'docker'), fakeDocker, { mode: 0o755 })
    await writeFile(join(bin, 'selinuxenabled'), '#!/bin/sh\nexit 1\n', {
      mode: 0o755,
    })
    process.env.PATH = `${bin}:${originalPath}`
    process.env.COMPOSE_FILE = '/unsafe/inherited-compose.yaml'
    process.env.COMPOSE_PROJECT_NAME = 'unsafe-project'
    const dockerLog = join(root, 'docker.log')
    process.env.RUNNER_TEST_DOCKER_LOG = dockerLog
    process.env.RUNNER_TEST_DOCKER_CONFIG_PREFIX = join(
      tmpdir(),
      'stratos-spaces-alignment-',
    )
    const options = {
      sandboxDirectory: join(root, 'sandbox-checkout'),
      source: candidateRepo,
      suite: 'baseline',
      reportDirectory,
      evidenceMode: 'review' as const,
      reviewReceipt,
    }
    const dependencies = {
      sourcePins,
      runnerSource: candidateRepo,
      async buildPds() {
        if (process.env.RUNNER_TEST_FAIL_PDS_BUILD)
          throw new Error('docker build failed with exit 17')
        return {
          sourceSha: 'd'.repeat(40),
          dockerfileSha256: 'e'.repeat(64),
          lockfileSha256: 'f'.repeat(64),
          imageId: `sha256:${'a'.repeat(64)}`,
          imageTag:
            'stratos-spaces-pds-00000000-0000-0000-0000-000000000000:local',
          baseImages: [`sha256:${'b'.repeat(64)}`],
          buildExitCode: 0 as const,
        }
      },
    }
    await writeFile(
      reviewReceipt,
      JSON.stringify({ ...review, baseSha: candidateSha }),
    )
    await expect(runSandbox(options, dependencies)).rejects.toThrow(
      'distinct full Git SHAs',
    )
    await writeFile(
      reviewReceipt,
      JSON.stringify({ ...review, baseSha: unrelatedSha }),
    )
    await expect(runSandbox(options, dependencies)).rejects.toThrow(
      'ancestor of the candidate',
    )
    await writeFile(
      reviewReceipt,
      JSON.stringify({ ...review, baseSha: 'a'.repeat(40) }),
    )
    await expect(runSandbox(options, dependencies)).rejects.toThrow(
      'not a commit',
    )
    await writeFile(
      reviewReceipt,
      JSON.stringify({ ...review, baseSha: tagSha }),
    )
    await expect(runSandbox(options, dependencies)).rejects.toThrow(
      'not a commit',
    )
    await writeFile(reviewReceipt, JSON.stringify(review))
    await expect(
      runSandbox(options, { ...dependencies, runnerSource: sandboxRepo }),
    ).rejects.toThrow('Runner must execute from the candidate checkout')
    await expect(
      runSandbox({ ...options, suite: 'unknown' }, dependencies),
    ).rejects.toThrow('Unknown or unavailable suite')
    await writeFile(join(candidateRepo, 'README.md'), 'Dirty candidate\n')
    await expect(runSandbox(options, dependencies)).rejects.toThrow(
      'Candidate work is dirty',
    )
    git(candidateRepo, 'checkout', '--', 'README.md')
    await writeFile(
      join(candidateRepo, 'untracked.txt'),
      'Untracked candidate\n',
    )
    await expect(runSandbox(options, dependencies)).rejects.toThrow(
      'Candidate work is dirty',
    )
    await rm(join(candidateRepo, 'untracked.txt'))
    await mkdir(reportDirectory)
    await expect(runSandbox(options, dependencies)).rejects.toThrow(
      'Report directory already exists',
    )
    await rm(reportDirectory, { recursive: true })
    process.env.RUNNER_TEST_FAIL_STEP = 'create'
    const createFailedReport = join(root, 'create-failed-report')
    await expect(
      runSandbox(
        { ...options, reportDirectory: createFailedReport },
        dependencies,
      ),
    ).rejects.toThrow('aiab create exited 7')
    const createFailure = JSON.parse(
      await readFile(join(createFailedReport, 'failure.json'), 'utf8'),
    )
    expect(createFailure.failedStep).toBe('create')
    expect(createFailure.completedSteps).toEqual([])
    expect(JSON.stringify(createFailure)).not.toContain('synthetic-secret')
    delete process.env.RUNNER_TEST_FAIL_STEP
    process.env.RUNNER_TEST_FAIL_STEP = 'up'
    const upFailedReport = join(root, 'up-failed-report')
    await expect(
      runSandbox({ ...options, reportDirectory: upFailedReport }, dependencies),
    ).rejects.toThrow('aiab up exited 7')
    const upFailure = JSON.parse(
      await readFile(join(upFailedReport, 'failure.json'), 'utf8'),
    )
    expect(upFailure.failedStep).toBe('up')
    expect(
      upFailure.completedSteps.map((step: { name: string }) => step.name),
    ).toEqual(['create', 'check'])
    const upDiagnostics = await readFile(dockerLog, 'utf8')
    expect(upDiagnostics).toContain('build ')
    expect(upDiagnostics).toContain('ps ')
    expect(JSON.stringify(upFailure)).not.toContain('build-secret')
    expect(JSON.stringify(upFailure)).not.toContain('Exited (1)')
    delete process.env.RUNNER_TEST_FAIL_STEP
    process.env.RUNNER_TEST_WRONG_DOMAIN = '1'
    const wrongDomainReport = join(root, 'wrong-domain-report')
    await expect(
      runSandbox(
        { ...options, reportDirectory: wrongDomainReport },
        dependencies,
      ),
    ).rejects.toThrow(
      'Pinned sandbox domain differs from the OAuth route templates',
    )
    const wrongDomainFailure = JSON.parse(
      await readFile(join(wrongDomainReport, 'failure.json'), 'utf8'),
    )
    expect(
      wrongDomainFailure.completedSteps.map(
        (step: { name: string }) => step.name,
      ),
    ).toEqual(['create'])
    delete process.env.RUNNER_TEST_WRONG_DOMAIN
    process.env.RUNNER_TEST_EMPTY_ASSERTIONS = '1'
    await expect(
      runSandbox(
        { ...options, reportDirectory: join(root, 'empty-report') },
        dependencies,
      ),
    ).rejects.toThrow('returned zero assertions')
    delete process.env.RUNNER_TEST_EMPTY_ASSERTIONS
    process.env.RUNNER_TEST_MISSING_ACCOUNT = '1'
    await expect(
      runSandbox(
        { ...options, reportDirectory: join(root, 'missing-account-report') },
        dependencies,
      ),
    ).rejects.toThrow('did not seed both spaces PDS accounts')
    delete process.env.RUNNER_TEST_MISSING_ACCOUNT
    process.env.RUNNER_TEST_INVALID_ACCOUNT = '1'
    await expect(
      runSandbox(
        { ...options, reportDirectory: join(root, 'invalid-account-report') },
        dependencies,
      ),
    ).rejects.toThrow('did not seed both spaces PDS accounts')
    delete process.env.RUNNER_TEST_INVALID_ACCOUNT
    process.env.RUNNER_TEST_IMPOSTOR_ACCOUNT = '1'
    await runSandbox(
      { ...options, reportDirectory: join(root, 'impostor-account-report') },
      dependencies,
    )
    delete process.env.RUNNER_TEST_IMPOSTOR_ACCOUNT
    await runSandbox(options, dependencies)
    const receipt = JSON.parse(
      await readFile(join(reportDirectory, 'receipt.json'), 'utf8'),
    )
    expect(await readdir(reportDirectory)).toEqual(['receipt.json'])
    expect(receipt.candidateSha).toBe(candidateSha)
    expect(receipt.baseSha).toBe(baseSha)
    expect(receipt.atmosphereSourceSha).toBe(revision)
    expect(receipt.atmosphereFingerprint).toMatch(/^[0-9a-f]{64}$/)
    expect(receipt.templateHashes['stacks/feedgen-ng-e2e.yaml']).toMatch(
      /^[0-9a-f]{64}$/,
    )
    expect(
      receipt.templateHashes['runtime/feedgen-ng-e2e-browser.mjs'],
    ).toMatch(/^[0-9a-f]{64}$/)
    expect(
      receipt.templateHashes['stacks/feedgen-ng-e2e.definition.json'],
    ).toMatch(/^[0-9a-f]{64}$/)
    expect(receipt.reviews).toEqual({
      standards: {
        model: 'gpt-5.6-terra',
        verdict: 'approved',
        sessionId: 'standards-faye',
        evidenceRef: 'private:standards-faye',
      },
      spec: {
        model: 'gpt-5.6-terra',
        verdict: 'approved',
        sessionId: 'spec-faye',
        evidenceRef: 'private:spec-faye',
      },
    })
    expect(receipt.suites).toEqual([
      {
        id: 'baseline',
        requiredAssertions: ['browser-pass'],
        passed: 1,
        skipped: 0,
        failed: 0,
      },
    ])
    expect(receipt.steps.map((step: { name: string }) => step.name)).toEqual([
      'create',
      'check',
      'up',
      'seed',
    ])
    expect(receipt.cleanup).toEqual({
      status: 'passed',
      compose: { status: 'passed', exitCode: 0 },
    })
    expect(receipt.evidenceMode).toBe('review')
    expect(receipt.reviews).toBeDefined()
    expect(JSON.stringify(receipt)).not.toContain('synthetic-alpha')
    expect((await stat(reportDirectory)).mode & 0o777).toBe(0o700)
    const dockerConfigs = (await readFile(dockerLog, 'utf8')).trim().split('\n')
    expect(dockerConfigs).toHaveLength(9)
    expect(
      dockerConfigs.filter((line) => line.startsWith('build ')),
    ).toHaveLength(1)
    expect(
      dockerConfigs.filter((line) => line.startsWith('image rm ')),
    ).toHaveLength(0)
    process.env.GITHUB_ACTIONS = 'true'
    process.env.GITHUB_BASE_SHA = baseSha
    await runSandbox(
      {
        ...options,
        reportDirectory: join(root, 'ci-report'),
        evidenceMode: 'ci',
        reviewReceipt: undefined,
      },
      dependencies,
    )
    const ciReceipt = JSON.parse(
      await readFile(join(root, 'ci-report', 'receipt.json'), 'utf8'),
    )
    expect(ciReceipt.evidenceMode).toBe('ci')
    expect(ciReceipt.reviews).toBeUndefined()
    expect(ciReceipt.reviewedSha).toBeUndefined()
    expect(ciReceipt.atmosphereFingerprint).toBe(receipt.atmosphereFingerprint)
    delete process.env.GITHUB_ACTIONS
    delete process.env.GITHUB_BASE_SHA

    process.env.RUNNER_TEST_WRONG_IMAGE = '1'
    await expect(
      runSandbox(
        { ...options, reportDirectory: join(root, 'wrong-image') },
        dependencies,
      ),
    ).rejects.toThrow('Running pds1 image does not match')
    delete process.env.RUNNER_TEST_WRONG_IMAGE

    const unbuildableSources = readyNovemberSources()
    delete unbuildableSources.referenceHost.sha256[
      unbuildableSources.referenceHost.dockerfile
    ]
    await expect(
      runSandbox(
        {
          ...options,
          suite: 'standard-credential-transport',
          reportDirectory: join(root, 'unready-reference-manifest'),
        },
        { ...dependencies, novemberSources: unbuildableSources },
      ),
    ).rejects.toThrow('Reference PDS is not buildable')
    const referenceSources = readyNovemberSources()
    for (const selectedSuite of [
      'standard-credential-transport',
      'rust-production-interop',
    ]) {
      const dualReport = join(root, selectedSuite + '-dual-pds-report')
      const dualBuilds: string[] = []
      await runSandbox(
        {
          ...options,
          suite: selectedSuite,
          reportDirectory: dualReport,
        },
        {
          ...dependencies,
          novemberSources: referenceSources,
          async buildPds(pin, directory) {
            dualBuilds.push(pin.revision)
            const receipt = await dependencies.buildPds()
            return {
              ...receipt,
              sourceSha: pin.revision,
              imageId: `sha256:${(pin.revision === REFERENCE_REVISION ? 'c' : 'a').repeat(64)}`,
              imageTag:
                pin.revision === REFERENCE_REVISION
                  ? 'stratos-spaces-pds-11111111-1111-1111-1111-111111111111:local'
                  : receipt.imageTag,
            }
          },
        },
      )
      expect(dualBuilds).toEqual([REFERENCE_REVISION])
      const dual = JSON.parse(
        await readFile(join(dualReport, 'receipt.json'), 'utf8'),
      )
      expect(dual.pdsServices.primary).toMatchObject({
        service: 'pds1',
        imageId: `sha256:${'a'.repeat(64)}`,
      })
      expect(dual.pdsServices.ordinary).toMatchObject({
        service: 'feedgen-e2e-pds-ordinary',
        imageId: `sha256:${'e'.repeat(64)}`,
      })
      expect(dual.pdsServices.reference.build.sourceSha).toBe(
        REFERENCE_REVISION,
      )
      expect(dual.pdsServices.reference.build.imageId).toBe(
        `sha256:${'c'.repeat(64)}`,
      )
      expect(dual.cleanup.referenceImage.status).toBe('passed')
      expect(dual.suites.map((suite: { id: string }) => suite.id)).toEqual([
        'baseline',
        selectedSuite,
      ])
      expect(dual.cleanup.image).toBeUndefined()
      expect(dual.cleanup.compose.status).toBe('passed')
      expect(dual.templateHashes['stacks/reference-pds.yaml']).toMatch(
        /^[0-9a-f]{64}$/,
      )
      expect(
        dual.templateHashes['stacks/reference-pds.definition.json'],
      ).toMatch(/^[0-9a-f]{64}$/)
    }

    const preparedReport = join(root, 'prepared-report')
    await expect(
      runSandbox(
        {
          ...options,
          suite: 'november-interop',
          reportDirectory: preparedReport,
        },
        dependencies,
      ),
    ).rejects.toThrow('runs only with --pds-image-digest')
    const unreadySources = readyNovemberSources()
    unreadySources.cutoverEvidence.status = 'unfulfilled'
    await expect(
      runSandbox(
        {
          ...options,
          suite: 'november-interop',
          pdsImageDigest: PROBED_DIGEST,
          reportDirectory: preparedReport,
        },
        { ...dependencies, novemberSources: unreadySources },
      ),
    ).rejects.toThrow('the November manifest is not ready')
    expect(existsSync(preparedReport)).toBe(false)
    await expect(
      runSandbox(
        {
          ...options,
          suite: 'november-interop',
          pdsImageDigest: `sha256:${'d'.repeat(64)}`,
          reportDirectory: preparedReport,
        },
        { ...dependencies, novemberSources: referenceSources },
      ),
    ).rejects.toThrow('differs from uriProbe.imageDigest')
    expect(existsSync(preparedReport)).toBe(false)
    await runSandbox(
      {
        ...options,
        suite: 'november-interop',
        pdsImageDigest: PROBED_DIGEST,
        reportDirectory: preparedReport,
      },
      {
        ...dependencies,
        novemberSources: referenceSources,
        async buildPds(pin, directory) {
          return {
            ...(await dependencies.buildPds()),
            sourceSha: pin.revision,
            imageId: `sha256:${'b'.repeat(64)}`,
          }
        },
      },
    )
    const prepared = JSON.parse(
      await readFile(join(preparedReport, 'receipt.json'), 'utf8'),
    )
    expect(prepared.suites.map((suite: { id: string }) => suite.id)).toEqual([
      'baseline',
      'november-interop',
    ])

    expect(prepared.templateHashes['stacks/november-webapp.yaml']).toMatch(
      /^[a-f0-9]{64}$/,
    )
    expect(
      prepared.templateHashes['stacks/november-webapp.definition.json'],
    ).toMatch(/^[a-f0-9]{64}$/)
    expect(prepared.novemberInterop).toEqual({
      outstanding: [],
      failedGroups: [],
      evidence: [
        {
          id: 'journey-pass',
          tier: 'pinned-host',
          observation: 'Read observed',
          artifact: 'browser',
        },
        {
          id: 'journey-followup',
          tier: 'pinned-host',
          observation: 'Feed observed',
          artifact: 'browser',
        },
      ],
    })

    const incompleteNovember = join(root, 'incomplete-november-report')
    process.env.RUNNER_TEST_NOVEMBER_FAILURE = '1'
    await expect(
      runSandbox(
        {
          ...options,
          suite: 'november-interop',
          pdsImageDigest: PROBED_DIGEST,
          reportDirectory: incompleteNovember,
        },
        {
          ...dependencies,
          novemberSources: referenceSources,
          async buildPds(pin) {
            return {
              ...(await dependencies.buildPds()),
              sourceSha: pin.revision,
              imageId: `sha256:${'b'.repeat(64)}`,
            }
          },
        },
      ),
    ).rejects.toThrow('November failed')
    delete process.env.RUNNER_TEST_NOVEMBER_FAILURE
    expect(await readdir(incompleteNovember)).toEqual(['failure.json'])
    const incomplete = await readFile(
      join(incompleteNovember, 'failure.json'),
      'utf8',
    )
    expect(JSON.parse(incomplete)).toMatchObject({
      failedStep: 'suite:november-interop',
      pdsServices: {
        primary: { imageId: `sha256:${'a'.repeat(64)}` },
        reference: { imageId: `sha256:${'b'.repeat(64)}` },
      },
      assertionsReached: { 'november-interop': ['journey-pass'] },
      novemberInterop: {
        outstanding: ['journey-followup'],
        failedGroups: ['feed'],
        evidence: [
          {
            id: 'journey-pass',
            tier: 'pinned-host',
            observation: 'Read observed',
            artifact: 'browser',
          },
        ],
      },
      cleanup: { status: 'passed' },
    })
    expect(incomplete).not.toContain('secret-looking-word')

    const actualFs =
      await vi.importActual<typeof import('node:fs/promises')>(
        'node:fs/promises',
      )
    for (const [path, from, to, message] of [
      [
        'stratos-feedgen-ng/Dockerfile',
        'RUN cargo build',
        'RUN cargo check',
        'Rust cargo build command is missing',
      ],
      [
        'stacks/feedgen-ng-e2e-browser.Dockerfile',
        'runtime/feedgen-ng-e2e-browser.mjs',
        'runtime/changed-driver.mjs',
        'Browser driver path is missing',
      ],
    ]) {
      vi.mocked(readFile).mockImplementation(
        async (...args: Parameters<typeof readFile>) => {
          const content = await actualFs.readFile(...args)
          return String(args[0]).endsWith(path) && typeof content === 'string'
            ? content.replace(from, to)
            : content
        },
      )
      const driftReport = join(
        root,
        path.startsWith('stratos-') ? 'cargo-drift' : 'driver-drift',
      )
      try {
        await expect(
          runSandbox(
            {
              ...options,
              suite: 'rust-production-interop',
              reportDirectory: driftReport,
            },
            {
              ...dependencies,
              novemberSources: referenceSources,
            },
          ),
        ).rejects.toThrow(message)
      } finally {
        vi.mocked(readFile).mockImplementation(actualFs.readFile)
      }
      const failure = JSON.parse(
        await readFile(join(driftReport, 'failure.json'), 'utf8'),
      )
      expect(failure.failedStep).toBe('prepare-browser-dockerfile')
      expect(failure.completedSteps).toEqual([])
      expect(failure.cleanup.compose.status).toBe('not-needed')
      expect(failure.cleanup.image).toBeUndefined()
      expect(failure.cleanup.referenceImage.status).toBe('passed')
    }

    process.env.RUNNER_TEST_FAIL_IMAGE = '1'
    const imageFailedReport = join(root, 'image-failed-report')
    await expect(
      runSandbox(
        {
          ...options,
          suite: 'standard-credential-transport',
          reportDirectory: imageFailedReport,
        },
        {
          ...dependencies,
          novemberSources: referenceSources,
          buildPds: async () => ({
            ...(await dependencies.buildPds()),
            imageId: `sha256:${'c'.repeat(64)}`,
          }),
        },
      ),
    ).rejects.toThrow('PDS image cleanup failed: Cleanup command failed')
    const imageFailure = JSON.parse(
      await readFile(join(imageFailedReport, 'failure.json'), 'utf8'),
    )
    expect(imageFailure.cleanup.referenceImage).toEqual({
      status: 'failed',
      error: 'Cleanup command failed',
      tag: 'stratos-spaces-pds-00000000-0000-0000-0000-000000000000:local',
    })
    delete process.env.RUNNER_TEST_FAIL_IMAGE
    process.env.RUNNER_TEST_FAIL_CLEANUP = '1'
    const cleanupFailedReport = join(root, 'cleanup-failed-report')
    await expect(
      runSandbox(
        { ...options, reportDirectory: cleanupFailedReport },
        dependencies,
      ),
    ).rejects.toThrow('Sandbox cleanup failed: Cleanup command failed')
    const cleanupFailure = JSON.parse(
      await readFile(join(cleanupFailedReport, 'failure.json'), 'utf8'),
    )
    expect(cleanupFailure.cleanup.status).toBe('failed')
    expect(cleanupFailure.cleanup.compose).toEqual({
      status: 'failed',
      error: 'Cleanup command failed',
    })
    expect(cleanupFailure.cleanup.image).toBeUndefined()
    expect(cleanupFailure.cleanup.recoveryComposeFile).toMatch(/compose\.yaml$/)
    expect(await stat(cleanupFailure.cleanup.recoveryComposeFile)).toBeDefined()
    await rm(dirname(dirname(cleanupFailure.cleanup.recoveryComposeFile)), {
      recursive: true,
      force: true,
    })
    delete process.env.RUNNER_TEST_FAIL_CLEANUP

    process.env.RUNNER_TEST_REACHED_FAILURE = '1'
    const reachedReport = join(root, 'reached-report')
    await expect(
      runSandbox({ ...options, reportDirectory: reachedReport }, dependencies),
    ).rejects.toThrow('Browser failed')
    const reachedFailure = JSON.parse(
      await readFile(join(reachedReport, 'failure.json'), 'utf8'),
    )
    expect(reachedFailure.failedStep).toBe('suite:baseline')
    expect(reachedFailure.assertionsReached).toEqual({
      baseline: ['browser-pass'],
    })
    expect(JSON.stringify(reachedFailure)).not.toContain('secret-looking-word')
    delete process.env.RUNNER_TEST_REACHED_FAILURE
    process.env.RUNNER_TEST_FAIL_STEP = 'create'
    const noneReachedReport = join(root, 'none-reached-report')
    await expect(
      runSandbox(
        { ...options, reportDirectory: noneReachedReport },
        dependencies,
      ),
    ).rejects.toThrow('aiab create exited 7')
    expect(
      JSON.parse(
        await readFile(join(noneReachedReport, 'failure.json'), 'utf8'),
      ).assertionsReached,
    ).toEqual({})
    delete process.env.RUNNER_TEST_FAIL_STEP

    await writeFile(
      join(candidateRepo, 'test/spaces-alignment/templates/reference-pds.yaml'),
      'services: {}\n',
    )
    git(candidateRepo, 'add', '.')
    git(
      candidateRepo,
      'commit',
      '-qm',
      'Remove reference PDS image placeholder',
    )
    const withoutReferencePlaceholder = git(candidateRepo, 'rev-parse', 'HEAD')
    await writeFile(
      reviewReceipt,
      JSON.stringify({
        ...review,
        candidateSha: withoutReferencePlaceholder,
        reviews: {
          standards: {
            ...review.reviews.standards,
            reviewedSha: withoutReferencePlaceholder,
          },
          spec: {
            ...review.reviews.spec,
            reviewedSha: withoutReferencePlaceholder,
          },
        },
      }),
    )
    await expect(
      runSandbox(
        {
          ...options,
          suite: 'standard-credential-transport',
          reportDirectory: join(root, 'missing-reference-image'),
        },
        {
          ...dependencies,
          novemberSources: referenceSources,
        },
      ),
    ).rejects.toThrow('Reference PDS image placeholder is missing')
  })
})
