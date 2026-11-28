'use strict'

/**
 * Integration test for the fork's manifest sync (no network, local bare remote).
 *
 * Drives the exported internals with two simulated machines so the real
 * reconcile/push code paths run: git checkout, three-way merge, live writes.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const plugin = require('../src/index.js')
const { reconcileRemote, runPush, ensureShadowRepo, mergeManifestsIntoShadow, markInstallPending } = plugin.__internals
const { mergeManifestBuffers } = require('../src/manifest-merge.js')

const GIT = 'git'
const git = (args, cwd) => execFileSync(GIT, args, {
  cwd,
  encoding: 'utf8',
  stdio: ['ignore', 'pipe', 'pipe'],
  env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' },
})

const logger = { warn: () => {}, info: () => {}, debug: () => {} }

const pkg = (obj) => JSON.stringify(obj, null, 2) + '\n'

function makeRemote(root) {
  const bare = join(root, 'remote.git')
  mkdirSync(bare, { recursive: true })
  git(['init', '--bare', '-b', 'main'], bare)
  const seed = join(root, 'seed')
  mkdirSync(seed, { recursive: true })
  git(['init', '-b', 'main'], seed)
  writeFileSync(join(seed, 'README.md'), 'seed\n')
  git(['add', '-A'], seed)
  git(['commit', '-m', 'seed'], seed)
  git(['remote', 'add', 'origin', bare], seed)
  git(['push', 'origin', 'main'], seed)
  return { bare, seed }
}

/** Simulate the other machine's PR landing on main. */
function commitToMain(seed, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = join(seed, rel)
    mkdirSync(join(abs, '..'), { recursive: true })
    writeFileSync(abs, content)
  }
  git(['add', '-A'], seed)
  git(['commit', '-m', 'peer commit'], seed)
  git(['push', 'origin', 'main'], seed)
  return git(['rev-parse', 'HEAD'], seed).trim()
}

function makeMachine(root, name) {
  const home = join(root, name)
  const profiles = join(home, 'profiles')
  mkdirSync(join(profiles, 'desktop'), { recursive: true })
  return {
    home,
    profiles,
    repoDir: join(home, 'shadow'),
    roots: {
      profiles,
      dshSkills: join(home, 'skills'),
      agentsSkills: join(home, 'agents', 'skills'),
      homeAgentsSkills: join(home, 'agents-home', 'skills'),
      agentsLock: join(home, '.skill-lock.json'),
      sessions: join(home, 'sessions'),
      settingsFile: join(home, 'settings.yaml'),
    },
    livePath(rel) { return join(home, rel) },
    read(rel) { return readFileSync(join(home, rel), 'utf8') },
    write(rel, content) {
      const abs = join(home, rel)
      mkdirSync(join(abs, '..'), { recursive: true })
      writeFileSync(abs, content)
    },
  }
}

function effFor(bare) {
  return {
    repoUrl: bare, branch: 'main', gitBinary: GIT, token: '',
    autoSync: false, conflictMode: 'manual',
    syncSkills: false, syncSessions: false, syncSettings: false, syncPlugins: true,
    skillsStrategy: 'union', sessionsStrategy: 'backup', settingsStrategy: 'backup', pluginsStrategy: 'union',
  }
}

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-sync-manifests-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const { bare, seed } = makeRemote(root)
  const a = makeMachine(root, 'machine-a')
  const b = makeMachine(root, 'machine-b')
  const eff = effFor(bare)
  return { root, bare, seed, a, b, eff }
}

async function reconcile(machine, eff, state, instanceId) {
  const repoDir = machine.repoDir
  await ensureShadowRepo(eff.gitBinary, eff, repoDir)
  state.instanceId = instanceId
  return reconcileRemote(eff.gitBinary, eff, { repoDir, state, logger, roots: machine.roots })
}

test('join: manifests arrive merged, portable deps union, foreign link never imported', async (t) => {
  const { seed, a, b, eff } = setup(t)

  a.write('profiles/desktop/package.json', pkg({ name: 'desktop', dependencies: { alpha: '1.0.0', '@local/x': 'link:D:/Projects/x' } }))
  a.write('profiles/desktop/cordis.patch.yml', 'plugins:\n  - id: sync\n')
  commitToMain(seed, {
    'plugins/desktop/package.json': a.read('profiles/desktop/package.json'),
    'plugins/desktop/cordis.patch.yml': a.read('profiles/desktop/cordis.patch.yml'),
  })

  b.write('profiles/desktop/package.json', pkg({ name: 'desktop', dependencies: { beta: '2.0.0', '@local/y': 'link:C:/Projects/y' } }))
  b.write('profiles/desktop/cordis.patch.yml', 'plugins:\n  - id: sync\n')

  const stateB = { instanceId: 'b', lastSyncedCommit: null, pendingBoth: {} }
  const res = await reconcile(b, eff, stateB, 'b')

  const merged = JSON.parse(b.read('profiles/desktop/package.json'))
  assert.equal(merged.dependencies.alpha, '1.0.0', 'portable dep from the peer arrives')
  assert.equal(merged.dependencies.beta, '2.0.0', 'own dep survives')
  assert.equal(merged.dependencies['@local/y'], 'link:C:/Projects/y', 'own machine-local dep survives')
  assert.equal(merged.dependencies['@local/x'], undefined, 'peer machine-local dep is not imported')
  assert.ok(stateB.installPending && stateB.installPending.desktop, 'install pending recorded')
  assert.ok(stateB.installPending.desktop.files.includes('package.json'))
  assert.equal(res.reconciled, true)
})

