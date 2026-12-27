import { addPending, canResend, mineIds, onConnection, onEchoTimeout, onMine, ECHO_WAIT_MS, type Pending } from "../src/lib/chatPending"

const msg = (id: string, senderId: string | null, content: string) => ({ id, senderId, content })
const texts = (list: Pending[]) => list.map((x) => `${x.content}:${x.state}`)

describe("chat pending message (echo matched by its own text among MY messages)", () => {
  it("A fails and B arrives: A stays unconfirmed, B is confirmed", () => {
    const warn = "do not pay, the key is wrong"
    let list = onConnection(addPending([], warn, 1), "failed")
    list = addPending(list, "hello?", 2)
    list = onMine(list, new Set(), [msg("m1", "me", "hello?")], "me")
    expect(texts(list)).toEqual([`${warn}:unconfirmed`])
  })
  it("the other party's message never delivers mine, not even with the same text", () => {
    const list = addPending([], "ok", 1)
    expect(onMine(list, new Set(), [msg("m1", "them", "ok"), msg("m2", null, "ok")], "me")).toEqual(list)
  })
  it("a message already on screen is not an echo; the first read only records what is there", () => {
    const old = [msg("m1", "me", "ok")]
    const list = addPending([], "ok", 1)
    expect(mineIds([...old, msg("m2", "them", "x")], "me")).toEqual(new Set(["m1"]))
    expect(onMine(list, mineIds(old, "me"), old, "me")).toEqual(list)
    expect(onMine(list, null, old, "me")).toBe(list)
    expect(onMine(list, mineIds(old, "me"), [...old, msg("m3", "me", "ok")], "me")).toEqual([])
  })
  it("out of order, each echo clears its own; the same text sent twice needs two echoes", () => {
    const list = addPending(addPending(addPending([], "a", 1), "b", 2), "a", 3)
    const first = [msg("m1", "me", "b")]
    expect(onMine(list, new Set(), first, "me").map((x) => x.key)).toEqual([1, 3])
    expect(onMine(list, new Set(), [msg("m2", "me", "a")], "me").map((x) => x.key)).toEqual([2, 3])
    expect(onMine(list, new Set(), [...first, msg("m2", "me", "a"), msg("m3", "me", "a")], "me")).toEqual([])
  })
  it("a message of mine from another tab confirms nothing here", () => {
    const list = addPending([], "a", 1)
    expect(onMine(list, new Set(), [msg("m1", "me", "from another tab")], "me")).toEqual(list)
  })
  it("8 s without an echo makes it unconfirmed; a later echo still clears it", () => {
    expect(ECHO_WAIT_MS).toBe(8000)
    let list: Pending[] = onEchoTimeout(addPending([], "a", 1), 1)
    expect(list[0].state).toBe("unconfirmed")
    expect(onEchoTimeout(list, 1)).toEqual(list)
    list = onMine(list, new Set(), [msg("m1", "me", "a")], "me")
    expect(list).toEqual([])
  })
  it("a timeout for another key changes nothing", () => {
    const list = addPending([], "a", 1)
    expect(onEchoTimeout(list, 9)).toEqual(list)
  })
  it("a dropped connection marks everything waiting as unconfirmed; other states change nothing", () => {
    const list = addPending(addPending([], "a", 1), "b", 2)
    expect(onConnection(list, "failed").every((x) => x.state === "unconfirmed")).toBe(true)
    expect(onConnection(list, "open")).toBe(list)
    expect(onConnection(list, "connecting")).toBe(list)
  })
  it("re-sending the same key replaces it, never duplicates the pending line", () => {
    const list = addPending(onEchoTimeout(addPending([], "a", 1), 1), "a", 1)
    expect(list).toHaveLength(1)
    expect(list[0].state).toBe("sending")
  })
  it("resend is enabled only with an open connection", () => {
    expect(canResend("open")).toBe(true)
    expect(canResend("connecting")).toBe(false)
    expect(canResend("failed")).toBe(false)
  })
})
