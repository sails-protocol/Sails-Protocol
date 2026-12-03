// SPDX-License-Identifier: Apache-2.0
pragma solidity ^0.8.28;

// DEP-063 — engineering baseline for the RFC-020 reference guard (SailsEscrowSafe).
// Not an audit. Runs only on the in-process EDR network of `hardhat test solidity`:
// no RPC, no fork, no deployment anywhere else.
// Scope: execTransaction path; module path is outside this baseline.
// The Safe is a stub (prank as the Safe); integration with the real Safe is a follow-up.

import "../contracts/SailsEscrowSafe.sol";

/// Minimal cheatcode interface served by EDR at the standard address (no forge-std dependency).
interface Vm {
    function prank(address msgSender) external;
    function expectRevert(bytes4 revertData) external;
    function assume(bool condition) external pure;
}

abstract contract TestBase {
    Vm internal constant vm = Vm(0x7109709ECfa91a80626fF3989D68f67F5b1DD12D);

    address internal constant RELEASE_TO = address(uint160(uint256(keccak256("sails.dep063.releaseTo"))));
    address internal constant REFUND_TO = address(uint160(uint256(keccak256("sails.dep063.refundTo"))));
    address internal constant OUTSIDER = address(uint160(uint256(keccak256("sails.dep063.outsider"))));
    uint256 internal constant LOCKED = 1 ether;
}

/// Stands in for the Safe in the unit tests: only what the guard's constructor reads.
contract ThresholdSafeStub {
    uint256 internal immutable threshold;

    constructor(uint256 threshold_) {
        threshold = threshold_;
    }

    function getThreshold() external view returns (uint256) {
        return threshold;
    }
}

