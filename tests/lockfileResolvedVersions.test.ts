// tests/lockfileResolvedVersions.test.ts
//
// Pins the versions the lockfile RESOLVES for the packages whose advisories were closed by a dependency update.
// A manifest range alone does not guarantee this: npm keeps a lockfile entry that still satisfies the range,
// so a later lockfile regeneration or a hand merge could bring an old copy back without any manifest change.
// Pure unit test: it only reads package-lock.json. The floors below are the patched releases; raise them
// together with the next advisory, never lower them.
// The vite floor (major 8, >= 8.2.4) belongs to the change that moves the React SDK tooling off vite < 8.

import { readFileSync } from 'fs'
import { join } from 'path'

interface LockEntry { version?: string }
type LockPackages = Record<string, LockEntry>
interface Rule { name: string; major: number; floor: string }

const RULES: Rule[] = [
  { name: 'vitest', major: 4, floor: '4.1.12' },
  { name: '@vitest/mocker', major: 4, floor: '4.1.12' },
  { name: '@vitest/coverage-v8', major: 4, floor: '4.1.12' },
  { name: 'tar', major: 8, floor: '8.1.8' },
]

function parts(version: string): number[] {
  return version.split('-')[0].split('.').map(Number)
}

function atLeast(version: string, floor: string): boolean {
  const a = parts(version)
  const b = parts(floor)
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i]
  }
  return true
}

// Every copy of the package at any depth must pass; no copy at all is a failure too.
function violations(packages: LockPackages, rules: Rule[]): string[] {
  const out: string[] = []
  for (const rule of rules) {
    const copies = Object.entries(packages).filter(([path]) => path.endsWith('node_modules/' + rule.name))
    if (copies.length === 0) out.push('missing ' + rule.name)
    for (const [path, entry] of copies) {
      const version = entry.version ?? ''
      if (parts(version)[0] !== rule.major || !atLeast(version, rule.floor)) {
        out.push(path + ' resolves ' + version + ' (need major ' + rule.major + ', at least ' + rule.floor + ')')
      }
    }
  }
  return out
}

const lock = JSON.parse(readFileSync(join(__dirname, '..', 'package-lock.json'), 'utf8')) as { packages: LockPackages }

describe("package-lock.json resolved versions", () => {
  it("resolves every guarded package at or above its patched release", () => {
    expect(violations(lock.packages, RULES)).toEqual([])
  })

  describe("the checker itself", () => {
    const good: LockPackages = {
      'node_modules/vitest': { version: '4.1.12' },
      'node_modules/@vitest/mocker': { version: '4.1.12' },
      'node_modules/@vitest/coverage-v8': { version: '4.2.0' },
      'node_modules/tar': { version: '8.1.8' },
    }

    it("accepts a lock at the floors", () => {
      expect(violations(good, RULES)).toEqual([])
    })

    it("rejects a copy below the floor at any depth", () => {
      const bad = { ...good, 'packages/sdk-react/node_modules/vitest': { version: '4.1.11' } }
      expect(violations(bad, RULES)).toHaveLength(1)
    })

    it("rejects a wrong major even when the number is higher", () => {
      const bad = { ...good, 'node_modules/tar': { version: '9.0.0' } }
      expect(violations(bad, RULES)).toHaveLength(1)
    })

    it("rejects a package that has no copy at all", () => {
      const { 'node_modules/tar': _tar, ...without } = good
      expect(violations(without, RULES)).toEqual(['missing tar'])
    })
  })
})
