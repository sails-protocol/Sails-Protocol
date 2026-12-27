import { unlockAction } from '../src/lib/unlockRequest'

describe('unlock request', () => {
  it('a locked key with a stored identity unlocks in place', () => {
    expect(unlockAction({ hasKey: false, hasStoredKey: true })).toBe('open')
  })
  it('an already unlocked key needs nothing', () => {
    expect(unlockAction({ hasKey: true, hasStoredKey: true })).toBe('ignore')
  })
  it('no stored identity on this device goes to the full login, never a dead dialog', () => {
    expect(unlockAction({ hasKey: false, hasStoredKey: false })).toBe('login')
  })
})

import { unlockIdentity } from "../src/lib/unlockRequest"
describe("unlockIdentity (the key on this device may belong to someone else)", () => {
  it("same key keeps the screen", () => expect(unlockIdentity("aa", "aa")).toBe("same"))
  it("another participant leaves the screen", () => expect(unlockIdentity("aa", "bb")).toBe("different"))
  it("unknown on either side never blocks", () => {
    expect(unlockIdentity(null, "bb")).toBe("unknown")
    expect(unlockIdentity("aa", undefined)).toBe("unknown")
    expect(unlockIdentity("", "")).toBe("unknown")
  })
})

import { resumeAfterUnlock } from "../src/lib/unlockRequest"

describe("resuming a pending action after the unlock", () => {
  const ready = { asked: true, hasKey: true, busy: false, actionPending: true }
  it("runs the asked action once the key is there", () => {
    expect(resumeAfterUnlock(ready)).toBe(true)
  })
  it("never runs without the ask, without the key, while already running, or with nothing pending", () => {
    expect(resumeAfterUnlock({ ...ready, asked: false })).toBe(false)
    expect(resumeAfterUnlock({ ...ready, hasKey: false })).toBe(false)
    expect(resumeAfterUnlock({ ...ready, busy: true })).toBe(false)
    expect(resumeAfterUnlock({ ...ready, actionPending: false })).toBe(false)
  })
})
