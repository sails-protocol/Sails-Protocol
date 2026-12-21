// The key set of a deposit address, against real PostgreSQL and the real MultisigProvider (nothing mocked):
//   1. once the address exists no participant key changes; an identical resubmission writes nothing;
//   2. buyer, seller and arbiter keys are pairwise different;
//   3. submissions racing each other never leave an address derived from keys other than the persisted ones.
process.env.MOCK_ESCROW = 'false'
process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'key-immutability-integration-seed'

import { PrismaClient } from '@prisma/client'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from 'tiny-secp256k1'
import { ECPairFactory } from 'ecpair'
import { createHash } from 'crypto'
import { MULTISIG_CAPABILITY_PROFILE_V1 as PROFILE } from '@satsails/p2p-schemas'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { createBoundTrade } from './helpers/committedPairFixture'
import { insertGen1Escrow } from './helpers/gen1EscrowFixture' // new Gen-1 creation is closed by code: an existing Gen-1 escrow row

bitcoin.initEccLib(ecc)
const ECPair = ECPairFactory(ecc)

describe('Participant key set immutability (real PostgreSQL)', () => {
  jest.setTimeout(180_000)
  const pg = createPostgresIntegrationHarness()
  let prisma: PrismaClient
  let escrowService: typeof import('../../src/modules/open-settlement/escrow.service').escrowService
  let multisigProvider: typeof import('../../src/modules/open-settlement/multisig.provider').multisigProvider

  beforeAll(async () => {
    await pg.probe()
    if (!pg.isAvailable()) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
    ;({ multisigProvider } = require('../../src/modules/open-settlement/multisig.provider'))
  })
  afterAll(async () => { if (prisma) await prisma.$disconnect() })

  const key = (seed: string) => Buffer.from(ECPair.fromPrivateKey(createHash('sha256').update(seed).digest(), { network: bitcoin.networks.testnet }).publicKey).toString('hex')

  async function freshEscrow() {
    const bound = await createBoundTrade(prisma, { amount: '0.00100000' })
    await bound.commit()
    const { buyer, seller, trade } = bound
    const escrow = await insertGen1Escrow(prisma, { tradeId: trade.id, lockedAmount: '0.001' })
    const submit = (who: { id: string }, k: string) => escrowService.submitParticipantKey(escrow.id, who.id, k, PROFILE)
    return { buyer, seller, trade, escrow, submit }
  }
  const rows = (escrowId: string) => prisma.escrowParticipantKey.findMany({ where: { escrowId }, orderBy: { role: 'asc' } })
  const addressOf = async (escrowId: string) => (await prisma.escrow.findUniqueOrThrow({ where: { id: escrowId } })).multisigAddr

  async function expectCoherent(escrowId: string, tradeId: string) {
    const byRole = Object.fromEntries((await rows(escrowId)).map((r) => [r.role, r.pubkey]))
    const derived = await multisigProvider.getDepositAddress(tradeId, byRole.buyer, byRole.seller)
    expect(await addressOf(escrowId)).toBe(derived.address)
    expect(byRole.arbiter).toBe(derived.arbiterPubkeyHex)
  }

  it('changes nothing once the address exists, and an identical resubmission writes nothing', async () => {
    pg.requirePostgres('immutability')
    const e = await freshEscrow()
    await e.submit(e.buyer, key('b1-' + e.escrow.id))
    await e.submit(e.seller, key('s1-' + e.escrow.id))
    const before = await rows(e.escrow.id)
    const address = await addressOf(e.escrow.id)

    await expect(e.submit(e.buyer, key('b2-' + e.escrow.id))).rejects.toThrow('can no longer change')
    await expect(e.submit(e.seller, key('s2-' + e.escrow.id))).rejects.toThrow('can no longer change')
    expect((await e.submit(e.buyer, key('b1-' + e.escrow.id))).escrow.multisigAddr).toBe(address)
    expect(await rows(e.escrow.id)).toEqual(before)
    await expectCoherent(e.escrow.id, e.trade.id)
  })

  it('refuses the same key for two roles, including a client key equal to the arbiter key', async () => {
    pg.requirePostgres('distinct keys')
    const e = await freshEscrow()
    await e.submit(e.buyer, key('same-' + e.escrow.id))
    await expect(e.submit(e.seller, key('same-' + e.escrow.id))).rejects.toThrow('must use a different public key')
    expect(await rows(e.escrow.id)).toHaveLength(1)

    const arbiter = (await multisigProvider.getDepositAddress(e.trade.id, key('x'), key('y'))).arbiterPubkeyHex
    for (const same of [arbiter, arbiter.toUpperCase()]) {
      await expect(e.submit(e.seller, same)).rejects.toThrow('must use a different public key')
    }
    // Never stored: only the buyer row exists, no arbiter row, no address.
    expect((await rows(e.escrow.id)).map((r) => r.role)).toEqual(['buyer'])
    expect(await addressOf(e.escrow.id)).toBeNull()

    await e.submit(e.seller, key('other-' + e.escrow.id))
    await expectCoherent(e.escrow.id, e.trade.id)
  })

  it('still refuses to derive when the arbiter key changed between the two checks', async () => {
    pg.requirePostgres('arbiter rotation')
    const e = await freshEscrow()
    await e.submit(e.buyer, key('rot-b-' + e.escrow.id))
    const arbiter = (await multisigProvider.getDepositAddress(e.trade.id, key('x'), key('y'))).arbiterPubkeyHex
    // The first check sees another arbiter; the derivation uses the one equal to the seller key.
    const spy = jest.spyOn(multisigProvider, 'defaultArbiterPubkeyHex').mockReturnValueOnce(key('previous-arbiter'))
    await expect(e.submit(e.seller, arbiter)).rejects.toThrow('must use a different public key')
    spy.mockRestore()
    expect((await rows(e.escrow.id)).map((r) => r.role)).toEqual(['buyer', 'seller'])
    expect(await addressOf(e.escrow.id)).toBeNull()

    await e.submit(e.seller, key('rot-s-' + e.escrow.id))
    await expectCoherent(e.escrow.id, e.trade.id)
  })

  it('discards an address derived from a key that was replaced during the derivation', async () => {
    pg.requirePostgres('stale derivation')
    const e = await freshEscrow()
    await e.submit(e.buyer, key('st-b1-' + e.escrow.id))
    const replacement = key('st-b2-' + e.escrow.id)
    const derive = multisigProvider.getDepositAddress.bind(multisigProvider)
    const spy = jest.spyOn(multisigProvider, 'getDepositAddress').mockImplementationOnce(async (...args) => {
      await prisma.escrowParticipantKey.update({ where: { escrowId_role: { escrowId: e.escrow.id, role: 'buyer' } }, data: { pubkey: replacement } })
      return derive(...args)
    })
    await e.submit(e.seller, key('st-s-' + e.escrow.id))
    spy.mockRestore()
    expect(await addressOf(e.escrow.id)).toBeNull()
    expect((await rows(e.escrow.id)).map((r) => r.role)).toEqual(['buyer', 'seller'])

    await e.submit(e.buyer, replacement)
    await expectCoherent(e.escrow.id, e.trade.id)
  })

  it('commits the address and the arbiter row together or neither', async () => {
    pg.requirePostgres('atomic commit')
    const e = await freshEscrow()
    await e.submit(e.buyer, key('at-b-' + e.escrow.id))
    const { escrowRepository } = require('../../src/modules/open-settlement/escrow-repository')
    const write = escrowRepository.updateMultisigAddr.bind(escrowRepository)
    const spy = jest.spyOn(escrowRepository, 'updateMultisigAddr').mockImplementationOnce(async (...args: unknown[]) => {
      await write(...args)
      throw new Error('failure after the address write')
    })
    await expect(e.submit(e.seller, key('at-s-' + e.escrow.id))).rejects.toThrow('failure after the address write')
    spy.mockRestore()
    expect(await addressOf(e.escrow.id)).toBeNull()
    expect((await rows(e.escrow.id)).map((r) => r.role)).toEqual(['buyer', 'seller'])
  })

  it('racing submissions never leave an address derived from other keys than the persisted ones', async () => {
    pg.requirePostgres('race')
    for (let round = 0; round < 8; round++) {
      const e = await freshEscrow()
      await e.submit(e.buyer, key(`r-b0-${e.escrow.id}`))
      const results = await Promise.allSettled([
        e.submit(e.seller, key(`r-s-${e.escrow.id}`)),
        e.submit(e.buyer, key(`r-b1-${e.escrow.id}`)),
        e.submit(e.buyer, key(`r-b2-${e.escrow.id}`)),
      ])
      expect(results[0].status).toBe('fulfilled')
      expect((await rows(e.escrow.id)).filter((r) => r.role === 'arbiter')).toHaveLength(1)
      await expectCoherent(e.escrow.id, e.trade.id)
    }
  })

  it('does not derive while another holder has the escrow lock', async () => {
    pg.requirePostgres('lock')
    const e = await freshEscrow()
    await e.submit(e.buyer, key('l-b-' + e.escrow.id))
    const { withEscrowFundingLock } = require('../../src/modules/open-settlement/escrow-lifecycle')
    let release!: () => void
    let held!: () => void
    const isHeld = new Promise<void>((r) => { held = r })
    const holder = withEscrowFundingLock(e.escrow.id, async () => { held(); await new Promise<void>((r) => { release = r }) })
    await isHeld
    let settled = false
    const pending = e.submit(e.seller, key('l-s-' + e.escrow.id)).finally(() => { settled = true })
    await new Promise((r) => setTimeout(r, 500))
    expect(settled).toBe(false)
    expect(await rows(e.escrow.id)).toHaveLength(1)
    release()
    await holder
    await pending
    await expectCoherent(e.escrow.id, e.trade.id)
  })
})
