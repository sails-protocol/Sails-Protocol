/**
 * Gen-2 only (the build asks the node for the Gen-2 rail): an offer may be published, and a negotiation started, only with a
 * payment method the V3 commitment accepts. Same list as the commitment itself, no second list. Pure; the screens pass the flag.
 * Not the same thing as a payment wallet (PicPay, Mercado Pago...) and not the SDK's integrating wallets.
 */
import { commitmentAcceptsMethod } from './commitment'

/** True when this method must be stopped before publishing. */
export const gen2RefusesMethod = (gen2On: boolean, method: string): boolean => gen2On && !commitmentAcceptsMethod(method)

/** True when none of the offer's methods can start a negotiation (existing offers stay as they are; only the start is withheld). */
export const gen2CannotStart = (gen2On: boolean, methods: readonly string[]): boolean => gen2On && !methods.some(commitmentAcceptsMethod)
