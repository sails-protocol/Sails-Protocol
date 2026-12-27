/**
 * The single real @satsails/p2p-trading-sdk client this UI talks to — first real
 * backend wiring for this reference UI (previously 100% mock, see every
 * `TODO: replace with @satsails/p2p-trading-sdk` comment this file replaces the reason
 * for). Points at the real Fastify server (src/app.ts) running locally
 * against real Postgres + Redis (scripts/local-postgres.js,
 * scripts/local-redis.js — no Docker needed, see docs/TODO.md §18).
 *
 * baseUrl is a Vite env var so a deployed build can point elsewhere
 * without code changes — falls back to the dev server's own default
 * port (src/config/index.ts's PORT default, 3000).
 */
import { SailsClient } from '@satsails/p2p-trading-sdk'
import { recordServerDate } from './serverClock'
import { requestedRail } from './gen2Create'
import { recordNodeFailure, recordNodeResponse } from './nodeConnection'

// 'cookie': the session lives in an HttpOnly cookie the page's scripts cannot read (same-origin through the dev proxy);
// the page keeps no session token anywhere. Default stays the in-memory token for nodes without cookie sessions.
export const SESSION_COOKIE = import.meta.env.VITE_SESSION_MODE === 'cookie'
// The rail this build asks for: Gen-2 only when VITE_GEN2_CREATE=1 (default off, every existing call unchanged).
export const GEN2_RAIL = requestedRail(import.meta.env.VITE_GEN2_CREATE === '1', 'MULTISIG_TAPROOT')
export const BASE_URL = import.meta.env.VITE_API_BASE_URL ?? (SESSION_COOKIE ? '' : 'http://localhost:3000')

// Records each response's Date header for deadline displays (lib/serverClock.ts) and the node's reachability
// (lib/nodeConnection.ts: a response = online except the gateway's own 502/504 and non-JSON 503, a rejected fetch = unreachable); the response is untouched.
const fetchWithServerDate: typeof fetch = async (input, init) => {
  let response: Response
  try {
    response = await fetch(input, init)
  } catch (error) {
    recordNodeFailure(error)
    throw error
  }
  recordNodeResponse(response.status, response.headers.get('content-type'))
  recordServerDate(response.headers.get('date'))
  return response
}

export const sailsClient = new SailsClient({ baseUrl: BASE_URL, fetchImpl: fetchWithServerDate, ...(SESSION_COOKIE ? { session: 'cookie' as const } : {}) })
