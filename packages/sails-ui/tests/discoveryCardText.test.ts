import { readFileSync } from 'fs'
import { join } from 'path'

const src = readFileSync(join(__dirname, '../src/pages/markets/MarketsEntry.tsx'), 'utf8')
const card = src.slice(src.indexOf('export function MarketsDiscoveryCard'), src.indexOf('export function MarketsCallToAction'))

describe('the invitation to other markets with enlarged text', () => {
  it('gives the words a full line under the icon and the close button', () => {
    expect(card).toMatch(/<aside [^>]*max-\[14\.5rem\]:flex-wrap/)
    expect(card).toContain('max-[14.5rem]:order-last max-[14.5rem]:basis-full')
  })
  it('lets both buttons wrap with room around the text', () => {
    expect(card.match(/max-w-full whitespace-normal max-\[14\.5rem\]:py-1\.5/g)).toHaveLength(2)
  })
})
