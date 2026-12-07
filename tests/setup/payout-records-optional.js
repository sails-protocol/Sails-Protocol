// Jest setupFiles (jest.config.js): existing suites exercise the legacy MULTISIG flow, so new escrows they create skip the
// party-signed payout destination records (payout-destination-records.ts, payoutRecordsOptional). Never honored in production.
// Suites that test the records set config.features.payoutRecordsOptional to false themselves.
if (process.env.PAYOUT_RECORDS_OPTIONAL === undefined) {
  process.env.PAYOUT_RECORDS_OPTIONAL = 'true'
}
