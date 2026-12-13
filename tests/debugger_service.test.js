"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { DebuggerService } = require("../dist/simulator/DebuggerService");

function createProgram(qubits = 1) {
    return {
        qubits,
        operations: [
            { opcode: "x", targets: [0], controls: [], source: { start: 0, end: 4, line: 2, column: 1 } },
            { opcode: "h", targets: [0], controls: [], source: { start: 5, end: 9, line: 3, column: 1 } },
        ],
    };
}

test("DebuggerService creates renderer-owned sessions with source maps and real snapshots", async () => {
    const compileCalls = [];
    const service = new DebuggerService(async (source, languageId) => {
        compileCalls.push([source, languageId]);
        return createProgram();
    });
    const created = await service.create(17, "source", "qsharp");

    assert.deepEqual(compileCalls, [["source", "qsharp"]]);
    assert.equal(created.totalSteps, 2);
    assert.equal(created.qubits, 1);
    assert.deepEqual(created.sourceMappings, [
        { operationIndex: 0, line: 2, column: 1 },
        { operationIndex: 1, line: 3, column: 1 },
    ]);
    assert.equal(created.snapshot.status, "idle");
    assert.equal(created.snapshot.state.probabilities["0"], 1);
});

test("DebuggerService breakpoint toggle stops before its operation and can resume", async () => {
    const service = new DebuggerService(async () => createProgram());
    const created = await service.create(17, "source", "openqasm3");

    const toggled = await service.action(17, created.sessionId, "toggleBreakpoint", { operationIndex: 1 });
    assert.equal(toggled.breakpointAdded, true);
    assert.deepEqual(toggled.breakpoints, [1]);

    const stoppedAtBreakpoint = await service.action(17, created.sessionId, "run");
    assert.equal(stoppedAtBreakpoint.snapshot.programCounter, 1);
    assert.equal(stoppedAtBreakpoint.snapshot.status, "paused");
    assert.equal(stoppedAtBreakpoint.snapshot.state.probabilities["1"], 1);

    const resumed = await service.action(17, created.sessionId, "resume");
    assert.equal(resumed.snapshot.programCounter, 2);
    assert.equal(resumed.snapshot.status, "completed");
});

test("DebuggerService rejects invalid owners, stale sessions, actions, and timeline steps", async () => {
    const service = new DebuggerService(async () => createProgram());
    await assert.rejects(() => service.create("17", "source"), /Invalid debugger owner/);
    const created = await service.create(17, "source");
    await assert.rejects(() => service.action(18, created.sessionId, "snapshot"), /no longer available/);
    await assert.rejects(() => service.action(17, "stale", "snapshot"), /no longer available/);
    await assert.rejects(() => service.action(17, created.sessionId, "exec"), /Unsupported debugger action/);
    await assert.rejects(() => service.action(17, created.sessionId, "goToStep", { step: 4 }), /outside the compiled program/);
});

test("DebuggerService reload replaces old session state and checks simulator limits", async () => {
    let program = createProgram();
    const service = new DebuggerService(async () => program);
    const first = await service.create(17, "first");
    await service.action(17, first.sessionId, "stepForward");

    program = createProgram();
    const second = await service.create(17, "second");
    assert.notEqual(first.sessionId, second.sessionId);
    assert.equal(second.snapshot.programCounter, 0);
    await assert.rejects(() => service.action(17, first.sessionId, "snapshot"), /no longer available/);

    program = createProgram(13);
    await assert.rejects(() => service.create(17, "oversized"), /supports 1–12 qubits/);
});

test("DebuggerService supports dynamic-circuit trajectories with classical registers, conditional ops, stepBack, and replay", async () => {
    const service = new DebuggerService(async () => ({
        qubits: 2,
        classicalBits: 1,
        operations: [
            { opcode: "h", targets: [0], controls: [] },
            { opcode: "measure", targets: [0], controls: [], classicalTarget: 0 },
            { opcode: "x", targets: [1], controls: [], condition: { bits: [0], equals: "1" } },
            { opcode: "reset", targets: [0], controls: [] },
        ],
    }));
    const created = await service.create(17, "dynamic");
    assert.equal(created.totalSteps, 4);
    assert.deepEqual(created.snapshot.classicalBits, [null]);
    assert.equal(created.snapshot.state.executionMode, "dynamic");

    // Step 1: H q[0]
    const afterH = await service.action(17, created.sessionId, "stepForward");
    assert.ok(Math.abs(afterH.snapshot.state.probabilities["00"] - 0.5) < 1e-6);
    assert.ok(Math.abs(afterH.snapshot.state.probabilities["01"] - 0.5) < 1e-6);

    // Step 2: measure q[0] -> c[0]
    const afterMeasure = await service.action(17, created.sessionId, "stepForward");
    const outcome = afterMeasure.snapshot.lastMeasurement.value;
    assert.ok(outcome === 0 || outcome === 1);
    assert.equal(afterMeasure.snapshot.classicalBits[0], outcome);
    assert.equal(afterMeasure.snapshot.state.probabilities[outcome === 1 ? "01" : "00"], 1);

    // Step 3: conditional X q[1] if c[0] == 1
    const afterCond = await service.action(17, created.sessionId, "stepForward");
    const expectedBasisAfterCond = outcome === 1 ? "11" : "00";
    assert.equal(afterCond.snapshot.state.probabilities[expectedBasisAfterCond], 1);
    assert.equal(afterCond.snapshot.executionHistory.at(-1).skipped, outcome !== 1);

    // Step 4: reset q[0]
    const afterReset = await service.action(17, created.sessionId, "stepForward");
    assert.equal(afterReset.snapshot.status, "completed");
    assert.equal(afterReset.snapshot.state.probabilities[outcome === 1 ? "10" : "00"], 1);

    // Step Back to before conditional & measurement, then replay deterministically
    await service.action(17, created.sessionId, "stepBack");
    await service.action(17, created.sessionId, "stepBack");
    const backBeforeMeasure = await service.action(17, created.sessionId, "stepBack");
    assert.equal(backBeforeMeasure.snapshot.programCounter, 1);
    assert.deepEqual(backBeforeMeasure.snapshot.classicalBits, [null]);
    assert.equal(backBeforeMeasure.snapshot.lastMeasurement, null);

    const replayedMeasure = await service.action(17, created.sessionId, "stepForward");
    assert.equal(replayedMeasure.snapshot.lastMeasurement.value, outcome);
    assert.equal(replayedMeasure.snapshot.classicalBits[0], outcome);
});

