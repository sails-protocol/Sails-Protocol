/**
 * The self-hosting kit's behaviour tests that need no Docker: the shim scripts (a recording `docker` stands in) and the
 * readiness probe of deploy/self-host/sails-node run against a server that accepts and never answers.
 */
import { spawn, spawnSync } from 'child_process'
import { readFileSync } from 'fs'
import { createServer, Socket } from 'net'
import { join } from 'path'

const root = join(__dirname, '..')

describe("self-hosting kit", () => {
  jest.setTimeout(600_000)

  it.each(['self-host-update-order-test.sh', 'self-host-rollback-test.sh'])("scripts/%s passes", (script) => {
    const r = spawnSync('bash', [`scripts/${script}`], { cwd: root, encoding: 'utf8' })
    expect({ status: r.status, tail: `${r.stdout}${r.stderr}`.slice(-600) }).toMatchObject({ status: 0 })
  })

  it("the readiness probe gives up on a server that never answers", async () => {
    const line = readFileSync(join(root, 'deploy/self-host/sails-node'), 'utf8').split('\n').find((l) => l.includes('/health/ready') && l.includes(' -e "'))!
    const code = line.slice(line.indexOf(' -e "') + 5, line.lastIndexOf('"'))
    const held: Socket[] = []
    const server = createServer((s) => { s.on("error", () => undefined); held.push(s) })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
    const child = spawn(process.execPath, ['-e', code.replace(':3000/', `:${(server.address() as { port: number }).port}/`)])
    const giveUp = setTimeout(() => child.kill('SIGKILL'), 20_000)
    const status = await new Promise<number | null>((r) => child.on('exit', r))
    clearTimeout(giveUp)
    held.forEach((s) => s.destroy())
    server.close()
    expect(status).toBe(1)
  })
})
