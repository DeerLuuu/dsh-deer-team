import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

export const policy = JSON.parse(readFileSync(new URL('../compatibility.json', import.meta.url), 'utf8'))
// pnpm 12 writes the workspace policy in block style, while older source
// snapshots may still hold a JSON document (also valid YAML). Parse both forms
// without taking a runtime dependency from the shipped diagnostics script.
export function parseWorkspacePolicy(text) {
  if (text.trimStart().startsWith('{')) return JSON.parse(text)
  const root = {}
  let current = null
  let currentKey = null
  const scalar = (raw) => {
    const value = raw.trim()
    if (value.startsWith("'") && value.endsWith("'")) return value.slice(1, -1).replaceAll("''", "'")
    if (value.startsWith('"') && value.endsWith('"')) {
      try { return JSON.parse(value) } catch { return value.slice(1, -1) }
    }
    if (value === 'true') return true
    if (value === 'false') return false
    if (/^-?\d+$/.test(value)) return Number(value)
    return value
  }
  const keyOf = (raw) => scalar(raw)
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trimEnd()
    if (line.trim() === '' || line.trimStart().startsWith('#')) continue
    if (!/^\s/.test(line)) {
      const match = /^([^:]+):\s*(.*)$/.exec(line)
      if (match === null) continue
      currentKey = keyOf(match[1])
      if (match[2].trim() === '') {
        current = {}
        root[currentKey] = current
      } else {
        current = null
        root[currentKey] = scalar(match[2])
      }
      continue
    }
    if (current === null) continue
    const item = /^\s+-\s+(.*)$/.exec(line)
    if (item !== null) {
      if (!Array.isArray(current)) {
        current = []
        root[currentKey] = current
      }
      current.push(scalar(item[1]))
      continue
    }
    const match = /^\s+(.+?):\s*(.*)$/.exec(line)
    if (match !== null && !Array.isArray(current)) current[keyOf(match[1])] = scalar(match[2])
  }
  return root
}

export const workspacePolicy = parseWorkspacePolicy(readFileSync(new URL('../pnpm-workspace.yaml', import.meta.url), 'utf8'))

// Contract consumed by the published server entry and client module table.
// Keeping this independent from package.json catches accidentally deleted peers.
export const requiredHostPeers = [
  '@deepseek-ai/cordis', '@deepseek-ai/schemastery', 'react',
  ...[
    'agent', 'api-session-controller', 'client-connection', 'client-locale',
    'client-store', 'client-ui-chat', 'client-ui-conversation', 'client-ui-layout',
    'client-ui-model-selection', 'client-ui-primitives', 'client-ui-renderer',
    'client-ui-session', 'client-ui-slots', 'commands', 'llm', 'session',
    'session-projection', 'subagent', 'system-prompt', 'tools', 'util-values',
  ].map(name => `@deepseek-ai/dsh-${name}`),
]

// These are value imports of the server entry, so optional-peer metadata does
// not make an unresolved installation executable. Client services can instead
// be supplied by the host's browser module table.
export const serverRuntimePeers = [
  '@deepseek-ai/schemastery', '@deepseek-ai/dsh-agent', '@deepseek-ai/dsh-llm',
  '@deepseek-ai/dsh-session', '@deepseek-ai/dsh-subagent', '@deepseek-ai/dsh-tools',
]

/** `major.minor` line of an exact version, or undefined when unparseable. */
export function hostLineOf(version) {
  const match = /^(\d+)\.(\d+)\./.exec(version)
  return match === null ? undefined : `${match[1]}.${match[2]}`
}

/** The declared host line (`^0.2.0` → `0.2`), or undefined when malformed. */
export function hostRangeLine(input = policy) {
  const match = /^\^(\d+)\.(\d+)\.0$/.exec(typeof input.hostRange === 'string' ? input.hostRange : '')
  return match === null ? undefined : `${match[1]}.${match[2]}`
}

