jest.mock('../src/modules/operational-fee', () => ({
  verifyAndSignWithinNetworkConditions: jest.fn(() => ({ status: 'signed', signedPsbtBase64: 'signed' })),
}))

import { verifyAndSignWithChainReadings, verifyAndSignWithSourceReading } from '../src/modules/chain-signing'
import { verifyAndSignWithinNetworkConditions } from '../src/modules/operational-fee'

const sign = verifyAndSignWithinNetworkConditions as jest.Mock
const hash = 'a'.repeat(64)
const node = () => ({ network: 'regtest', synced: true, targetBlocks: 3, feeRateSatPerVb: 10, tipHeight: 100, hashAtExplorerTip: hash, readAt: new Date() })
const explorer = () => ({ feeRateSatPerVb: 12, tipHeight: 100, tipHash: hash, readAt: new Date() })
const key = new Uint8Array(32)
const expected = { network: 'regtest' } as never
const call = (readings: object) => verifyAndSignWithChainReadings('psbt', expected, ['x'], key, readings as never)

describe('verifyAndSignWithChainReadings', () => {
  beforeEach(() => sign.mockClear())

  it.each(['node', 'explorer'])('signs nothing when the %s reading is unavailable', (side) => {
    expect(call({ node: node(), explorer: explorer(), [side]: null })).toEqual({ status: 'readingsRefused', reason: 'chain reading unavailable' })
    expect(sign).not.toHaveBeenCalled()
  })

  it('signs nothing when the readings are refused, judged against the intent network', () => {
    expect(call({ node: { ...node(), network: 'mainnet' }, explorer: explorer() })).toEqual({ status: 'readingsRefused', reason: 'node is on another network' })
    expect(sign).not.toHaveBeenCalled()
  })

  it('passes only the agreed rate on, with the other conditions untouched', () => {
    expect(call({ node: node(), explorer: explorer(), committedMaxFeeRate: 7, confirmedDigest: 'd' })).toEqual({ status: 'signed', signedPsbtBase64: 'signed' })
    expect(sign).toHaveBeenCalledWith('psbt', expected, ['x'], key, { committedMaxFeeRate: 7, confirmedDigest: 'd', referenceFeeRate: 10 })
  })
})

describe('verifyAndSignWithSourceReading', () => {
  beforeEach(() => sign.mockClear())
  const genesis = '0f9188f13cb7b2c71f2a335e3a4fc328bf5beb436012afca590b1a11466e2206'
  const reading = () => ({ genesisHash: genesis, tipHash: hash, tipHeight: 100, tipTimestamp: Date.now() / 1000, hashAtTipHeight: hash, feeRateSatPerVb: 6, readAt: new Date() })
  const one = (extra: object) => verifyAndSignWithSourceReading('psbt', expected, ['x'], key, { reading: reading(), ...extra } as never)

  it('signs nothing without a reading', () => {
    expect(verifyAndSignWithSourceReading('psbt', expected, ['x'], key, { reading: null })).toEqual({ status: 'readingsRefused', reason: 'chain reading unavailable' })
    expect(sign).not.toHaveBeenCalled()
  })

  it('signs nothing when the reading is refused, judged against the intent network', () => {
    expect(one({ reading: { ...reading(), genesisHash: 'f'.repeat(64) } })).toEqual({ status: 'readingsRefused', reason: 'source is on another network' })
    expect(one({ minTipHeight: 101 })).toMatchObject({ status: 'readingsRefused' })
    expect(sign).not.toHaveBeenCalled()
  })

  it('passes the source fee on as the reference, with the other conditions untouched', () => {
    expect(one({ committedMaxFeeRate: 7 })).toEqual({ status: 'signed', signedPsbtBase64: 'signed' })
    expect(sign).toHaveBeenCalledWith('psbt', expected, ['x'], key, { committedMaxFeeRate: 7, referenceFeeRate: 6 })
  })
})
