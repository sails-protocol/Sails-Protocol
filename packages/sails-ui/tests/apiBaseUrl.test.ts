import { apiBaseUrl } from '../src/lib/apiBaseUrl'

describe("node address", () => {
  it("uses the page's own origin when the setting is empty, and keeps the other cases", () => {
    expect(apiBaseUrl('', 'https://app.example.org')).toBe('https://app.example.org')
    // The SDK derives the WebSocket address by swapping http for ws, so an absolute origin covers it too.
    expect(apiBaseUrl('', 'https://app.example.org').replace(/^http/, 'ws')).toBe('wss://app.example.org')
    expect(apiBaseUrl(undefined, 'https://app.example.org')).toBe('http://localhost:3000')
    expect(apiBaseUrl('https://node.example.org', 'https://app.example.org')).toBe('https://node.example.org')
  })
})