test('both machines edited the patch file → conflict is reported, live stays untouched', async (t) => {
  const { seed, a, b, eff } = setup(t)

  a.write('profiles/desktop/package.json', pkg({ name: 'desktop' }))
  a.write('profiles/desktop/cordis.patch.yml', 'plugins:\n  - id: sync\n    config:\n      a: 1\n')
  const sha = commitToMain(seed, {
    'plugins/desktop/package.json': a.read('profiles/desktop/package.json'),
    'plugins/desktop/cordis.patch.yml': a.read('profiles/desktop/cordis.patch.yml'),
  })

  // baseline = the peer's commit, then both sides change the patch differently
  commitToMain(seed, { 'plugins/desktop/cordis.patch.yml': 'plugins:\n  - id: sync\n    config:\n      a: 2\n' })
  b.write('profiles/desktop/cordis.patch.yml', 'plugins:\n  - id: sync\n    config:\n      a: 3\n')

  const stateB = { instanceId: 'b', lastSyncedCommit: sha, pendingBoth: {} }
  const res = await reconcile(b, eff, stateB, 'b')

  assert.equal(b.read('profiles/desktop/cordis.patch.yml'), 'plugins:\n  - id: sync\n    config:\n      a: 3\n', 'local edit is not overwritten')
  const paths = (res.bothModified || []).map((f) => f.shadowPath)
  assert.ok(paths.includes('plugins/desktop/cordis.patch.yml'), 'conflict reported for AI alignment')
  assert.ok(stateB.pendingBoth['plugins/desktop/cordis.patch.yml'], 'baseline recorded per file')
})

test('push: repo manifest becomes the portable union of both machines', async (t) => {
  const { seed, a, b, eff } = setup(t)

  a.write('profiles/desktop/package.json', pkg({ name: 'desktop', dependencies: { alpha: '1.0.0' } }))
  const shaA = commitToMain(seed, { 'plugins/desktop/package.json': a.read('profiles/desktop/package.json') })

  b.write('profiles/desktop/package.json', pkg({ name: 'desktop', dependencies: { beta: '2.0.0' } }))
  const stateB = { instanceId: 'b', lastSyncedCommit: shaA, pendingBoth: {} }
  await reconcile(b, eff, stateB, 'b')

  const res = await runPush(eff.gitBinary, eff, {
    repoDir: b.repoDir, instanceId: 'b', state: stateB, logger, roots: b.roots, preserve: [],
  })
  assert.equal(res.pushed, true, 'push completed')
  assert.ok(res.branch, 'sync branch created')

  // The pushed branch carries the merged manifest, not the raw local one.
  // (A non-GitCode remote only receives the branch; the local working tree is
  // reset back to main afterwards, so read the branch commit, not the worktree.)
  const shadow = git(['show', `${res.branch}:plugins/desktop/package.json`], b.repoDir)
  const deps = JSON.parse(shadow).dependencies
  assert.equal(deps.alpha, '1.0.0', 'peer dep kept in repo')
  assert.equal(deps.beta, '2.0.0', 'own dep kept in repo')
})

test('mergeManifestsIntoShadow keeps local link deps while merging portable ones', async (t) => {
  const { seed, a, b, eff } = setup(t)

  a.write('profiles/desktop/package.json', pkg({ name: 'desktop', dependencies: { alpha: '1.0.0' } }))
  commitToMain(seed, { 'plugins/desktop/package.json': a.read('profiles/desktop/package.json') })

  b.write('profiles/desktop/package.json', pkg({ name: 'desktop', dependencies: { '@local/y': 'link:C:/Projects/y' } }))
  const state = { instanceId: 'b', lastSyncedCommit: null, pendingBoth: {} }
  await ensureShadowRepo(eff.gitBinary, eff, b.repoDir)
  git(['fetch', 'origin', 'main'], b.repoDir)
  // overlay live the way runPush does, then merge
  mkdirSync(join(b.repoDir, 'plugins', 'desktop'), { recursive: true })
  writeFileSync(join(b.repoDir, 'plugins', 'desktop', 'package.json'), b.read('profiles/desktop/package.json'))

  const spec = plugin.__internals.syncSpec(eff, b.roots, 'b')
  const out = await mergeManifestsIntoShadow(eff.gitBinary, { repoDir: b.repoDir, state, spec, logger })
  assert.equal(out.merged, 1)

  const deps = JSON.parse(readFileSync(join(b.repoDir, 'plugins', 'desktop', 'package.json'), 'utf8')).dependencies
  assert.equal(deps.alpha, '1.0.0')
  assert.equal(deps['@local/y'], 'link:C:/Projects/y')
})

test('install pending marker accumulates files per profile', () => {
  const state = {}
  markInstallPending(state, 'plugins/desktop/package.json')
  markInstallPending(state, 'plugins/desktop/pnpm-lock.yaml')
  markInstallPending(state, 'plugins/other/package.json')
  assert.deepEqual(Object.keys(state.installPending).sort(), ['desktop', 'other'])
  assert.deepEqual(state.installPending.desktop.files.sort(), ['package.json', 'pnpm-lock.yaml'])
})

test('structural merge ignores the lockfile and patch file', () => {
  assert.equal(mergeManifestBuffers('plugins/desktop/pnpm-lock.yaml', Buffer.from('a'), Buffer.from('b'), Buffer.from('c')), null)
  assert.equal(mergeManifestBuffers('plugins/desktop/cordis.patch.yml', Buffer.from('a'), Buffer.from('b'), Buffer.from('c')), null)
})
