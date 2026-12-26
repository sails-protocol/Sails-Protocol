import { readFileSync } from 'fs'
import { join } from 'path'

const src = (p: string) => readFileSync(join(__dirname, '../src/components/layout', p), 'utf8')

describe('the phone bar with enlarged text', () => {
  const bar = src('BottomNav.tsx')
  it('goes to two rows of two under 14.5rem, the icon beside the whole label', () => {
    expect(bar).toContain('max-[14.5rem]:grid max-[14.5rem]:grid-cols-[auto_auto]')
    expect(bar).toContain('max-[14.5rem]:flex-row')
  })
  it('keeps a touch target of at least 44 px and marks the current page without color alone', () => {
    expect(Number(bar.match(/max-\[14\.5rem\]:min-h-\[(\d+)px\]/)?.[1])).toBeGreaterThanOrEqual(44)
    expect(bar).toMatch(/isActive && <span className="absolute[^"]*max-\[14\.5rem\]:w-\[3px\]/)
    expect(bar).toContain("aria-current={isActive ? 'page' : undefined}")
  })
  it('puts the number of waiting trades beside the icon, not over the label', () => {
    expect(src('Sidebar.tsx')).toContain('-top-2 max-[14.5rem]:static')
  })
})
