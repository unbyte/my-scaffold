import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, symlink, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import execa from 'execa'
import { test } from 'vitest'
import { readJson } from '../src/actions/json'
import { getGenerator } from '../src/generators'
import { parseGitHubRemote, readCurrentBranch } from '../src/generators/changeset/git'
import { ciSchema, localSchema } from '../src/generators/changeset/schema'
import { fixture } from './fixture'

const require = createRequire(import.meta.url)

async function createWorkspace(target: string) {
  const context = { target, install: false, git: false }
  await getGenerator('mono/init').run(
    {
      packages: [
        { name: '@example/core', access: 'public' },
        { name: '@example/utils', access: 'public' },
      ],
    },
    context,
  )
  return context
}

test('local setup adds Changesets to a generated workspace and formats all released packages', async (t) => {
  const target = await fixture(t)
  const context = await createWorkspace(target)
  const before = await readJson(join(target, 'package.json'))
  await getGenerator('changeset/local').run({ baseBranch: 'release/next' }, context)
  const pkg = await readJson<{ scripts: unknown; devDependencies: Record<string, string> }>(
    join(target, 'package.json'),
  )
  assert.deepEqual(pkg.scripts, before.scripts)
  assert.equal(pkg.devDependencies['@changesets/cli'], '^3.0.3')
  const config = await readJson(join(target, '.changeset/config.json'))
  assert.equal(config.baseBranch, 'release/next')
  assert.deepEqual(config.privatePackages, { version: false })
  const [modulePath] = config.commit as string[]
  const { getVersionMessage } = require(join(target, '.changeset', modulePath))
  assert.equal(
    await getVersionMessage({
      releases: [
        { name: '@example/core', type: 'minor', newVersion: '1.1.0' },
        { name: '@example/utils', type: 'patch', newVersion: '2.0.1' },
        { name: '@example/unchanged', type: 'none', newVersion: '1.0.0' },
      ],
    }),
    'chore: release packages\n\n- @example/core@1.1.0\n- @example/utils@2.0.1',
  )
  await assert.rejects(getVersionMessage({ releases: [] }), /no packages to release/)
  assert.ok(!(await readdir(target)).includes('node_modules'))
})

