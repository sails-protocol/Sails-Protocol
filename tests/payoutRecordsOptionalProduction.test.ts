// The test-only opt-out of party-signed payout destination records (PAYOUT_RECORDS_OPTIONAL, set by the Jest setup file)
// is never honored with NODE_ENV=production: payoutRecordsOptional() is the only place createEscrow() reads it.
// Real config module, loaded fresh per case; dotenv mocked so a local .env cannot mask the result.
jest.mock('dotenv/config', () => ({}))
export {} // module scope: without an import/export, ts-jest shares top-level names with other script-style test files

const PRODUCTION_ENV = {
  NODE_ENV: 'production', MOCK_ESCROW: 'false', MOCK_SETTLEMENT: 'false', ENFORCE_CAPABILITIES: 'true',
  DATABASE_URL: 'postgresql://real-host/sails_protocol', REDIS_URL: 'redis://real-host:6379', MULTISIG_NETWORK: 'testnet',
  EVIDENCE_PROVIDER: 's3', EVIDENCE_S3_BUCKET: 'real-evidence-bucket', EVIDENCE_S3_ACCESS_KEY_ID: 'real-access-key', EVIDENCE_S3_SECRET_ACCESS_KEY: 'real-secret-key',
}
const ORIGINAL_ENV = process.env
afterAll(() => { process.env = ORIGINAL_ENV })

function optOutWith(env: Record<string, string>): { optional: boolean; isProduction: boolean } {
  jest.resetModules()
  process.env = { ...env }
  const { config } = require('../src/config')
  const { payoutRecordsOptional } = require('../src/modules/open-settlement/payout-destination-records')
  return { optional: payoutRecordsOptional(), isProduction: config.isProduction }
}

describe("payout destination records: the test opt-out never applies in production", () => {
  it("NODE_ENV=production with PAYOUT_RECORDS_OPTIONAL=true: records stay required", () => {
    expect(optOutWith({ ...PRODUCTION_ENV, PAYOUT_RECORDS_OPTIONAL: 'true' })).toEqual({ optional: false, isProduction: true })
  })

  it("control: outside production the same flag opts out (what the Jest setup file relies on)", () => {
    expect(optOutWith({ NODE_ENV: 'test', PAYOUT_RECORDS_OPTIONAL: 'true' })).toEqual({ optional: true, isProduction: false })
  })

  it("control: without the flag, records are required everywhere", () => {
    expect(optOutWith({ NODE_ENV: 'test' }).optional).toBe(false)
    expect(optOutWith({ ...PRODUCTION_ENV }).optional).toBe(false)
  })
})
