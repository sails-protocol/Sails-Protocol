/**
 * The demo chat channel must answer every call the trade page makes on the real one. A missing method throws while the
 * page loads, and the demo shows "Não foi possível carregar este trade" (seen on 2026-12-27). Source check, like the other
 * screen tests here: the Jest setup of the repository does not compile .tsx.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const read = (p: string) => readFileSync(join(__dirname, '../src', p), 'utf8')

it('the demo channel has every method the trade page calls', () => {
  const calls = [...read('pages/Trade.tsx').matchAll(/\bchannel(?:Ref\.current)?\??\.(\w+)\(/g)].map((m) => m[1])
  expect(calls).toEqual(expect.arrayContaining(['onMessage', 'onEvent', 'onConnectionStateChange']))
  const demo = read('demo/demoBackend.ts')
  const start = demo.indexOf('    chat(tradeId) {')
  const channel = demo.slice(start, demo.indexOf('return channel', start))
  expect([...new Set(calls)].filter((name) => !new RegExp(`^ {8}${name}: `, 'm').test(channel))).toEqual([])
})
