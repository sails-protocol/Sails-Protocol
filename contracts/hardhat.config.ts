import type { HardhatUserConfig } from 'hardhat/config'

// RFC-020 reference contracts only — compile-only verification (`npx
// hardhat compile`), no network/deploy config. Matches
// SailsEscrowSafe.sol's real pragma (`^0.8.28`, set by
// @account-abstraction/contracts) and enables the IR-based optimizer,
// which Safe's own contracts (`>=0.7.0 <0.9.0`, deeply nested library
// calls) need to compile within the EVM's contract-size limit.
const config: HardhatUserConfig = {
  solidity: {
    version: '0.8.28',
    settings: {
      optimizer: { enabled: true, runs: 200 },
      viaIR: true,
    },
  },
  // DEP-063: Solidity tests run only on the in-process EDR network. Fuzzing is made reproducible
  // with a fixed seed (Hardhat's own default, stated explicitly) and declared run counts. Test-only:
  // nothing here reaches the compiler settings above.
  test: {
    solidity: {
      fuzz: { runs: 256, seed: '0x7727ea51af0441c20da14dcd68a15dac8c9ebd589c5be8fa8c87c1d3720450bc' },
      invariant: { runs: 64, depth: 32 },
    },
  },
}

export default config
