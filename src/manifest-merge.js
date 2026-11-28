'use strict'

/**
 * Structural merge for synced plugin manifests (fork addition).
 *
 * Why this exists: with `pluginsStrategy: 'union'` the plugin manifests
 * (`package.json`, `cordis.patch.yml`, `pnpm-workspace.yaml`) used to be
 * push-only — an existing local manifest was never overwritten from the
 * remote, so two machines never converged on settings or on the bundle list.
 * Turning manifests into an ordinary byte-level three-way merge is not enough
 * either: a `package.json` carries machine-local dependency specs
 * (`link:D:/…`, `file:…`, absolute paths) that are meaningless on the other
 * machine, so a naive copy breaks the profile there.
 *
 * This module implements the missing piece for `package.json`:
 *   - portable keys are merged three-way (changed side wins, both changed is a
 *     conflict reported to the caller — the AI align step can settle it);
 *   - machine-local specs never travel: the target machine keeps its own,
 *     a foreign one is never imported;
 *   - `dsh.profile.bundles` is merged as a union (installing a bundle on any
 *     machine makes it part of the shared profile).
 *
 * `cordis.patch.yml` is deliberately left to the existing byte-level three-way
 * / AI path — it is a YAML document with comments, and a textual merge of it
 * is riskier than handing the conflict to the agent.
 */

const MANIFEST_BASENAMES = new Set(['package.json', 'cordis.patch.yml', 'pnpm-workspace.yaml'])
const LOCKFILE_BASENAMES = new Set(['pnpm-lock.yaml'])
const INSTALL_TRIGGER_BASENAMES = new Set(['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml'])
const DEP_SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']

/** Last path segment, POSIX or Windows separators. */
function basenameOf(rel) {
  return String(rel || '').split(/[\\/]/).pop()
}

/** True for the files whose content is a synced declaration. */
function isManifestPath(rel) {
  return MANIFEST_BASENAMES.has(basenameOf(rel))
}

/** Lockfiles are machine-generated: they are not synced, the install step rebuilds them. */
function isLockfilePath(rel) {
  return LOCKFILE_BASENAMES.has(basenameOf(rel))
}

/** Files whose change means the profile needs a dependency install afterwards. */
function isInstallTrigger(rel) {
  return INSTALL_TRIGGER_BASENAMES.has(basenameOf(rel))
}

/** Only package.json gets the structural merge; the rest use the generic path. */
function hasStructuralMerge(rel) {
  return basenameOf(rel) === 'package.json'
}

