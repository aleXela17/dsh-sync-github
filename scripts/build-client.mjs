#!/usr/bin/env node
/**
 * Rebuild client/bundle.js from client/index.js.
 *
 * The DSH web shell loads client halves through window.__ModuleLoader__.load():
 * a module id, a factory receiving the platform `require`, and module.exports.
 * That wrapper is the only transformation — the source is embedded verbatim
 * (indented by four spaces so stack traces stay readable in devtools).
 *
 * Usage: npm run build:client
 */
import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const PKG_NAME = '@weibaohui/dsh-sync'

const HEADER = `/* Generated from client/index.js by scripts/build-client.mjs — do not edit by hand.
 * Regenerate with: npm run build:client
 */
window.__ModuleLoader__.load({
  id: "${PKG_NAME}",
  factory: (require) => {
    var module = { exports: {} }
    var exports = module.exports
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" })
    var React = require("react")
`

const TAIL = `    return module.exports
  }
})
`

const source = await readFile(join(root, 'client', 'index.js'), 'utf8')
const body = source
  .replace(/\r\n/g, '\n')
  .split('\n')
  // Keep a trailing newline out of the indent step; empty lines stay empty.
  .map((line) => (line.length === 0 ? '' : '    ' + line))
  .join('\n')
const out = HEADER + body + '\n' + TAIL

await writeFile(join(root, 'client', 'bundle.js'), out)
console.log('client/bundle.js rebuilt:', out.length, 'bytes')
