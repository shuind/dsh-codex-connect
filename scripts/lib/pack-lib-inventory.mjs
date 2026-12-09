// Publication contract: four stable entries, with zero lazy pi-ai split chunks.
// Keep this explicit when tsdown.config.ts or its dependency graph changes.
const stableEntries = [
  'lib/bin.js',
  'lib/client.js',
  'lib/index.js',
  'lib/index.d.ts',
]

// Pure validation of npm pack's manifest paths; never import or execute artifacts.
export function validateLibArtifactInventory(names) {
  const libFiles = names.filter(name => name === 'lib' || name.startsWith('lib/'))
  const problems = []
  for (const entry of stableEntries) {
    const count = libFiles.filter(name => name === entry).length
    if (count !== 1) problems.push(`expected exactly 1 ${entry}, found ${count}`)
  }
  const unexpected = libFiles.filter(name => !stableEntries.includes(name))
  if (unexpected.length > 0) problems.push(`unexpected lib artifacts: ${unexpected.join(', ')}`)
  if (problems.length > 0) {
    throw new Error(`packed lib artifact inventory mismatch:\n- ${problems.join('\n- ')}`)
  }
}