/** `plugins/desktop/package.json` → `desktop`; `plugins/headless/local/x/package.json` → `headless`. */
function profileOfManifest(rel) {
  const norm = String(rel || '').split('\\').join('/')
  const m = norm.match(/^plugins\/([^/]+)\//)
  return m ? m[1] : null
}

/**
 * Dependency spec that only makes sense on the machine that wrote it:
 * `link:`, `file:`, `portal:` and absolute paths (`D:…`, `/…`, `~…`).
 * Registry specs, git URLs and tarball URLs are portable.
 */
function isMachineLocalSpec(spec) {
  const s = String(spec == null ? '' : spec).trim()
  if (s === '') return false
  const lower = s.toLowerCase()
  if (lower.startsWith('link:') || lower.startsWith('file:') || lower.startsWith('portal:')) return true
  if (/^[a-z]:[\\/]/i.test(s)) return true
  if (s.startsWith('~')) return true
  if (s.startsWith('/') || s.startsWith('\\')) return true
  return false
}

function parseJsonText(text) {
  if (text === null || text === undefined) return { ok: true, value: null }   // absent file
  if (typeof text !== 'string') return { ok: false, reason: 'not-text: ' + typeof text }
  if (text.trim() === '') return { ok: true, value: null }   // absent file
  try {
    return { ok: true, value: JSON.parse(text) }
  } catch (e) {
    return { ok: false, reason: 'invalid-json: ' + (e && e.message) }
  }
}

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** Union of two string arrays: ours order first, then theirs-only entries. */
function unionArray(ours, theirs) {
  const out = []
  const seen = new Set()
  for (const list of [ours, theirs]) {
    for (const v of Array.isArray(list) ? list : []) {
      const key = typeof v === 'string' ? v : JSON.stringify(v)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(v)
    }
  }
  return out
}

/**
 * Three-way merge of one dependency map (or any string→string map).
 *
 * `mode: 'three-way'` needs a real base. `mode: 'join'` is used when there is
 * no common baseline (first join / unrelated histories): keep ours and add the
 * keys only theirs has, which behaves like a union instead of inventing
 * conflicts on every file.
 */
function mergeStringMap(base, ours, theirs, mode) {
  const b = isPlainObject(base) ? base : {}
  const o = isPlainObject(ours) ? ours : {}
  const t = isPlainObject(theirs) ? theirs : {}
  const out = {}
  const conflicts = []
  const skippedForeignLocal = []
  const keptLocal = []
  const keys = new Set([...Object.keys(o), ...Object.keys(b), ...Object.keys(t)])
  for (const key of keys) {
    const bv = b[key]
    const ov = o[key]
    const tv = t[key]
    if (ov === tv) {
      if (ov !== undefined) out[key] = ov
      continue
    }
    // A machine-local spec belongs to the machine that wrote it: ours wins, a
    // foreign one is never imported and never deletes our own entry.
    if (ov !== undefined && isMachineLocalSpec(ov)) {
      out[key] = ov
      if (tv !== undefined && tv !== ov) keptLocal.push(key)
      continue
    }
    if (tv !== undefined && isMachineLocalSpec(tv)) {
      if (ov !== undefined) out[key] = ov
      else skippedForeignLocal.push(key)
      continue
    }
    if (mode === 'join') {
      if (ov !== undefined) out[key] = ov
      else if (tv !== undefined) out[key] = tv
      continue
    }
    if (mode === 'push') {
      // Writing into the shared repo: never drop an entry the repo already has.
      // A local file that simply predates the join must not look like a deletion
      // (the repo would lose the peer's dependency and flap on every push).
      if (ov !== undefined) out[key] = (ov === bv && tv !== undefined) ? tv : ov
      else if (tv !== undefined) out[key] = tv
      continue
    }
    if (ov === bv) {                      // ours untouched → take theirs (incl. deletion)
      if (tv !== undefined) out[key] = tv
      continue
    }
    if (tv === bv) {                      // theirs untouched → keep ours
      if (ov !== undefined) out[key] = ov
      continue
    }
    conflicts.push({ key, base: bv === undefined ? null : bv, ours: ov === undefined ? null : ov, theirs: tv === undefined ? null : tv })
    if (ov !== undefined) out[key] = ov
  }
  // Stable, diff-friendly order (pnpm keeps dependency maps sorted too).
  const sorted = {}
  for (const key of Object.keys(out).sort()) sorted[key] = out[key]
  return { map: sorted, conflicts, skippedForeignLocal, keptLocal }
}

/** Scalar three-way for non-collection keys. */
function mergeScalar(bv, ov, tv, mode, key) {
  if (ov === tv) return { value: ov, conflict: null }
  if (mode === 'join') return { value: ov !== undefined ? ov : tv, conflict: null }
  if (mode === 'push') {
    // repo never loses a value it already has; a local value that equals the
    // base simply yields to the repo's version
    if (ov !== undefined) return { value: ov === bv && tv !== undefined ? tv : ov, conflict: null }
    return { value: tv, conflict: null }
  }
  if (ov === bv) return { value: tv, conflict: null }
  if (tv === bv) return { value: ov, conflict: null }
  return { value: ov !== undefined ? ov : tv, conflict: { key, base: bv, ours: ov, theirs: tv } }
}

/**
 * Merge a package.json three ways.
 *
 * @param {string} baseText  content at the sync baseline (null/'' when absent)
 * @param {string} oursText  current live content
 * @param {string} theirsText content on the other side
 * @param {{ mode?: 'three-way'|'join' }} [opts]
 * @returns {{ ok: boolean, reason?: string, text?: string, changed?: boolean,
 *             conflicts?: Array, skippedForeignLocal?: string[], keptLocal?: string[] }}
 */
function mergePackageJson(baseText, oursText, theirsText, opts) {
  const rawMode = opts && opts.mode
  const mode = rawMode === 'join' || rawMode === 'push' ? rawMode : 'three-way'
  const ours = parseJsonText(oursText)
  if (!ours.ok) return { ok: false, reason: 'ours: ' + ours.reason }
  const theirs = parseJsonText(theirsText)
  if (!theirs.ok) return { ok: false, reason: 'theirs: ' + theirs.reason }
  const base = parseJsonText(baseText)
  if (!base.ok) return { ok: false, reason: 'base: ' + base.reason }

  const o = isPlainObject(ours.value) ? ours.value : {}
  const t = isPlainObject(theirs.value) ? theirs.value : null
  if (t === null) {
    // The other side has no file: there is nothing to merge into ours.
    return { ok: true, text: oursText, changed: false, conflicts: [], skippedForeignLocal: [], keptLocal: [] }
  }
  const b = isPlainObject(base.value) ? base.value : (mode === 'three-way' ? null : {})
  if (b === null) return { ok: false, reason: 'base: not an object' }

  const conflicts = []
  const skippedForeignLocal = []
  const keptLocal = []
  const out = {}

  // Key order: ours first (the file that users and pnpm both edit), then keys
  // only the other side has.
  const keys = [...Object.keys(o)]
  for (const key of Object.keys(t)) if (!(key in o)) keys.push(key)

  for (const key of keys) {
    const bv = b[key]
    const ov = o[key]
    const tv = t[key]
    if (DEP_SECTIONS.includes(key) || (isPlainObject(ov) && isPlainObject(tv) && !DEP_SECTIONS.includes(key) && key !== 'dsh')) {
      const merged = mergeStringMap(bv, ov, tv, mode)
      conflicts.push(...merged.conflicts.map((c) => ({ ...c, key: key + '.' + c.key })))
      skippedForeignLocal.push(...merged.skippedForeignLocal.map((k) => key + '.' + k))
      keptLocal.push(...merged.keptLocal.map((k) => key + '.' + k))
      if (Object.keys(merged.map).length > 0) out[key] = merged.map
      continue
    }
    if (key === 'dsh' && (isPlainObject(ov) || isPlainObject(tv))) {
      const mergedDsh = mergeDshSection(bv, ov, tv, mode, t)
      conflicts.push(...mergedDsh.conflicts)
      skippedForeignLocal.push(...mergedDsh.skippedForeignLocal)
      if (Object.keys(mergedDsh.map).length > 0) out[key] = mergedDsh.map
      continue
    }
    if (Array.isArray(ov) || Array.isArray(tv)) {
      out[key] = unionArray(ov, tv)
      continue
    }
    const scalar = mergeScalar(bv, ov, tv, mode, key)
    if (scalar.conflict) conflicts.push(scalar.conflict)
    if (scalar.value !== undefined) out[key] = scalar.value
  }

  const text = JSON.stringify(out, null, 2) + '\n'
  return {
    ok: true,
    text,
    changed: text !== String(oursText || ''),
    conflicts,
    skippedForeignLocal,
    keptLocal,
  }
}

/** Spec the given manifest declares for a package (first dependency section that has it). */
function depSpecOf(manifest, name) {
  if (!isPlainObject(manifest)) return undefined
  for (const section of DEP_SECTIONS) {
    const map = manifest[section]
    if (isPlainObject(map) && typeof map[name] === 'string') return map[name]
  }
  return undefined
}

/**
 * Bundle list = union, minus bundles the other machine keeps only as a
 * machine-local link. Such a package never arrives there (its `link:` spec is
 * not portable), so listing it in `dsh.profile.bundles` would make that
 * profile reference a bundle whose package is absent — the exact failure mode
 * that put the host into a crash loop before.
 */
function unionBundles(ours, theirs, theirsManifest) {
  const oursList = Array.isArray(ours) ? ours : []
  const theirsList = Array.isArray(theirs) ? theirs : []
  return unionArray(oursList, theirsList).filter((name) => {
    if (oursList.includes(name)) return true                     // ours: keep as-is
    const spec = depSpecOf(theirsManifest, name)
    return !(typeof spec === 'string' && isMachineLocalSpec(spec))
  })
}

/** `dsh` section: `profile.bundles` is a union, everything else is a normal merge. */
function mergeDshSection(base, ours, theirs, mode, theirsManifest) {
  const b = isPlainObject(base) ? base : {}
  const o = isPlainObject(ours) ? ours : {}
  const t = isPlainObject(theirs) ? theirs : {}
  const conflicts = []
  const skippedForeignLocal = []
  const out = {}
  for (const key of [...Object.keys(o), ...Object.keys(t).filter((k) => !(k in o))]) {
    if (key === 'profile' && (isPlainObject(o[key]) || isPlainObject(t[key]))) {
      const bp = isPlainObject(b[key]) ? b[key] : {}
      const op = isPlainObject(o[key]) ? o[key] : {}
      const tp = isPlainObject(t[key]) ? t[key] : {}
      const profile = {}
      for (const pk of [...Object.keys(op), ...Object.keys(tp).filter((k) => !(k in op))]) {
        if (pk === 'bundles' && (Array.isArray(op[pk]) || Array.isArray(tp[pk]))) {
          // Installing a bundle on any machine makes it part of the shared profile —
          // unless that machine only has the package as a local `link:`.
          profile[pk] = unionBundles(op[pk], tp[pk], theirsManifest)
          continue
        }
        if (isPlainObject(op[pk]) || isPlainObject(tp[pk])) {
          const m = mergeStringMap(bp[pk], op[pk], tp[pk], mode)
          conflicts.push(...m.conflicts.map((c) => ({ ...c, key: 'dsh.profile.' + pk + '.' + c.key })))
          profile[pk] = m.map
          continue
        }
        const s = mergeScalar(bp[pk], op[pk], tp[pk], mode, 'dsh.profile.' + pk)
        if (s.conflict) conflicts.push(s.conflict)
        if (s.value !== undefined) profile[pk] = s.value
      }
      out[key] = profile
      continue
    }
    const s = mergeScalar(b[key], o[key], t[key], mode, 'dsh.' + key)
    if (s.conflict) conflicts.push(s.conflict)
    if (s.value !== undefined) out[key] = s.value
  }
  return { map: out, conflicts, skippedForeignLocal }
}

/**
 * Convenience wrapper used by the sync engine: buffers in, merged Buffer out.
 * Returns null when the file is not structurally mergeable or the inputs are
 * not parseable — the caller then falls back to the generic byte-level path.
 */
function mergeManifestBuffers(rel, baseBuf, oursBuf, theirsBuf, opts) {
  if (!hasStructuralMerge(rel)) return null
  const asText = (buf) => (buf === null || buf === undefined ? '' : Buffer.from(buf).toString('utf8'))
  const merged = mergePackageJson(asText(baseBuf), asText(oursBuf), asText(theirsBuf), opts)
  if (!merged.ok) return null
  return { ...merged, buffer: Buffer.from(merged.text, 'utf8') }
}

module.exports = {
  isManifestPath,
  isLockfilePath,
  isInstallTrigger,
  hasStructuralMerge,
  isMachineLocalSpec,
  profileOfManifest,
  mergePackageJson,
  mergeManifestBuffers,
  unionArray,
  __internals: { mergeStringMap, mergeScalar, mergeDshSection, parseJsonText },
}
