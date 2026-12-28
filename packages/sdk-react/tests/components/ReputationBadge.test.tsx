import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { ReputationBadge } from '../../src/components/identity/ReputationBadge'
import { mockReputationScore } from '../mocks/trade.mock'

describe('ReputationBadge', () => {
  it('renders the score, display name, trade count, and the per-trade dispute rate from disputeRateByTrade', () => {
    // the frozen counter ratio (2/18 = 11%) is deliberately different from the per-trade rate (1/20 = 5%)
    render(<ReputationBadge score={mockReputationScore({ total: 42, totalTrades: 18, disputeRate: 2 / 18, disputedTrades: 1, disputeBase: 20, disputeRateByTrade: 1 / 20 })} displayName="alice.sats" />)

    expect(screen.getByLabelText('Reputation score: 42')).toHaveTextContent('42')
    expect(screen.getByText(/alice\.sats/)).toBeInTheDocument()
    expect(screen.getByText(/18 trades/)).toBeInTheDocument()
    expect(screen.getByText(/ · 18 trades · 5% disputed \(1 of 20\)$/)).toBeInTheDocument()
    expect(screen.queryByText(/11% disputed/)).not.toBeInTheDocument()
  })

  it('a node without the per-trade fields: no percentage at all, never the old disputeRate (which can exceed 1)', () => {
    render(<ReputationBadge score={mockReputationScore({ totalTrades: 3, disputeRate: 5 / 3 })} />)
    expect(screen.getByText(/3 trades/)).toBeInTheDocument()
    expect(screen.queryByText(/disputed/)).not.toBeInTheDocument()
    expect(screen.queryByText(/%/)).not.toBeInTheDocument()
  })

  it('base 0 (no completed or disputed trade): no percentage, even with the fields present', () => {
    render(<ReputationBadge score={mockReputationScore({ totalTrades: 0, disputeRate: 0, disputedTrades: 0, disputeBase: 0, disputeRateByTrade: 0 })} />)
    expect(screen.queryByText(/disputed/)).not.toBeInTheDocument()
  })

  it('only disputed trades (base 1, 0 completed): the numbers, never a percentage', () => {
    render(<ReputationBadge score={mockReputationScore({ totalTrades: 0, disputeRate: 0, disputedTrades: 1, disputeBase: 1, disputeRateByTrade: 1 })} />)
    expect(screen.getByText(/ · 0 completed trades · 1 of 1 disputed$/)).toBeInTheDocument()
    expect(screen.queryByText(/%/)).not.toBeInTheDocument()
  })

  it('the percentage comes with its numbers, also when most trades were disputed', () => {
    render(<ReputationBadge score={mockReputationScore({ totalTrades: 1, disputedTrades: 5, disputeBase: 6, disputeRateByTrade: 5 / 6 })} />)
    expect(screen.getByText(/ · 1 trade · 83% disputed \(5 of 6\)$/)).toBeInTheDocument()
  })

  it('"100%" only when every trade was disputed; just below reads ">99%"', () => {
    const { unmount } = render(<ReputationBadge score={mockReputationScore({ totalTrades: 1, disputedTrades: 399, disputeBase: 400, disputeRateByTrade: 399 / 400 })} />)
    expect(screen.getByText(/ · >99% disputed \(399 of 400\)$/)).toBeInTheDocument()
    unmount()
    render(<ReputationBadge score={mockReputationScore({ totalTrades: 2, disputedTrades: 2, disputeBase: 2, disputeRateByTrade: 1 })} />)
    expect(screen.getByText(/ · 2 trades · 100% disputed \(2 of 2\)$/)).toBeInTheDocument()
  })

  it.each([
    ['no count of disputed trades', { disputeBase: 6, disputeRateByTrade: 5 / 6 }],
    ['no rate', { disputedTrades: 5, disputeBase: 6 }],
    ['more disputed trades than the base', { disputedTrades: 7, disputeBase: 6, disputeRateByTrade: 1 }],
    ['a rate above 1', { disputedTrades: 5, disputeBase: 6, disputeRateByTrade: 5 / 3 }],
    ['a rate below 0', { disputedTrades: 5, disputeBase: 6, disputeRateByTrade: -0.1 }],
    ['a rate that is not a number', { disputedTrades: 5, disputeBase: 6, disputeRateByTrade: NaN }],
    ['a count that is not whole', { disputedTrades: 0.5, disputeBase: 6, disputeRateByTrade: 0.1 }],
  ])('an answer that does not add up shows nothing about disputes: %s', (_name, fields) => {
    render(<ReputationBadge score={mockReputationScore(fields)} />)
    expect(screen.getByText(/ · 18 trades$/)).toBeInTheDocument()
    expect(screen.queryByText(/disputed/)).not.toBeInTheDocument()
  })

  it('the percentage is the one of the two numbers shown, rounded to the nearest, whatever the rate sent', () => {
    render(<ReputationBadge score={mockReputationScore({ disputedTrades: 2, disputeBase: 3, disputeRateByTrade: 0.1 })} />)
    expect(screen.getByText(/ · 67% disputed \(2 of 3\)$/)).toBeInTheDocument()
  })

  it('several disputed trades and none completed: still no percentage', () => {
    render(<ReputationBadge score={mockReputationScore({ totalTrades: 0, disputedTrades: 3, disputeBase: 3, disputeRateByTrade: 1 })} />)
    expect(screen.getByText(/ · 0 completed trades · 3 of 3 disputed$/)).toBeInTheDocument()
    expect(screen.queryByText(/%/)).not.toBeInTheDocument()
  })

  it('a small non-zero rate reads "<1%", never "0%"; a real zero reads "0%"', () => {
    const { unmount } = render(<ReputationBadge score={mockReputationScore({ disputedTrades: 1, disputeBase: 400, disputeRateByTrade: 1 / 400 })} />)
    expect(screen.getByText(/· <1% disputed \(1 of 400\)/)).toBeInTheDocument()
    unmount()
    render(<ReputationBadge score={mockReputationScore({ disputedTrades: 0, disputeBase: 12, disputeRateByTrade: 0 })} />)
    expect(screen.getByText(/· 0% disputed \(0 of 12\)/)).toBeInTheDocument()
  })

  it('falls back to a publicKey prefix when displayName is missing', () => {
    render(<ReputationBadge score={mockReputationScore()} publicKey="ed25519-0123456789abcdef" />)
    expect(screen.getByText(/ed25519-01/)).toBeInTheDocument()
  })

  it('falls back to the participantId prefix when neither displayName nor publicKey is given — no identity fields ride along on ReputationScore itself', () => {
    render(<ReputationBadge score={mockReputationScore({ participantId: 'participant-abcdef123456' })} />)
    expect(screen.getByText(/participan/)).toBeInTheDocument()
  })

  it('uses singular "trade" for exactly one trade', () => {
    render(<ReputationBadge score={mockReputationScore({ totalTrades: 1, disputeRate: 0 })} />)
    expect(screen.getByText(/1 trade(?!s)/)).toBeInTheDocument()
  })

  it('omits the dispute-rate segment for a new trader (totalTrades 0, no per-trade fields)', () => {
    render(<ReputationBadge score={mockReputationScore({ totalTrades: 0, disputeRate: 0 })} />)
    expect(screen.queryByText(/disputed/)).not.toBeInTheDocument()
  })
})
