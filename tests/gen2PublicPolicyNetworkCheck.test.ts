import { readFileSync } from 'fs'
import { join } from 'path'

jest.mock('../src/common/database', () => ({ prisma: {} }))
jest.mock('../src/config', () => ({ config: {} }))
import { GEN2_NETWORKS } from '../src/modules/open-settlement/gen2-gate'

// recordLeafKeys() stores gen2Network() in this table: every network it can return must pass the database check.
describe("gen2 public policy: the network check accepts every Gen-2 network", () => {
  it("the listed networks and the signet rehearsal network are allowed by gen2_escrow_public_policies_network_check", () => {
    // The latest definition of the check: 20261221120000 replaces the one created by 20261213090000.
    const sql = readFileSync(join(__dirname, '../prisma/migrations/20261221120000_gen2_public_policy_signet/migration.sql'), 'utf8')
    const m = /ADD CONSTRAINT "gen2_escrow_public_policies_network_check" CHECK \("network" IN \(([^)]*)\)\)/.exec(sql)
    expect(m).not.toBeNull()
    const allowed = m![1].split(',').map((v) => v.trim().replace(/^'|'$/g, ''))
    expect(allowed).toEqual(expect.arrayContaining([...GEN2_NETWORKS, 'signet']))
  })
})
