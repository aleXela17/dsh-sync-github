'use strict'

import test from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const merge = require('../src/manifest-merge.js')

const pkg = (obj) => JSON.stringify(obj, null, 2) + '\n'

test('path classification', () => {
  assert.equal(merge.isManifestPath('plugins/desktop/package.json'), true)
  assert.equal(merge.isManifestPath('plugins/desktop/cordis.patch.yml'), true)
  assert.equal(merge.isManifestPath('plugins/desktop/pnpm-workspace.yaml'), true)
  assert.equal(merge.isManifestPath('plugins/desktop/pnpm-lock.yaml'), false)
  assert.equal(merge.isManifestPath('skills/dsh/foo/SKILL.md'), false)
  assert.equal(merge.isLockfilePath('plugins/desktop/pnpm-lock.yaml'), true)
  assert.equal(merge.isInstallTrigger('plugins/desktop/package.json'), true)
  assert.equal(merge.hasStructuralMerge('plugins/desktop/package.json'), true)
  assert.equal(merge.hasStructuralMerge('plugins/desktop/cordis.patch.yml'), false)
  assert.equal(merge.profileOfManifest('plugins/desktop/package.json'), 'desktop')
  assert.equal(merge.profileOfManifest('plugins/desktop/local/x/package.json'), 'desktop')
  assert.equal(merge.profileOfManifest('skills/dsh/x'), null)
})

test('machine-local specs are recognised', () => {
  for (const spec of ['link:D:/Projects/x', 'file:../x', 'portal:y', 'D:\\Projects\\x', '/opt/x', '~/x']) {
    assert.equal(merge.isMachineLocalSpec(spec), true, spec)
  }
  for (const spec of ['1.2.3', '^5.10.0', 'github:a/b#v1', 'https://codeload.github.com/a/b/tar.gz/abc', 'workspace:*']) {
    assert.equal(merge.isMachineLocalSpec(spec), false, spec)
  }
})

test('portable dependency added on the other machine arrives', () => {
  const base = pkg({ name: 'p', dependencies: { a: '1.0.0' } })
  const ours = base
  const theirs = pkg({ name: 'p', dependencies: { a: '1.0.0', b: '2.0.0' } })
  const out = merge.mergePackageJson(base, ours, theirs)
  assert.equal(out.ok, true)
  assert.equal(out.changed, true)
  assert.deepEqual(JSON.parse(out.text).dependencies, { a: '1.0.0', b: '2.0.0' })
  assert.deepEqual(out.conflicts, [])
})

test('foreign machine-local dependency is never imported, own one is kept', () => {
  const base = pkg({ dependencies: {} })
  const ours = pkg({ dependencies: { '@local/translate': 'link:D:/Projects/11/translate-preset' } })
  const theirs = pkg({ dependencies: { '@local/translate': 'link:C:/other/translate', extra: 'link:C:/other/extra' } })
  const out = merge.mergePackageJson(base, ours, theirs)
  assert.equal(out.ok, true)
  const deps = JSON.parse(out.text).dependencies
  assert.equal(deps['@local/translate'], 'link:D:/Projects/11/translate-preset')
  assert.equal(deps.extra, undefined)
  assert.deepEqual(out.skippedForeignLocal, ['dependencies.extra'])
  assert.deepEqual(out.keptLocal, ['dependencies.@local/translate'])
  assert.deepEqual(out.conflicts, [])
})

test('deletion propagates only when the local side did not touch the entry', () => {
  const base = pkg({ dependencies: { a: '1.0.0', b: '1.0.0' } })
  const ours = pkg({ dependencies: { a: '1.0.0', b: '1.0.0' } })
  const theirs = pkg({ dependencies: { a: '2.0.0' } })          // removed b, bumped a
  const out = merge.mergePackageJson(base, ours, theirs)
  const deps = JSON.parse(out.text).dependencies
  assert.equal(deps.a, '2.0.0')
  assert.equal(deps.b, undefined)

  const ours2 = pkg({ dependencies: { a: '1.0.0', b: '1.5.0' } })  // local bumped b
  const out2 = merge.mergePackageJson(base, ours2, theirs)
  assert.equal(JSON.parse(out2.text).dependencies.b, '1.5.0')
})

