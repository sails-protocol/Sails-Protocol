import { config } from '../../config'

/** BTC trades accept only an owner-signed Offer revision. Tests may turn it off (REQUIRE_SIGNED_OFFER=false); production never. */
export const signedOfferRequired = (): boolean => config.isProduction || config.features?.requireSignedOffer !== false
