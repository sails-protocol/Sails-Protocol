/** scripts/db/bootstrap-roles.js fixes its session before any other statement (pg is a stand-in: no database needed). */
const queries: string[] = []
jest.mock('pg', () => ({
  Client: class {
    connect = async () => undefined
    end = async () => undefined
    escapeIdentifier = (s: string) => `"${s}"`
    escapeLiteral = (s: string) => `'${s}'`
    query = async (sql: string) => { queries.push(sql); return { rowCount: 0, rows: sql.includes('current_database') ? [{ db: 'sails' }] : [] } }
  },
}))
const { bootstrap } = require('../scripts/db/bootstrap-roles.js')

describe('bootstrap-roles', () => {
  const before = { ...process.env }
  afterAll(() => { process.env = before })

  it("sets the search_path as its first statement, once", async () => {
    Object.assign(process.env, { ADMIN_DATABASE_URL: 'postgresql://admin@localhost/sails', SAILS_MIGRATOR_PASSWORD: 'm', SAILS_RUNTIME_PASSWORD: 'r' })
    await bootstrap()
    expect(queries[0]).toBe('SET search_path = pg_catalog, pg_temp')
    expect(queries.filter((q) => /search_path/i.test(q))).toHaveLength(1)
    expect(queries).toContain('COMMIT')
  })
})