export function validatePolicy(input) {
  if (input.schemaVersion !== 1 || input.previewTag !== 'next') throw new Error('Unsupported compatibility policy')
  const hosts = input.supportedHosts
  if (!Array.isArray(hosts) || hosts.length === 0) throw new Error('supportedHosts must list exact tested host targets')
  const versions = new Set()
  for (const host of hosts) {
    if (typeof host.version !== 'string' || !/^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(host.version)
        || host.version.trim() !== host.version || versions.has(host.version)
        || !['recommended', 'preview', 'legacy'].includes(host.track)) {
      throw new Error('Host targets must be unique exact versions with an explicit track')
    }
    versions.add(host.version)
  }
  const recommended = hosts.filter(host => host.track === 'recommended')
  if (recommended.length !== 1 || recommended[0].version !== input.recommendedHost) throw new Error('Exactly one recommended host is required')
  if (/-(alpha|beta)\./.test(input.recommendedHost)) throw new Error('Alpha/beta hosts cannot be the ordinary-user recommendation')
  if (typeof input.hostRange !== 'string' || hostRangeLine(input) === undefined) {
    throw new Error('hostRange must be a caret major.minor line range such as ^0.2.0')
  }
  const candidates = input.sourceCandidates ?? []
  if (!Array.isArray(candidates)) throw new Error('sourceCandidates must be an array')
  for (const candidate of candidates) {
    if (typeof candidate.version !== 'string' || candidate.version.trim() !== candidate.version
        || !/^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$/.test(candidate.version)
        || versions.has(candidate.version)
        || candidate.repository !== 'https://github.com/deepseek-ai/deepseek-harness'
        || typeof candidate.commit !== 'string' || candidate.commit.length !== 40 || !/^[a-f0-9]{40}$/.test(candidate.commit)
        || typeof candidate.evidence !== 'string' || !candidate.evidence.startsWith('docs/')) {
      throw new Error('Source candidates require a unique exact version, official repository, commit and evidence')
    }
    versions.add(candidate.version)
  }
  // Only published targets enter the npm download/CI matrix.
  return hosts.map(host => host.version)
}

export function declaredHostVersions(input = policy) {
  return [...validatePolicy(input), ...(input.sourceCandidates ?? []).map(candidate => candidate.version)]
}

export function validatePackageCompatibility(pkg, input = policy, workspace = workspacePolicy) {
  const versions = validatePolicy(input)
  const declaredVersions = declaredHostVersions(input)
  const line = hostRangeLine(input)
  for (const name of requiredHostPeers) {
    if (typeof pkg.peerDependencies?.[name] !== 'string' || pkg.peerDependencies[name].trim() === '') {
      throw new Error(`Missing required host peer declaration: ${name}`)
    }
  }
  const baseline = pkg.devDependencies?.['@deepseek-ai/dsh']
  if (!versions.includes(baseline)) throw new Error('Development host must be an exact supported target')
  for (const [name, version] of Object.entries(pkg.devDependencies ?? {})) {
    if (name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-')) {
      if (version !== baseline) throw new Error(`${name} must match the exact development host ${baseline}`)
    }
  }
  if (pkg.pnpm?.overrides) throw new Error('Move pnpm.overrides to pnpm-workspace.yaml for pnpm 11')
  const overrides = workspace.overrides ?? {}
  const dshNames = Object.keys(pkg.devDependencies ?? {}).filter(name => name === '@deepseek-ai/dsh' || name.startsWith('@deepseek-ai/dsh-'))
  for (const name of dshNames) {
    if (overrides[name] !== baseline) throw new Error(`${name} requires an exact pnpm override to ${baseline}`)
  }
  for (const [name, version] of Object.entries(overrides)) {
    if (name.includes('@deepseek-ai/dsh')) {
      if (!/^@deepseek-ai\/dsh(?:-[a-z0-9-]+)?$/.test(name)) {
        throw new Error(`${name} override must use a bare DSH package name, without ranges or parent selectors`)
      }
      if (version !== baseline) throw new Error(`${name} override must match the development host ${baseline}`)
    }
  }
  // Line policy: every dsh-* peer carries the host line range exactly once plus
  // exact arms for every declared target OUTSIDE that line (legacy hosts and
  // off-line source candidates). Arms may not float, so a range can never
  // absorb a different major.minor line (for example 0.3) by accident.
  const offLine = declaredVersions.filter(version => hostLineOf(version) !== line)
  for (const [name, range] of Object.entries(pkg.peerDependencies ?? {})) {
    if (name !== '@deepseek-ai/dsh' && !name.startsWith('@deepseek-ai/dsh-')) continue
    const arms = range.split('||').map(value => value.trim()).filter(value => value !== '')
    if (arms.filter(arm => arm === input.hostRange).length !== 1) {
      throw new Error(`${name} peer range must contain the host line range "${input.hostRange}" exactly once`)
    }
    for (const version of offLine) {
      if (!arms.includes(version)) {
        throw new Error(`${name} peer range must enumerate off-line declared target ${version}; line ${line} is covered by ${input.hostRange}`)
      }
    }
    for (const arm of arms) {
      if (arm === input.hostRange) continue
      if (!declaredVersions.includes(arm)) {
        throw new Error(`${name} peer range arm "${arm}" must be the host line range or an exact declared host target`)
      }
    }
  }
  return versions
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  const hosts = validatePackageCompatibility(pkg)
  if (process.argv[2] === '--github-output') console.log(`hosts=${JSON.stringify(hosts)}`)
  else if (process.argv.length === 2) console.log(`Compatibility targets: ${hosts.join(', ')} (host line ${policy.hostRange})`)
  else throw new Error('Usage: node scripts/compatibility.mjs [--github-output]')
}
