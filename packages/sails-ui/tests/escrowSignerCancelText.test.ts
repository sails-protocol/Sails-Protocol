import { readFileSync } from 'fs'
import { join } from 'path'
import { T } from '../src/escrow-signer/texts'

const app = readFileSync(join(__dirname, '../src/escrow-signer/app.ts'), 'utf8')

describe('signer cancel text matches the flow', () => {
  it('"Cancelar volta à negociação" only where a return exists; the file flow says it signs nothing', () => {
    const uses = app.split('\n').filter((l) => l.includes('T.cancelText'))
    expect(uses.length).toBe(3)
    for (const l of uses) expect(l).toMatch(/(back|note) \? T\.cancelText : T\.cancelTextFile/)
    expect(app).not.toMatch(/T\.cancelText\)/)
  })
  it('the header claims only what is true (the encrypted backup can leave the device)', () => {
    expect(T.header).toBe("O Sails nunca recebe sua chave privada.")
    expect(T.header).not.toMatch(/não sai deste dispositivo/)
  })
})

describe("the phrase on screen does not change behind the person's back", () => {
  it("\"Voltar\" from the check shows the same phrase; only another size makes a new one; leaving the flow forgets it", () => {
    expect(app).toMatch(/if \(current\?\.count !== count\) current = \{ count, entropy: newEntropy\(count\) \}/)
    expect(app.match(/newEntropy\(/g)).toHaveLength(1) // the only place a phrase is created
    expect(app).toMatch(/button\(T\.back, \(\) => showPhrase\(count\), 'secondary'\)/) // back from the check
    expect(app).toMatch(/current = null\n\s+choosePassword/) // done: nothing left in memory
    expect(app).toMatch(/const start = \(\) => \{ current = null;/) // start over: new phrase
  })
})
