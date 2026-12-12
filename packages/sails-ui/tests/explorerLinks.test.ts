import { explorerTxUrl } from '../src/lib/explorerLinks'

const HASH = 'ab'.repeat(32)

describe("explorerTxUrl", () => {
  it("picks the explorer by network", () => {
    expect(explorerTxUrl('bitcoin', HASH)).toBe(`https://mempool.space/tx/${HASH}`)
    expect(explorerTxUrl('ethereum', `0x${HASH}`)).toBe(`https://etherscan.io/tx/0x${HASH}`)
    expect(explorerTxUrl('tron', HASH)).toBe(`https://tronscan.org/#/transaction/${HASH}`)
  })

  it("gives no link without a recorded hash, off a listed network, or for a malformed hash", () => {
    expect(explorerTxUrl('bitcoin', undefined)).toBeNull()
    expect(explorerTxUrl('regtest', HASH)).toBeNull()
    expect(explorerTxUrl('USDT', HASH)).toBeNull()
    expect(explorerTxUrl('toString', HASH)).toBeNull()
    expect(explorerTxUrl('bitcoin', `${HASH}/../x`)).toBeNull()
    expect(explorerTxUrl('ethereum', HASH)).toBeNull()
  })
})
