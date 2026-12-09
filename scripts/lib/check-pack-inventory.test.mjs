import assert from 'node:assert/strict'
import { validateLibArtifactInventory } from './pack-lib-inventory.mjs'

// Synthetic pack-manifest paths only: no npm, build, filesystem, or live provider.
// Do not derive these from the implementation: this is the four-file contract.
const stable = [
  'lib/bin.js',
  'lib/client.js',
  'lib/index.js',
  'lib/index.d.ts',
]
let passed = 0
function test(name, run) {
  run()
  passed += 1
  process.stdout.write(`ok ${passed} - ${name}\n`)
}
function rejectsWith(names, fragments) {
  assert.throws(() => validateLibArtifactInventory(names), error => {
    assert.match(error.message, /packed lib artifact inventory mismatch/u)
    for (const fragment of fragments) assert.ok(error.message.includes(fragment), error.message)
    return true
  })
}

test('clean four-file inventory permits non-lib package files', () => {
  assert.equal(stable.length, 4)
  assert.doesNotThrow(() => validateLibArtifactInventory(['package.json', ...stable, 'docs/reference.md']))
})
test('all four Finder-style copies are reported', () => {
  const copies = stable.map(name => name.replace(/(\.[^.]+)$/u, ' 2$1'))
  assert.equal(copies.length, 4)
  rejectsWith([...stable, ...copies], ['unexpected lib artifacts', ...copies])
})
for (const entry of stable) {
  test(`missing stable entry is rejected: ${entry}`, () => {
    rejectsWith(stable.filter(name => name !== entry), [`expected exactly 1 ${entry}, found 0`])
  })
}
for (const extra of [
  'lib/nested/index.js',
  'lib/models-Ab12_-xy.js',
  'lib/openai-codex-responses-CD34-uvw.js',
  'lib/index.old.js',
  'lib/legacy.js',
  'lib/invariant.js',
  'lib/invariant.d.ts',
  'lib/index.js.map',
  'lib',
]) {
  test(`unexpected artifact is rejected: ${extra}`, () => {
    rejectsWith([...stable, extra], ['unexpected lib artifacts', extra])
  })
}
test('duplicate stable manifest entry is rejected', () => {
  rejectsWith([...stable, 'lib/index.js'], ['expected exactly 1 lib/index.js, found 2'])
})
test('empty lib inventory is rejected', () => {
  rejectsWith(['package.json'], [...stable])
})
process.stdout.write(`passed ${passed} pack inventory fixture tests\n`)
