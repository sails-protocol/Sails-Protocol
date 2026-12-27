import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  getNodeConnectionStatus, recordNodeFailure, recordNodeResponse, resetNodeConnection, subscribeNodeConnection,
} from '../src/lib/nodeConnection'

// Same shape as the fetchImpl wrapper in src/lib/sailsClient.ts (which needs Vite's import.meta and the SDK).
async function tracked(fetchFn: () => Promise<{ status: number; contentType?: string }>) {
  let response
  try {
    response = await fetchFn()
  } catch (error) {
    recordNodeFailure(error)
    throw error
  }
  recordNodeResponse(response.status, response.contentType ?? null)
  return response
}

describe('nodeConnection', () => {
  beforeEach(() => resetNodeConnection())

  it('starts unknown', () => {
    expect(getNodeConnectionStatus()).toBe('unknown')
  })

  it('any HTTP response from the node is online, 4xx and 5xx included', async () => {
    for (const status of [200, 404, 401, 500, 501, 429]) {
      resetNodeConnection()
      await tracked(async () => ({ status }))
      expect(getNodeConnectionStatus()).toBe('online')
    }
  })

  it('502 and 504 are unreachable (the node never sends them), and a later 200 brings it back online', async () => {
    for (const status of [502, 504]) {
      resetNodeConnection()
      await tracked(async () => ({ status }))
      expect(getNodeConnectionStatus()).toBe('unreachable')
      await tracked(async () => ({ status: 200, contentType: 'application/json' }))
      expect(getNodeConnectionStatus()).toBe('online')
    }
  })

  it("a 503 is the node's own when it is JSON, and the gateway's when it is text, HTML or has no type", async () => {
    await tracked(async () => ({ status: 503, contentType: 'application/json; charset=utf-8' }))
    expect(getNodeConnectionStatus()).toBe('online')
    for (const contentType of ['text/plain', 'text/html; charset=utf-8', undefined]) {
      resetNodeConnection()
      await tracked(async () => ({ status: 503, contentType }))
      expect(getNodeConnectionStatus()).toBe('unreachable')
    }
    await tracked(async () => ({ status: 200, contentType: 'application/json' }))
    expect(getNodeConnectionStatus()).toBe('online')
  })

  it('a 500 or 404 after a gateway answer is the node answering: online', async () => {
    await tracked(async () => ({ status: 502 }))
    await tracked(async () => ({ status: 500, contentType: 'text/plain' }))
    expect(getNodeConnectionStatus()).toBe('online')
    await tracked(async () => ({ status: 502 }))
    await tracked(async () => ({ status: 404 }))
    expect(getNodeConnectionStatus()).toBe('online')
  })

  it('sailsClient passes the HTTP status to recordNodeResponse', () => {
    expect(readFileSync(join(__dirname, '../src/lib/sailsClient.ts'), 'utf8')).toContain("recordNodeResponse(response.status, response.headers.get('content-type'))")
  })

  it('a rejected fetch is unreachable', async () => {
    await expect(tracked(async () => { throw new TypeError('Failed to fetch') })).rejects.toThrow('Failed to fetch')
    expect(getNodeConnectionStatus()).toBe('unreachable')
  })

  it('a timeout is unreachable', () => {
    recordNodeFailure(Object.assign(new Error('signal timed out'), { name: 'TimeoutError' }))
    expect(getNodeConnectionStatus()).toBe('unreachable')
  })

  it('an abort by the app changes nothing', () => {
    recordNodeResponse()
    recordNodeFailure(Object.assign(new Error('aborted'), { name: 'AbortError' }))
    expect(getNodeConnectionStatus()).toBe('online')
  })

  it('recovers to online after a later response', async () => {
    await tracked(async () => { throw new TypeError('Failed to fetch') }).catch(() => undefined)
    expect(getNodeConnectionStatus()).toBe('unreachable')
    await tracked(async () => ({ status: 500 }))
    expect(getNodeConnectionStatus()).toBe('online')
  })

  it('notifies only on change, and stops after unsubscribe', () => {
    const listener = jest.fn()
    const unsubscribe = subscribeNodeConnection(listener)
    recordNodeResponse()
    recordNodeResponse()
    expect(listener).toHaveBeenCalledTimes(1)
    recordNodeFailure(new TypeError('Failed to fetch'))
    expect(listener).toHaveBeenCalledTimes(2)
    unsubscribe()
    recordNodeResponse()
    expect(listener).toHaveBeenCalledTimes(2)
  })
})