// ─── A: unit tests of the guard (Safe = stub, caller set with prank) ───────────────────────────────
contract SailsEscrowSafeGuardTest is TestBase {
    ThresholdSafeStub internal safe;
    SailsEscrowSafe internal guard;

    function setUp() public {
        safe = new ThresholdSafeStub(2);
        guard = new SailsEscrowSafe(address(safe), RELEASE_TO, REFUND_TO, LOCKED);
    }

    function _check(address to, uint256 value, bytes memory data, Enum.Operation op) internal view {
        guard.checkTransaction(to, value, data, op, 0, 0, 0, address(0), payable(address(0)), "", address(0));
    }

    /// The real SailsEscrowSafe constructor ran on the EDR network and left runtime code at the guard's address.
    function test_A0_guardIsDeployedOnEdrWithRuntimeCode() public view {
        require(address(guard).code.length > 0, "guard has no runtime code");
        require(address(guard).codehash != bytes32(0) && address(guard).codehash != keccak256(""), "guard codehash");
    }

    function test_A1_initialStateMatchesConstructorArguments() public view {
        require(guard.safe() == address(safe), "safe");
        require(guard.releaseTo() == RELEASE_TO, "releaseTo");
        require(guard.refundTo() == REFUND_TO, "refundTo");
        require(guard.lockedAmount() == LOCKED, "lockedAmount");
        require(!guard.settled(), "settled must start false");
    }

    function test_A2_constructorRejectsThresholdBelowTwo() public {
        for (uint256 t = 0; t < 2; t++) {
            ThresholdSafeStub weak = new ThresholdSafeStub(t);
            vm.expectRevert(SailsEscrowSafe.InsufficientThreshold.selector);
            new SailsEscrowSafe(address(weak), RELEASE_TO, REFUND_TO, LOCKED);
        }
    }

    function test_A3_constructorAcceptsThresholdTwoAndThree() public {
        for (uint256 t = 2; t < 4; t++) {
            SailsEscrowSafe g = new SailsEscrowSafe(address(new ThresholdSafeStub(t)), RELEASE_TO, REFUND_TO, LOCKED);
            require(g.lockedAmount() == LOCKED, "deployed");
        }
    }

    function test_A4_checkTransactionRejectsCallerOtherThanSafe() public {
        vm.prank(OUTSIDER);
        vm.expectRevert(SailsEscrowSafe.NotTheSafe.selector);
        _check(RELEASE_TO, LOCKED, "", Enum.Operation.Call);
    }

    function test_A5_checkAfterExecutionRejectsCallerOtherThanSafe() public {
        vm.prank(OUTSIDER);
        vm.expectRevert(SailsEscrowSafe.NotTheSafe.selector);
        guard.checkAfterExecution(bytes32(0), true);
        require(!guard.settled(), "an outsider must not settle");
    }

    function test_A6_rejectsDelegateCall() public {
        vm.prank(address(safe));
        vm.expectRevert(SailsEscrowSafe.UnauthorizedOperation.selector);
        _check(RELEASE_TO, LOCKED, "", Enum.Operation.DelegateCall);
    }

    function test_A7_rejectsNonEmptyCallData() public {
        bytes[] memory payloads = new bytes[](3);
        payloads[0] = hex"00";
        payloads[1] = abi.encodeCall(GuardManager.setGuard, (address(0)));
        payloads[2] = abi.encodeWithSignature("addOwnerWithThreshold(address,uint256)", OUTSIDER, 1);
        for (uint256 i = 0; i < payloads.length; i++) {
            vm.prank(address(safe));
            vm.expectRevert(SailsEscrowSafe.UnauthorizedOperation.selector);
            _check(RELEASE_TO, LOCKED, payloads[i], Enum.Operation.Call);
        }
    }

    function test_A8_rejectsDestinationOutsideTheTwoPayouts() public {
        address[4] memory targets = [OUTSIDER, address(0), address(guard), address(safe)];
        for (uint256 i = 0; i < targets.length; i++) {
            vm.prank(address(safe));
            vm.expectRevert(SailsEscrowSafe.UnauthorizedDestination.selector);
            _check(targets[i], LOCKED, "", Enum.Operation.Call);
        }
    }

    function test_A9_rejectsAnyAmountOtherThanLocked() public {
        uint256[4] memory amounts = [LOCKED - 1, LOCKED + 1, 0, type(uint256).max];
        for (uint256 i = 0; i < amounts.length; i++) {
            vm.prank(address(safe));
            vm.expectRevert(SailsEscrowSafe.WrongAmount.selector);
            _check(RELEASE_TO, amounts[i], "", Enum.Operation.Call);
        }
    }

    function test_A10_acceptsExactPayoutToEitherParty() public {
        vm.prank(address(safe));
        _check(RELEASE_TO, LOCKED, "", Enum.Operation.Call);
        vm.prank(address(safe));
        _check(REFUND_TO, LOCKED, "", Enum.Operation.Call);
    }

    function test_A11_failedExecutionDoesNotSettle() public {
        vm.prank(address(safe));
        guard.checkAfterExecution(bytes32(0), false);
        require(!guard.settled(), "a failed execution must not settle");
        vm.prank(address(safe));
        _check(RELEASE_TO, LOCKED, "", Enum.Operation.Call);
    }

    function test_A12_successfulExecutionSettlesAndBlocksEveryLaterPayout() public {
        vm.prank(address(safe));
        guard.checkAfterExecution(bytes32(0), true);
        require(guard.settled(), "settled after success");
        address[2] memory parties = [RELEASE_TO, REFUND_TO];
        for (uint256 i = 0; i < parties.length; i++) {
            vm.prank(address(safe));
            vm.expectRevert(SailsEscrowSafe.AlreadySettled.selector);
            _check(parties[i], LOCKED, "", Enum.Operation.Call);
        }
    }

    // ─── F: fuzz (seed and runs fixed in hardhat.config.ts) ──────────────────────────────────────

    /// Reference model: a payout passes iff Call + empty data + one of the two payouts + exact amount,
    /// and a rejection carries the error of the first failing rule.
    function testFuzz_F1_passesIffReferenceModelAllows(
        address toRaw,
        uint256 valueRaw,
        bytes calldata dataRaw,
        uint8 toSel,
        uint8 valueSel,
        bool emptyData,
        bool isCall
    ) public {
        address to = toSel % 3 == 0 ? RELEASE_TO : toSel % 3 == 1 ? REFUND_TO : toRaw;
        uint256 value = valueSel % 3 == 0 ? LOCKED : valueSel % 3 == 1 ? valueRaw % LOCKED : valueRaw;
        bytes memory data = emptyData ? bytes("") : dataRaw;
        Enum.Operation op = isCall ? Enum.Operation.Call : Enum.Operation.DelegateCall;

        bytes4 expected;
        if (op != Enum.Operation.Call || data.length != 0) expected = SailsEscrowSafe.UnauthorizedOperation.selector;
        else if (to != RELEASE_TO && to != REFUND_TO) expected = SailsEscrowSafe.UnauthorizedDestination.selector;
        else if (value != LOCKED) expected = SailsEscrowSafe.WrongAmount.selector;

        vm.prank(address(safe));
        try guard.checkTransaction(to, value, data, op, 0, 0, 0, address(0), payable(address(0)), "", address(0)) {
            require(expected == bytes4(0), "guard passed a payout the model rejects");
        } catch (bytes memory reason) {
            require(expected != bytes4(0), "guard rejected a payout the model allows");
            require(bytes4(reason) == expected, "guard rejected with the wrong error");
        }
    }

    function testFuzz_F2_bothHooksRejectEveryCallerOtherThanSafe(address caller, bool success) public {
        vm.assume(caller != address(safe));
        vm.prank(caller);
        vm.expectRevert(SailsEscrowSafe.NotTheSafe.selector);
        _check(RELEASE_TO, LOCKED, "", Enum.Operation.Call);
        vm.prank(caller);
        vm.expectRevert(SailsEscrowSafe.NotTheSafe.selector);
        guard.checkAfterExecution(bytes32(0), success);
    }
}

