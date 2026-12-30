# End-to-end tests (Playwright)

Browser tests against the local Node server and Postgres/Redis. The settlement scenarios may use a simulated provider; a green browser run is not proof of on-chain settlement. Run explicitly against a disposable test stack.

## Run it

```bash
npm run db:local:start && npm run redis:local:start   # once, if not already running
npm run test:e2e
```

Playwright waits for `/health` and global setup checks database connectivity; those checks alone do not attest a particular build or confirm a full user journey. Use only an explicitly isolated, disposable test stack and synthetic identities. The current local configuration can reuse existing servers; verify the candidate, test mode and settlement provider on ports 3000 and 5173 before running.

## What's covered

| Folder | What |
|---|---|
| `flows/` | P2P trade happy path, dispute opening, concurrency, network reconnection, timeout handling |
| `pages/` | Page Object Model — one file per screen (`home`, `create-trade`, `trade`, `wallet`) |
| `fixtures/` | Shared Playwright fixtures (Sails client, settlement, wallet) |
| `accessibility/` | `@axe-core/playwright` WCAG checks |
| `visual/` | Visual regression |

The Chromium flows project selects the complete flows directory. The Firefox, WebKit and mobile-configured projects select only `p2p-trade-happy-path.spec.ts`. Selection is not a recorded test result or proof of physical-device support. Record the candidate, scenario and settlement provider used; on-chain and recovery claims require separate evidence for the exact scenario.

For the SDK's own (non-browser) integration testing —
`examples/simple-wallet/` is the equivalent dogfooding test at the
SDK level, no UI involved.
