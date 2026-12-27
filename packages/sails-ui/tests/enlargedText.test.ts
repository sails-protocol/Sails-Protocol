import { readFileSync } from 'fs'
import { join } from 'path'

const src = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')

describe('phones with enlarged text', () => {
  it('gives the offer text room: the action moves below instead of covering it', () => {
    const card = src('components/marketplace/OfferCard.tsx')
    expect(card).toContain('className="offer-row flex-wrap items-start"')
    // In rem, so it grows with the text; at normal size it fits beside the action from 320 px up.
    expect(card).toContain('className="min-w-0 grow basis-24"')
    expect(card.match(/ml-auto shrink-0 self-center/g)).toHaveLength(2)
    expect(card).not.toContain('whitespace-nowrap')
  })

  it('shows the whole prompt of the asset field instead of cutting it', () => {
    expect(src('components/marketplace/AssetPicker.tsx')).toContain("hideAllOption ? 'text-left leading-tight text-brand-text-muted'")
  })

  it('keeps the new offer button inside the screen', () => {
    expect(src('pages/Marketplace.tsx')).toMatch(/className: 'h-auto max-w-full shrink-0 [^']*whitespace-normal' }\)\)}>\s*<Plus/)
  })
})