test('both sides changed the same dependency → conflict reported, local value kept', () => {
  const base = pkg({ dependencies: { a: '1.0.0' } })
  const ours = pkg({ dependencies: { a: '1.1.0' } })
  const theirs = pkg({ dependencies: { a: '1.9.0' } })
  const out = merge.mergePackageJson(base, ours, theirs)
  assert.equal(JSON.parse(out.text).dependencies.a, '1.1.0')
  assert.equal(out.conflicts.length, 1)
  assert.equal(out.conflicts[0].key, 'dependencies.a')
})

test('bundle list is merged as a union', () => {
  const base = { dsh: { profile: { bundles: ['base', 'web'] } } }
  const ours = { dsh: { profile: { bundles: ['base', 'web', 'mine'] } } }
  const theirs = { dsh: { profile: { bundles: ['base', 'web', 'theirs'] } } }
  const out = merge.mergePackageJson(pkg(base), pkg(ours), pkg(theirs))
  assert.deepEqual(JSON.parse(out.text).dsh.profile.bundles, ['base', 'web', 'mine', 'theirs'])
  assert.deepEqual(out.conflicts, [])
})

test('join mode (no common baseline) adds foreign keys without inventing conflicts', () => {
  const ours = pkg({ dependencies: { a: '1.0.0', b: '2.0.0' } })
  const theirs = pkg({ dependencies: { c: '3.0.0' } })
  const out = merge.mergePackageJson(null, ours, theirs, { mode: 'join' })
  assert.equal(out.ok, true)
  assert.deepEqual(Object.keys(JSON.parse(out.text).dependencies), ['a', 'b', 'c'])
  assert.deepEqual(out.conflicts, [])
})

test('unparsable input falls back instead of corrupting the file', () => {
  const out = merge.mergePackageJson('{"a":1}', '{"a":1}', '{oops')
  assert.equal(out.ok, false)
  assert.match(out.reason, /theirs/)
  assert.equal(merge.mergeManifestBuffers('plugins/desktop/cordis.patch.yml', Buffer.from('x'), Buffer.from('y'), Buffer.from('z')), null)
  assert.equal(merge.mergeManifestBuffers('plugins/desktop/package.json', Buffer.from('{bad'), Buffer.from('{}'), Buffer.from('{}')), null)
})

test('identical inputs report no change', () => {
  const text = pkg({ name: 'p', dependencies: { a: '1.0.0' } })
  const out = merge.mergePackageJson(text, text, text)
  assert.equal(out.ok, true)
  assert.equal(out.changed, false)
  assert.equal(out.text, text)
})

test('bundle the peer keeps only as a machine-local link is not listed', () => {
  // The peer has @local/x as link:D:/… — the package never arrives here, so its
  // bundle name must not end up in this profile's bundles list.
  const ours = { name: 'p', dependencies: {}, dsh: { profile: { bundles: ['base'] } } }
  const theirs = {
    name: 'p',
    dependencies: { '@local/x': 'link:D:/Projects/x', 'dsh-mnemon': '0.5.55' },
    dsh: { profile: { bundles: ['base', '@local/x', 'dsh-mnemon'] } },
  }
  const out = merge.mergePackageJson(pkg(ours), pkg(ours), pkg(theirs))
  assert.deepEqual(JSON.parse(out.text).dsh.profile.bundles, ['base', 'dsh-mnemon'])

  // …while the machine that owns the link keeps its own bundle entry.
  const owned = merge.mergePackageJson(pkg(ours), pkg(ours), pkg(theirs))
  const withOwn = { ...ours, dependencies: { '@local/x': 'link:D:/Projects/x' }, dsh: { profile: { bundles: ['base', '@local/x'] } } }
  const back = merge.mergePackageJson(pkg(ours), pkg(withOwn), pkg(theirs))
  assert.deepEqual(JSON.parse(back.text).dsh.profile.bundles, ['base', '@local/x', 'dsh-mnemon'])
  assert.ok(owned.ok)
})

test('file absent on the other side leaves ours untouched', () => {
  const ours = pkg({ name: 'p' })
  const out = merge.mergePackageJson(null, ours, '')
  assert.equal(out.ok, true)
  assert.equal(out.changed, false)
})
