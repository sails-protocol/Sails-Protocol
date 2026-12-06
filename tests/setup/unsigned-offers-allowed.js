// Jest setupFiles (jest.config.js): the existing lanes create BTC trades from plain Offers, without a signed envelope
// revision. Production always requires one (src/modules/open-p2p/trade.service.ts signedOfferRequired()); the tests of
// that requirement set REQUIRE_SIGNED_OFFER themselves. Only applied when the variable is not already set.
if (process.env.REQUIRE_SIGNED_OFFER === undefined) {
  process.env.REQUIRE_SIGNED_OFFER = 'false'
}