test('CI setup adds a release workflow with artifact handoffs and npm trusted publishing', async (t) => {
  const target = await fixture(t)
  const context = await createWorkspace(target)
  await getGenerator('mono/pkg').run({ name: '@example/internal', access: 'private' }, context)
  const privateManifest = await readFile(join(target, 'packages/internal/package.json'), 'utf8')
  const before = await readJson(join(target, 'package.json'))
  await getGenerator('changeset/ci').run(
    { repository: 'example/project', baseBranch: 'release/next', access: 'restricted' },
    context,
  )
  const pkg = await readJson<{
    packageManager?: string
    devEngines: unknown
    scripts: unknown
    devDependencies: Record<string, string>
  }>(join(target, 'package.json'))
  assert.equal(pkg.packageManager, undefined)
  assert.deepEqual(pkg.devEngines, before.devEngines)
  assert.deepEqual(pkg.scripts, before.scripts)
  assert.equal(pkg.devDependencies['@changesets/cli'], '^3.1.0')
  assert.equal(pkg.devDependencies['@changesets/changelog-github'], '^2.0.1')
  for (const directory of ['core', 'utils']) {
    const manifest = await readJson(join(target, 'packages', directory, 'package.json'))
    assert.deepEqual(manifest.repository, {
      type: 'git',
      url: 'git+https://github.com/example/project.git',
      directory: `packages/${directory}`,
    })
  }
  assert.equal(await readFile(join(target, 'packages/internal/package.json'), 'utf8'), privateManifest)
  const config = await readJson(join(target, '.changeset/config.json'))
  assert.deepEqual(config.changelog, ['@changesets/changelog-github', { repo: 'example/project', disableThanks: true }])
  assert.equal(config.baseBranch, 'release/next')
  assert.equal(config.access, 'restricted')
  assert.equal(config.commit, false)
  assert.equal(config.format, false)
  const workflow = await readFile(join(target, '.github/workflows/release.yml'), 'utf8')
  assert.match(workflow, /branches:\n\s+- "release\/next"/)
  assert.match(workflow, /run: pnpm run build/)
  assert.match(workflow, /id-token: write/)
  assert.ok(workflow.includes(`publish-plan-artifact-id: \${{ needs.select-mode.outputs.publish-plan-artifact-id }}`))
  assert.ok(workflow.includes(`pack-dir-artifact-id: \${{ needs.pack.outputs.pack-dir-artifact-id }}`))
  assert.match(workflow, /commit-message: "chore: release packages"/)
  assert.doesNotMatch(workflow, /\\\{\{|\{\{ (?:baseBranchJson|nodeVersionJson|buildScript)/)
  const instructions = await readFile(join(target, '.changeset/README.md'), 'utf8')
  assert.ok(instructions.includes('example/project') && instructions.includes('release.yml'))
  assert.ok(!(await readdir(target)).includes('node_modules'))
})

test('CI setup reuses the pnpm pin, upgrades Changesets v2, and supports packages without a build', async (t) => {
  const target = await fixture(t)
  const context = await createWorkspace(target)
  const pkg = await readJson(join(target, 'package.json'))
  const packageManager = 'pnpm@12.31.0+sha512.abcdef'
  await writeFile(
    join(target, 'package.json'),
    JSON.stringify({
      ...pkg,
      devEngines: undefined,
      packageManager,
      dependencies: { '@changesets/cli': '^2.31.0' },
      devDependencies: { '@changesets/changelog-github': '1.0.1' },
    }),
  )
  await getGenerator('changeset/ci').run(
    { repository: 'example/project', baseBranch: 'main', buildScript: false },
    context,
  )
  const updated = await readJson<{
    packageManager: string
    dependencies: Record<string, string>
    devDependencies: Record<string, string>
  }>(join(target, 'package.json'))
  assert.equal(updated.packageManager, packageManager)
  assert.equal(updated.dependencies['@changesets/cli'], '^3.1.0')
  assert.equal(updated.devDependencies['@changesets/cli'], undefined)
  assert.equal(updated.devDependencies['@changesets/changelog-github'], '1.0.1')
  const workflow = await readFile(join(target, '.github/workflows/release.yml'), 'utf8')
  assert.doesNotMatch(workflow, /run: pnpm run /)
  assert.match(workflow, /uses: changesets\/action\/pack@v2/)
})

test('CI setup can pin pnpm for a workspace without a package manager declaration', async (t) => {
  const target = await fixture(t)
  const context = await createWorkspace(target)
  const path = join(target, 'package.json')
  const pkg = await readJson(path)
  await writeFile(path, JSON.stringify({ ...pkg, devEngines: undefined }))

  await getGenerator('changeset/ci').run(
    { repository: 'example/project', baseBranch: 'main', pnpmVersion: '12.31.0' },
    context,
  )
  assert.equal((await readJson(path)).packageManager, 'pnpm@12.31.0')
})

test('CI prerequisites fail before adding files or changing the manifest', async (t) => {
  const root = await fixture(t)
  const cases = [
    { packageManager: undefined, input: {}, error: /Provide pnpmVersion/ },
    { packageManager: 'npm@11.5.1', input: {}, error: /exact pnpm version/ },
    { packageManager: 'pnpm@12.31.0', input: { pnpmVersion: '12.30.0' }, error: /must match/ },
    { packageManager: 'pnpm@12.31.0', input: { buildScript: 'missing' }, error: /Missing package.json script/ },
  ]
  for (const [index, item] of cases.entries()) {
    const target = join(root, String(index))
    const context = await createWorkspace(target)
    const path = join(target, 'package.json')
    const pkg = await readJson(path)
    await writeFile(path, JSON.stringify({ ...pkg, devEngines: undefined, packageManager: item.packageManager }))
    const before = await readFile(path, 'utf8')
    await assert.rejects(
      getGenerator('changeset/ci').run({ repository: 'example/project', baseBranch: 'main', ...item.input }, context),
      item.error,
    )
    assert.equal(await readFile(path, 'utf8'), before)
    assert.ok(!(await readdir(target)).includes('.changeset'))
    assert.deepEqual(await readdir(join(target, '.github/workflows')), ['check.yml'])
  }
})

test('existing release setup and workflow symlinks are preserved without partial changes', async (t) => {
  const root = await fixture(t)
  for (const collision of ['changeset', 'workflow', 'symlink']) {
    const target = join(root, collision)
    const context = await createWorkspace(target)
    const manifest = await readFile(join(target, 'package.json'), 'utf8')
    const existing = collision === 'changeset' ? '.changeset/config.json' : '.github/workflows/release.yml'
    if (collision === 'changeset') await mkdir(join(target, '.changeset'))
    if (collision === 'symlink') {
      const outside = join(root, 'outside.yml')
      await writeFile(outside, 'keep')
      await symlink(outside, join(target, existing))
    } else {
      await writeFile(join(target, existing), 'keep')
    }
    await assert.rejects(
      getGenerator('changeset/ci').run({ repository: 'example/project', baseBranch: 'main' }, context),
      /already exists/,
    )
    assert.equal(await readFile(join(target, 'package.json'), 'utf8'), manifest)
    assert.equal(await readFile(join(target, existing), 'utf8'), 'keep')
    if (collision !== 'changeset') assert.ok(!(await readdir(target)).includes('.changeset'))
    else {
      await assert.rejects(getGenerator('changeset/local').run({ baseBranch: 'main' }, context), /already exists/)
      assert.deepEqual(await readdir(join(target, '.changeset')), ['config.json'])
    }
  }
})

test('CI setup checks workspace packages before changing files', async (t) => {
  const root = await fixture(t)
  for (const kind of ['private', 'malformed']) {
    const target = join(root, kind)
    const context = { target, install: false, git: false }
    await getGenerator('mono/init').run(
      { packages: [{ name: 'core', access: kind === 'private' ? 'private' : 'public' }] },
      context,
    )
    if (kind === 'malformed') await writeFile(join(target, 'packages/core/package.json'), '{')
    const before = await readFile(join(target, 'package.json'), 'utf8')
    await assert.rejects(
      getGenerator('changeset/ci').run({ repository: 'example/project', baseBranch: 'main' }, context),
      kind === 'private' ? /at least one public package/ : SyntaxError,
    )
    assert.equal(await readFile(join(target, 'package.json'), 'utf8'), before)
    assert.ok(!(await readdir(target)).includes('.changeset'))
    assert.deepEqual(await readdir(join(target, '.github/workflows')), ['check.yml'])
  }
})

test('Changesets inputs reject invalid branches, repository names, versions, and command fragments', () => {
  for (const value of ['', '../main', 'main.lock', 'foo/.hidden', 'foo//bar', `\${{ github.ref }}`, 'main\nnext']) {
    assert.equal(localSchema.safeParse({ baseBranch: value }).success, false, value)
  }
  const valid = { repository: 'example/project', baseBranch: 'main' }
  for (const input of [
    { ...valid, repository: 'https://github.com/example/project' },
    { ...valid, buildScript: 'build; echo injected' },
    { ...valid, pnpmVersion: 'latest' },
    { ...valid, nodeVersion: '18' },
  ])
    assert.equal(ciSchema.safeParse(input).success, false)
})

test('GitHub remote URLs normalize to owner/repository', () => {
  for (const remote of [
    'https://github.com/example/project.git',
    'https://github.com/example/project/',
    'git@github.com:example/project.git',
    'ssh://git@github.com/example/project.git',
    'ssh://git@github.com:22/example/project',
    'git://github.com/example/project.git',
  ])
    assert.equal(parseGitHubRemote(remote), 'example/project', remote)
  for (const remote of [
    'git@gitlab.com:example/project.git',
    'https://github.com.evil.example/example/project',
    'https://github.com/example/project/tree/main',
    'https://github.com/example/project?other=value',
    'file:///example/project',
    '/example/project',
  ])
    assert.equal(parseGitHubRemote(remote), undefined, remote)
})

test('CI setup infers origin and gives explicit input precedence', async (t) => {
  const root = await fixture(t)
  for (const repository of [undefined, 'override/project']) {
    const target = join(root, repository === undefined ? 'inferred' : 'explicit')
    const context = await createWorkspace(target)
    await execa('git', ['init', '--quiet', target])
    await execa('git', ['remote', 'add', 'origin', 'git@github.com:example/project.git'], { cwd: target })
    await getGenerator('changeset/ci').run({ repository, baseBranch: 'main' }, context)
    const expected = repository ?? 'example/project'
    const config = await readJson(join(target, '.changeset/config.json'))
    assert.deepEqual(config.changelog, ['@changesets/changelog-github', { repo: expected, disableThanks: true }])
    const manifest = await readJson<{ repository: { url: string } }>(join(target, 'packages/core/package.json'))
    assert.equal(manifest.repository.url, `git+https://github.com/${expected}.git`)
    assert.ok((await readFile(join(target, '.changeset/README.md'), 'utf8')).includes(expected))
  }
})

test('unusable remotes require explicit input without changing the workspace', async (t) => {
  const root = await fixture(t)
  await execa('git', ['init', '--quiet', root])
  await execa('git', ['remote', 'add', 'origin', 'https://github.com/parent/project.git'], { cwd: root })
  for (const kind of ['nested', 'no-origin', 'non-github']) {
    const target = join(root, kind)
    const context = await createWorkspace(target)
    if (kind !== 'nested') await execa('git', ['init', '--quiet', target])
    if (kind === 'non-github') {
      await execa('git', ['remote', 'add', 'origin', 'git@gitlab.com:example/project.git'], { cwd: target })
    }
    const before = await readFile(join(target, 'package.json'), 'utf8')
    await assert.rejects(
      getGenerator('changeset/ci').run({ baseBranch: 'main' }, context),
      /provide repository as owner\/repository/,
    )
    assert.equal(await readFile(join(target, 'package.json'), 'utf8'), before)
    assert.ok(!(await readdir(target)).includes('.changeset'))
    await getGenerator('changeset/ci').run({ repository: 'explicit/project', baseBranch: 'main' }, context)
    const config = await readJson(join(target, '.changeset/config.json'))
    assert.deepEqual(config.changelog, [
      '@changesets/changelog-github',
      { repo: 'explicit/project', disableThanks: true },
    ])
  }
})

test('both release setups infer origin HEAD independently of the checkout and accept an override', async (t) => {
  const root = await fixture(t)
  for (const generator of ['changeset/local', 'changeset/ci']) {
    for (const baseBranch of [undefined, 'release/custom']) {
      const target = join(root, generator, baseBranch === undefined ? 'inferred' : 'explicit')
      const context = await createWorkspace(target)
      await execa('git', ['init', '--quiet', target])
      await execa('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature/work'], { cwd: target })
      await execa('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/release/stable'], {
        cwd: target,
      })
      const input = generator === 'changeset/ci' ? { baseBranch, repository: 'example/project' } : { baseBranch }
      await getGenerator(generator).run(input, context)
      const expected = baseBranch ?? 'release/stable'
      const config = await readJson(join(target, '.changeset/config.json'))
      assert.equal(config.baseBranch, expected)
      if (generator === 'changeset/ci') {
        const workflow = await readFile(join(target, '.github/workflows/release.yml'), 'utf8')
        assert.ok(workflow.includes(`      - "${expected}"`))
      }
    }
  }
})

test('the release branch prompt can suggest an unborn branch only at the target Git root', async (t) => {
  const target = await fixture(t)
  const nested = join(target, 'nested')
  await mkdir(nested)
  await execa('git', ['init', '--quiet', '--initial-branch=release/next', target])
  assert.equal(await readCurrentBranch(target), 'release/next')
  assert.equal(await readCurrentBranch(nested), undefined)

  await execa('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature+work'], { cwd: target })
  assert.equal(await readCurrentBranch(target), undefined)
})

test('missing origin HEAD and parent checkout defaults require an explicit release branch before writes', async (t) => {
  const root = await fixture(t)
  await execa('git', ['init', '--quiet', root])
  await execa('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/parent-branch'], { cwd: root })
  for (const generator of ['changeset/local', 'changeset/ci']) {
    for (const kind of ['nested', 'missing', 'wrong-remote']) {
      const target = join(root, generator, kind)
      const context = await createWorkspace(target)
      if (kind !== 'nested') {
        await execa('git', ['init', '--quiet', target])
        await execa('git', ['symbolic-ref', 'HEAD', 'refs/heads/feature/work'], { cwd: target })
      }
      if (kind === 'wrong-remote') {
        await execa('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/upstream/main'], { cwd: target })
      }
      const input = generator === 'changeset/ci' ? { repository: 'example/project' } : {}
      const before = await readFile(join(target, 'package.json'), 'utf8')
      await assert.rejects(getGenerator(generator).run(input, context), /provide baseBranch/)
      assert.equal(await readFile(join(target, 'package.json'), 'utf8'), before)
      assert.ok(!(await readdir(target)).includes('.changeset'))
      await getGenerator(generator).run({ ...input, baseBranch: 'master' }, context)
      assert.equal((await readJson(join(target, '.changeset/config.json'))).baseBranch, 'master')
    }
  }
})