// ─── F3: invariant — a single settlement ─────────────────────────────────────────────────────────

/// The handler is the guard's Safe, so it calls both hooks directly; the fuzzer drives the sequence.
contract SettlementHandler is TestBase {
    SailsEscrowSafe public guard;
    bool public reportedSuccess;
    bool public passedAfterSettlement;

    function init() external {
        require(address(guard) == address(0), "already initialised");
        guard = new SailsEscrowSafe(address(this), RELEASE_TO, REFUND_TO, LOCKED);
    }

    function getThreshold() external pure returns (uint256) {
        return 2;
    }

    function checkValid(bool toRelease) external {
        _try(toRelease ? RELEASE_TO : REFUND_TO, LOCKED, "", Enum.Operation.Call);
    }

    function checkAny(address to, uint256 value, bytes calldata data, bool isCall) external {
        _try(to, value, data, isCall ? Enum.Operation.Call : Enum.Operation.DelegateCall);
    }

    function afterExecution(bool success) external {
        guard.checkAfterExecution(bytes32(0), success);
        if (success) reportedSuccess = true;
    }

    function _try(address to, uint256 value, bytes memory data, Enum.Operation op) internal {
        try guard.checkTransaction(to, value, data, op, 0, 0, 0, address(0), payable(address(0)), "", address(0)) {
            if (reportedSuccess) passedAfterSettlement = true;
        } catch {}
    }
}

contract SailsEscrowSafeSettlementInvariantTest is TestBase {
    SettlementHandler internal handler;

    function setUp() public {
        handler = new SettlementHandler();
        handler.init();
    }

    function targetContracts() public view returns (address[] memory targets) {
        targets = new address[](1);
        targets[0] = address(handler);
    }

    function invariant_F3_noPayoutPassesAfterSettlement() public view {
        require(!handler.passedAfterSettlement(), "a payout passed after settlement");
        require(handler.guard().settled() == handler.reportedSuccess(), "settled must equal a reported success");
    }
}
