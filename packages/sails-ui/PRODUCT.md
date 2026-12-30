# Product

<!-- impeccable:product-schema 1 -->

## Platform

The current reference application in this package is web
(Vite/React, Tailwind and shadcn/ui). Desktop-sized web layouts are not
proof of an installable desktop or native mobile application.

## Users

- Individuals using Sails Market itself to discover and trade supported
  assets with counterparties, across supported networks and fiat/payment
  methods. A working reference product must not assume the person is an
  integration engineer or already uses a partner wallet.
- Developers, wallet teams, fintechs and other integrators using the
  public SDK to build their own product. Optional reusable UI components
  and white-label presentation should shorten integration without
  requiring adoption of the Market product or its branding.
- Operators, arbiters and agents have role-specific tasks and authority.
  Their tooling is distinct from the end-trader's surface; it must not
  gain authority or access merely by sharing implementation components.

## Product Purpose

Sails Protocol provides open infrastructure for global peer-to-peer
financial markets. Sails Market is its first-party reference application,
while the SDK is the public integration contract. The goal is to prove
the same contracts in a complete, usable product and then make the
integration reproducible outside this repository.

The reusable UI and the Market product are distinct deliverables; the
current package contains reference application and UI code. Shared
components may be adopted, adapted or rebranded without changing
protocol semantics, custody or authorization. The package does not
claim an independently released end-to-end Gen-2 white-label kit.

## Positioning

Non-custody is a normative protocol invariant; actual custody,
authorization and production eligibility depend on the selected rail
and implementation. The server-seed `WDK_USDT_EVM` reference path is
production-ineligible, and `SAFE_GUARD_EVM` remains unactivated (see
[Security Model](../../docs/SECURITY_MODEL.md)). The Market is multi-asset, multi-network and
multi-fiat by design; the first Bitcoin rehearsal is not the product's
scope. Neither the visual presence of an asset or payment method nor
a wallet's ability to send funds proves eligibility to sign an escrow.

A user-facing wallet path and external wallet integration are distinct
paths. The integrated wallet is a product objective; native and
external wallet compatibility must be demonstrated for each supported
operation, asset and network. Agent assistance is optional and
capability-scoped. Recommendations and negotiation do not confer
unilateral settlement authority.

## Operating Context

The current web application routes include market discovery and offer
details, login/profile/settings, publishing, active and historical
trades, trade record and dispute views, and market-space screens.
The existence of a route is not proof of complete backend wiring.
Development previews, demonstration data and unavailable capabilities
must remain explicit. Operator/arbiter and signing tools have their own
authority boundaries; reads must remain scoped to the authorized
participant/role, and a generic customer-facing administrative role
must not bypass those boundaries.

## Capabilities and Constraints

- Use the actual public SDK and backend contract for real actions.
  Demonstration and unavailable modes must be visible and incapable of
  silently representing success. Do not enable a path until its
  prerequisites and compatibility are established.
- Display the exact asset, network, currency, amount, fee and destination
  required for the selected action. Do not silently switch rails or
  convert a payment amount; a missing or uncertain state must not be
  shown as proof that an action is safe.
- Identify the current participant/role, relevant permissions, and the
  safe next action. Login, wallet connection, signing and settlement
  authority are separate; no server or AI gains a unilateral user
  signing key from a convenient UI.
- Recovery, resume, cancellation, failure, pending confirmations,
  unavailable services and disputes are part of a complete journey,
  not exceptional UI polish for later.
- Preserve open/public and private-market distinctions: a UI switch
  or invite screen is not proof of server-enforced access or isolation.
- The SDK's public contracts and maturity/disclosure rules prevail over
  the first-party product's convenience. Independent integrators must be
  able to test from a named, installed release, not only in this source
  tree.

## Brand Commitments

Use the shared [Sails design language](../../docs/SAILS_DESIGN_LANGUAGE.md)
and the [Market-specific direction](../../docs/SAILS_MARKET_DESIGN_DIRECTION.md).
The [reference UI design](DESIGN.md) documents the existing baseline.
A theme or white-label brand may alter presentation without changing
authority, state, risk, warnings, accessibility or economic meaning.
This document does not change typography, color tokens or navigation.

## Evidence on Hand

- [#1013](https://github.com/sails-protocol/Sails-Protocol/pull/1013):
  separate reference signer build/origin, Portuguese, scoped Chromium
  regtest setup, signing and recovery evidence across the PR revisions.
- [#1016](https://github.com/sails-protocol/Sails-Protocol/pull/1016):
  policy escrow screens integrated. Chromium journeys ran in an earlier
  rehearsal build with the policy escrow enabled. Operator and arbiter
  actions were scripted; this was not an all-role UI proof. The exact
  final head reports interface tests, not a fresh browser proof of every journey.
  The release build is not demonstrated as a complete Gen-2 journey.
- [#1024](https://github.com/sails-protocol/Sails-Protocol/pull/1024):
  per-trade dispute display in the React SDK, with scoped tests. This
  is not proof of the Market UI or an external SDK installation.

These records establish integrated source and scoped evidence, not mainnet,
real funds, a released external SDK integration, native apps, universal
wallet compatibility or complete production acceptance. See the
[Gen-2 integration guide](../../docs/SDK_GEN2_INTEGRATION.md) and
[product requirements registry](../../docs/product/PRODUCT_REQUIREMENTS_REGISTRY.md).
Do not invent user research, adoption, or audit results.

## Product Principles

- Real over mocked; distinguish planned, unavailable, integrated,
  demonstrated and production-authorized functionality.
- Protocol first; the reference application, UI kit and independent
  applications use the same public semantics.
- Self-custody and explicit, capability-bounded authority over convenience.
- A familiar, global financial experience with clear next actions, not a
  UI tied to a single country, currency or settlement implementation.
- Simple, lovable and complete means a complete safe journey, including
  failure and recovery, not a polished facade around unavailable behavior.

## Accessibility & Inclusion

Use WCAG 2.1 AA as a floor; support keyboard operation, visible focus,
semantic labels, screen readers, safe color contrast, responsive layouts,
localized amounts and clear warnings. Do not use color alone to signal
risk or completion. Verify browser, assistive technology, language,
device and actual build separately; scoped contrast and browser tests
are not full accessibility certification. Native clients must also
demonstrate their own platform accessibility.
