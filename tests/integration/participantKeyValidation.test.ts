// tests/integration/participantKeyValidation.test.ts
//
// DEP-065 - participant public keys are validated as real curve points where they enter the system and where a NEW
// deposit address or funding is created, against real PostgreSQL and the real MultisigProvider (nothing mocked).
//   1. registration of a key that is not a curve point is refused and nothing is written;
//   2. a historical key row that is not a curve point (written before the validation existed) never leads to a NEW
//      deposit address: the address stays unset;
//   3. a funding attempt on an escrow whose stored key is not a curve point is refused before any explorer call and the
//      escrow keeps its status.
// The completion paths for such an escrow (disputed release/refund, external-completion proof, signer rejection) are
// proved with real PSBTs in tests/multisigProvider.test.ts and tests/multisigRoundProofs.test.ts.
process.env.MOCK_ESCROW = 'false'
process.env.MULTISIG_SEED = process.env.MULTISIG_SEED || 'dep065-integration-test-seed'

import { PrismaClient } from '@prisma/client'
import * as bitcoin from 'bitcoinjs-lib'
import * as ecc from 'tiny-secp256k1'
import { ECPairFactory } from 'ecpair'
import { createHash } from 'crypto'
import { MULTISIG_CAPABILITY_PROFILE_V1 } from '@satsails/p2p-schemas'
import { createPostgresIntegrationHarness } from './postgresTestHarness'
import { createBoundTrade } from './helpers/committedPairFixture'
import { offCurvePubkeyHex, NOT_BELOW_PRIME_PUBKEY_HEX } from '../helpers/offCurvePubkey'
import { insertGen1Escrow } from './helpers/gen1EscrowFixture' // new Gen-1 creation is closed by code: an existing Gen-1 escrow row

bitcoin.initEccLib(ecc)
const ECPair = ECPairFactory(ecc)
const network = bitcoin.networks.testnet

describe('Participant public-key validation (DEP-065, real PostgreSQL, real MultisigProvider)', () => {
  jest.setTimeout(60_000)
  const pg = createPostgresIntegrationHarness()
  let dbAvailable = false
  let prisma: PrismaClient
  let escrowService: typeof import('../../src/modules/open-settlement/escrow.service').escrowService
  const realFetch = global.fetch

  beforeAll(async () => {
    await pg.probe()
    dbAvailable = pg.isAvailable()
    if (!dbAvailable) return
    ;({ prisma } = require('../../src/common/database'))
    ;({ escrowService } = require('../../src/modules/open-settlement/escrow.service'))
  })

  afterEach(() => { global.fetch = realFetch })

  afterAll(async () => {
    if (dbAvailable) await prisma.$disconnect()
  })

  const validKeyHex = (seed: string) => Buffer.from(ECPair.fromPrivateKey(createHash('sha256').update(seed).digest(), { network }).publicKey).toString('hex')

  async function freshEscrow() {
    const bound = await createBoundTrade(prisma, { amount: '0.00100000' })
    const { buyer, seller, trade } = bound
    await bound.commit()
    const escrow = await insertGen1Escrow(prisma, { tradeId: trade.id, lockedAmount: '0.001' })
    return { buyer, seller, trade, escrow }
  }

  const keyRows = (escrowId: string) => prisma.escrowParticipantKey.findMany({ where: { escrowId } })

  it.each([['x below the field prime, no curve point', offCurvePubkeyHex()], ['x not below the field prime', NOT_BELOW_PRIME_PUBKEY_HEX]])(
    'refuses to register a key that is not a curve point and writes nothing (%s)',
    async (_label, invalidKeyHex) => {
      pg.requirePostgres('registration refused')
      const { buyer, seller, escrow } = await freshEscrow()
      await expect(escrowService.submitParticipantKey(escrow.id, buyer.id, invalidKeyHex, MULTISIG_CAPABILITY_PROFILE_V1)).rejects.toThrow(
        'buyer pubkey must be a valid compressed secp256k1 public key'
      )
      await expect(escrowService.submitParticipantKey(escrow.id, seller.id, invalidKeyHex, MULTISIG_CAPABILITY_PROFILE_V1)).rejects.toThrow(
        'seller pubkey must be a valid compressed secp256k1 public key'
      )
      expect(await keyRows(escrow.id)).toHaveLength(0)
      expect((await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })).multisigAddr).toBeNull()
    }
  )

  it('a historical key row that is not a curve point never leads to a new deposit address', async () => {
    pg.requirePostgres('historical row, no new address')
    const { buyer, seller, escrow } = await freshEscrow()
    // a row written before the validation existed (the service would now refuse it)
    await prisma.escrowParticipantKey.create({ data: { escrowId: escrow.id, role: 'seller', participantId: seller.id, pubkey: offCurvePubkeyHex(), capabilityProfile: MULTISIG_CAPABILITY_PROFILE_V1 as any } })
    await expect(
      escrowService.submitParticipantKey(escrow.id, buyer.id, validKeyHex(`buyer-${escrow.id}`), MULTISIG_CAPABILITY_PROFILE_V1)
    ).rejects.toThrow('seller pubkey must be a valid compressed secp256k1 public key')
    expect((await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })).multisigAddr).toBeNull()
  })

  it('refuses to fund an escrow whose stored key is not a curve point, before any explorer call, and keeps its status', async () => {
    pg.requirePostgres('funding refused')
    const { buyer, seller, escrow } = await freshEscrow()
    await escrowService.submitParticipantKey(escrow.id, buyer.id, validKeyHex(`buyer-${escrow.id}`), MULTISIG_CAPABILITY_PROFILE_V1)
    await escrowService.submitParticipantKey(escrow.id, seller.id, validKeyHex(`seller-${escrow.id}`), MULTISIG_CAPABILITY_PROFILE_V1)
    // the historical state: the seller row now holds a key that is not a curve point
    await prisma.escrowParticipantKey.update({ where: { escrowId_role: { escrowId: escrow.id, role: 'seller' } }, data: { pubkey: offCurvePubkeyHex() } })
    const before = await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })
    const explorerCalls: string[] = []
    global.fetch = (async (input: unknown) => { explorerCalls.push(String(input)); throw new Error('the explorer must not be called') }) as typeof fetch

    await expect(escrowService.lockFunds(escrow.id, seller.id)).rejects.toThrow('seller pubkey must be a valid compressed secp256k1 public key')

    expect(explorerCalls).toEqual([])
    const after = await prisma.escrow.findUniqueOrThrow({ where: { id: escrow.id } })
    expect(after.status).toBe(before.status)
    expect(after.txLockId).toBeNull()
  })
})
