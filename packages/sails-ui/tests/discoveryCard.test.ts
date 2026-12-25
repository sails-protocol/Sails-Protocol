import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { DISCOVERY_SNOOZE_DAYS, shouldShowDiscovery } from '../src/lib/discoveryCard'

const NOW = Date.parse('2026-11-21T12:00:00Z')
const daysAgo = (d: number) => new Date(NOW - d * 86_400_000).toISOString()

describe('markets discovery card', () => {
  it('shows until dismissed', () => {
    expect(shouldShowDiscovery(NOW, null)).toBe(true)
  })
  it('stays hidden during the snooze and returns after it', () => {
    expect(shouldShowDiscovery(NOW, daysAgo(1))).toBe(false)
    expect(shouldShowDiscovery(NOW, daysAgo(DISCOVERY_SNOOZE_DAYS - 1))).toBe(false)
    expect(shouldShowDiscovery(NOW, daysAgo(DISCOVERY_SNOOZE_DAYS))).toBe(true)
  })
  it('an unreadable stored value shows the card instead of hiding it forever', () => {
    expect(shouldShowDiscovery(NOW, 'not a date')).toBe(true)
  })
})

// The Market mounts one card for phones and one for wider screens; a private useState in each brought the closed card
// back when the window crossed the breakpoint. The shared behaviour itself: discoveryCardShared.test.ts.
describe('the two cards of the Market', () => {
  const read = (p: string) => readFileSync(join(__dirname, '../src/pages', p), 'utf8')

  it('are both mounted, and neither keeps its own visibility', () => {
    expect(read('Marketplace.tsx').match(/<MarketsDiscoveryCard /g)).toHaveLength(2)
    const entry = read('markets/MarketsEntry.tsx')
    expect(entry).not.toMatch(/useState\(/)
    expect(entry).toMatch(/const visible = useDiscoveryVisible\(\)/)
    expect(entry).toMatch(/onClick=\{\(\) => dismissDiscovery\(Date\.now\(\)\)\}/)
  })
})
