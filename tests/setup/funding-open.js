// Jest setupFiles (jest.config.js): funding is closed by default (src/common/funding-gate.ts). The test lanes open it
// explicitly. A test of the closed default sets FUNDING_OPEN itself before it loads the config.
if (process.env.FUNDING_OPEN === undefined) {
  process.env.FUNDING_OPEN = 'true'
}
