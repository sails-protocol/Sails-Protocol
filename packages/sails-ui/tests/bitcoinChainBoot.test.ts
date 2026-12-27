import { readFileSync } from "fs"
import { join } from "path"

const read = (f: string) => readFileSync(join(__dirname, "..", f), "utf8")

describe("Bitcoin escrow chain registration at boot", () => {
  it("main.tsx registers the chain once, through the public './bitcoin' entry", () => {
    const main = read("src/main.tsx")
    expect(main.match(/from '@satsails\/p2p-trading-sdk\/bitcoin'/g)).toHaveLength(1)
    expect(main.match(/registerBitcoinEscrowChain\(\)/g)).toHaveLength(1)
    expect(main).not.toMatch(/sails-sdk\/src|globalThis/)
  })
  it("no other source file registers the chain", () => {
    for (const f of ["src/pages/TradeReturn.tsx", "src/components/trade/Gen2EscrowPanel.tsx"]) expect(read(f)).not.toMatch(/registerBitcoinEscrowChain/)
  })
  it("the dev pre-bundle holds both SDK entries (one chunk, one registry)", () => {
    const cfg = read("vite.config.ts")
    expect(cfg).toContain("'@satsails/p2p-trading-sdk', '@satsails/p2p-trading-sdk/bitcoin'")
  })
})
