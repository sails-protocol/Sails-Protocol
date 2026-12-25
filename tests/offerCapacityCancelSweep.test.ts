// Offer capacity L1/L5: the cancelled-trade safety net runs on its own timer, independent of the release reorg sweeper's flag.
// A temporary failure is retried on the next tick, a tick never overlaps the previous one, and clearInterval stops it.
import { readFileSync } from 'fs'
import { join } from 'path'
import * as ts from 'typescript'

jest.mock('../src/common/database', () => ({ prisma: {} }))

import { startCancelledCapacitySweep, type CancelledCapacitySweepResult } from '../src/modules/open-liquidity/offer-capacity-release'

const ok = (released: string[] = [], failed: string[] = []): CancelledCapacitySweepResult => ({ released, kept: [], failed })
const log = () => ({ info: jest.fn(), error: jest.fn() })
const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve() }

describe("startCancelledCapacitySweep", () => {
  beforeEach(() => jest.useFakeTimers())
  afterEach(() => jest.useRealTimers())

  it("a failing pass is logged and the next tick asks again (temporary failure, then recovery)", async () => {
    const l = log()
    const sweep = jest.fn().mockRejectedValueOnce(new Error('explorer down')).mockResolvedValueOnce(ok(['t1']))
    const timer = startCancelledCapacitySweep(l, 1000, sweep)
    jest.advanceTimersByTime(1000); await flush()
    expect(l.error).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Cancelled-trade capacity sweep failed', err: 'explorer down' }))
    jest.advanceTimersByTime(1000); await flush()
    expect(sweep).toHaveBeenCalledTimes(2)
    expect(l.info).toHaveBeenCalledWith(expect.objectContaining({ msg: 'Cancelled-trade capacity sweep completed', released: 1, failed: 0 }))
    clearInterval(timer)
  })

  it("a tick never overlaps a pass still running (no double execution in one process)", async () => {
    let finish!: (r: CancelledCapacitySweepResult) => void
    const sweep = jest.fn(() => new Promise<CancelledCapacitySweepResult>((r) => { finish = r }))
    const timer = startCancelledCapacitySweep(log(), 1000, sweep)
    jest.advanceTimersByTime(1000); jest.advanceTimersByTime(1000); jest.advanceTimersByTime(1000)
    expect(sweep).toHaveBeenCalledTimes(1)
    finish(ok()); await flush()
    jest.advanceTimersByTime(1000)
    expect(sweep).toHaveBeenCalledTimes(2)
    clearInterval(timer)
  })

  it("stops on clearInterval and never keeps the process alive (unref)", async () => {
    const sweep = jest.fn().mockResolvedValue(ok())
    const timer = startCancelledCapacitySweep(log(), 1000, sweep)
    expect(timer.hasRef()).toBe(false)
    clearInterval(timer)
    jest.advanceTimersByTime(5000); await flush()
    expect(sweep).not.toHaveBeenCalled()
  })

  it("the server starts it outside the release reorg sweeper's flag, once, and the reorg tick no longer runs it", () => {
    const app = readFileSync(join(__dirname, '../src/app.ts'), 'utf8')
    const code = app.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
    const starts = code.match(/startCancelledCapacitySweep\(/g) ?? []
    expect(starts).toHaveLength(1)
    expect(code).not.toMatch(/sweepCancelledTradeCapacity\(/)
    // The start is a statement of startServer's own body: no `if`, `&&`, ternary or nested block can make it depend on a flag.
    const file = ts.createSourceFile('app.ts', app, ts.ScriptTarget.Latest)
    const startServer = file.statements.find((n): n is ts.FunctionDeclaration => ts.isFunctionDeclaration(n) && n.name?.text === 'startServer')
    const direct = startServer!.body!.statements.filter((n) => ts.isExpressionStatement(n) && ts.isCallExpression(n.expression) && n.expression.expression.getText(file) === 'startCancelledCapacitySweep')
    expect(direct).toHaveLength(1)
  })
})