test("DebuggerService supports breakpoints around measurement and rejects unsupported dynamic constructs", async () => {
    const service = new DebuggerService(async () => ({
        qubits: 1,
        classicalBits: 1,
        operations: [
            { opcode: "h", targets: [0], controls: [] },
            { opcode: "measure", targets: [0], controls: [], classicalTarget: 0 },
            { opcode: "x", targets: [0], controls: [], condition: { bits: [0], equals: "1" } },
        ],
    }));
    const created = await service.create(17, "dynamic-bp");
    await service.action(17, created.sessionId, "toggleBreakpoint", { operationIndex: 1 });
    const pausedBeforeMeasure = await service.action(17, created.sessionId, "run");
    assert.equal(pausedBeforeMeasure.snapshot.status, "paused");
    assert.equal(pausedBeforeMeasure.snapshot.programCounter, 1);
    assert.equal(pausedBeforeMeasure.snapshot.lastMeasurement, null);

    const completed = await service.action(17, created.sessionId, "resume");
    assert.equal(completed.snapshot.status, "completed");
    assert.equal(completed.snapshot.state.probabilities["0"], 1);

    const unsupportedConditional = new DebuggerService(async () => ({
        qubits: 2,
        classicalBits: 1,
        operations: [
            { opcode: "measure", targets: [0], controls: [], classicalTarget: 0 },
            { opcode: "cx", targets: [0, 1], controls: [], condition: { bits: [0], equals: "1" } },
        ],
    }));
    await assert.rejects(() => unsupportedConditional.create(17, "bad-cond"), /Conditional 'cx' is unsupported in the step debugger/);

    const unwrittenBit = new DebuggerService(async () => ({
        qubits: 1,
        classicalBits: 1,
        operations: [
            { opcode: "x", targets: [0], controls: [], condition: { bits: [0], equals: "1" } },
        ],
    }));
    await assert.rejects(() => unwrittenBit.create(17, "unwritten"), /reads classical bit 0 before it is measured/);
});

test("DebuggerService recompiles OpenQASM and Q# with real source mappings", async () => {
    const service = new DebuggerService();
    const qasmSource = `OPENQASM 3.0;
include "stdgates.inc";
qubit[1] q;
x q[0];`;
    const qasm = await service.create(17, qasmSource, "openqasm3");
    assert.equal(qasm.totalSteps, 1);
    assert.ok(qasm.sourceMappings.some((mapping) => mapping.line === 4));
    const qasmStep = await service.action(17, qasm.sessionId, "stepForward");
    assert.equal(qasmStep.snapshot.state.probabilities["1"], 1);

    const qsharpSource = `namespace Test {
    operation Bell() : Unit {
        use q = Qubit[1];
        H(q[0]);
        X(q[0]);
    }
}`;
    const qsharp = await service.create(17, qsharpSource, "qsharp");
    assert.equal(qsharp.totalSteps, 2);
    assert.ok(qsharp.sourceMappings.some((mapping) => mapping.line === 4));
    assert.equal(qsharp.snapshot.programCounter, 0);
    assert.equal(qsharp.snapshot.state.probabilities["0"], 1);
});

test("DebuggerService rejects compiler diagnostics instead of creating an empty successful session", async () => {
    const service = new DebuggerService();
    await assert.rejects(() => service.create(17, `OPENQASM 3.0;
include "stdgates.inc";
qubit[1] q;
x q[4];`, "openqasm3"), /Cannot start debugger: line 4: Invalid qubit index 4/);
    await assert.rejects(() => service.create(17, `OPENQASM 3.0;
qubit[1] q;
unknown q[0];`, "openqasm3"), /Cannot start debugger: line 3: Unexpected token or statement/);
});
