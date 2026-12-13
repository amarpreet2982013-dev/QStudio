"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");

const {
    defaultFrameworkBridge,
    jaxAdapter,
    tfqAdapter,
    cirqAdapter,
    qsimAdapter,
} = require("../dist/backend/src/frameworks");
const { StateVectorSimulator } = require("../dist/simulator/StateVectorSimulator");
const { QuantumDebugger } = require("../dist/simulator/QuantumDebugger");
const { SilqCompiler } = require("../dist/backend/src/compiler/SilqCompiler");
const { circuitModelToIR } = require("../dist/backend/src/compiler/CircuitGenerator");
const { OpenQasm2Parser } = require("../dist/backend/src/languages/openqasm2/OpenQasm2Parser");
const { OpenQasm3Parser } = require("../dist/backend/src/languages/openqasm3/OpenQasm3Parser");
const { QSharpParser } = require("../dist/backend/src/languages/qsharp/QSharpParser");
const { OpenAICompatibleProvider } = require("../dist/ai/OpenAICompatibleProvider");

test.after(() => {
    defaultFrameworkBridge.shutdownWorker();
});

test("QuantumFrameworkBridge.probe detects JAX Quantum and Python runtime", async () => {
    const probe = await defaultFrameworkBridge.probe();
    assert.equal(probe.python.available, true);
    assert.equal(probe.frameworks.jax_quantum.available, true);
    assert.ok(probe.frameworks.jax_quantum.version);
    assert.ok(Array.isArray(probe.frameworks.jax_quantum.devices));
    assert.ok(probe.frameworks.jax_quantum.devices.length >= 1);
    assert.equal(probe.frameworks.tensorflow_quantum.available, false);
});

test("JaxQuantumAdapter.simulate matches native StateVectorSimulator on Bell state", async () => {
    const bellCircuit = {
        name: "Bell State",
        qubits: 2,
        operations: [
            { gate: "H", targets: [0] },
            { gate: "CX", targets: [0, 1] },
        ],
    };

    const nativeSim = new StateVectorSimulator();
    const nativeRes = await nativeSim.runIR(circuitModelToIR(bellCircuit), 1024);
    const jaxRes = await jaxAdapter.simulate(bellCircuit, 1024, 42);

    assert.equal(jaxRes.backend, "jax_quantum");
    assert.equal(jaxRes.executionMode, "unitary");
    assert.equal(jaxRes.probabilities.length, 4);
    for (let i = 0; i < 4; i++) {
        const bitstr = i.toString(2).padStart(2, "0");
        const nativeProb = nativeRes.probabilities[bitstr] ?? 0;
        assert.ok(
            Math.abs(nativeProb - jaxRes.probabilities[i]) < 1e-9,
            `Probability mismatch at ${bitstr}: ${nativeProb} vs ${jaxRes.probabilities[i]}`
        );
    }
});

test("native simulator returns analytically correct normalized Bell amplitudes", async () => {
    const bellCircuit = {
        name: "Bell State",
        qubits: 2,
        operations: [
            { gate: "H", targets: [0] },
            { gate: "CX", targets: [0, 1] },
        ],
    };
    const result = await new StateVectorSimulator().runIR(circuitModelToIR(bellCircuit), 1);
    const expectedAmplitude = 1 / Math.sqrt(2);
    const amplitudes = Object.fromEntries(
        result.amplitudes.map(({ basis, real, imag }) => [basis, { real, imag }])
    );

    assert.ok(Math.abs(amplitudes["00"].real - expectedAmplitude) < 1e-12);
    assert.ok(Math.abs(amplitudes["00"].imag) < 1e-12);
    assert.ok(Math.abs(amplitudes["11"].real - expectedAmplitude) < 1e-12);
    assert.ok(Math.abs(amplitudes["11"].imag) < 1e-12);
    assert.ok(Math.abs(amplitudes["01"].real) < 1e-12);
    assert.ok(Math.abs(amplitudes["10"].real) < 1e-12);
    assert.ok(Math.abs(result.amplitudes.reduce((norm, amplitude) => norm + amplitude.probability, 0) - 1) < 1e-12);
});

test("JaxQuantumAdapter.simulate supports mid-circuit RESET trajectory", async () => {
    const resetCircuit = {
        name: "Reset Circuit",
        qubits: 1,
        operations: [
            { gate: "H", targets: [0] },
            { gate: "RESET", targets: [0] },
        ],
    };
    const jaxRes = await jaxAdapter.simulate(resetCircuit, 128, 7);
    assert.equal(jaxRes.executionMode, "trajectory");
    assert.equal(jaxRes.probabilitiesAreEmpirical, true);
    assert.deepEqual(jaxRes.counts, { "0": 128 });
});

test("JaxQuantumAdapter.gradient computes exact analytic gradient", async () => {
    const pqc = {
        name: "RY PQC",
        qubits: 1,
        operations: [{ gate: "RY", targets: [0], paramIndex: 0 }],
    };
    const theta = Math.PI / 4;
    const res = await jaxAdapter.gradient(pqc, [theta], [{ pauli: "Z", qubit: 0, coeff: 1.0 }]);
    assert.ok(Math.abs(res.expectation - Math.cos(theta)) < 1e-9);
    assert.ok(Math.abs(res.gradients[0] - (-Math.sin(theta))) < 1e-9);
});

test("JaxQuantumAdapter.vmapSweep evaluates parameter batch", async () => {
    const pqc = {
        name: "RY PQC",
        qubits: 1,
        operations: [{ gate: "RY", targets: [0], paramIndex: 0 }],
    };
    const res = await jaxAdapter.vmapSweep(pqc, [[0], [Math.PI / 2], [Math.PI]], [{ pauli: "Z", qubit: 0, coeff: 1.0 }]);
    assert.equal(res.batchSize, 3);
    assert.ok(Math.abs(res.expectations[0] - 1.0) < 1e-9);
    assert.ok(Math.abs(res.expectations[1] - 0.0) < 1e-9);
    assert.ok(Math.abs(res.expectations[2] - (-1.0)) < 1e-9);
});

test("OpenQASM 2 and 3 Bell programs compile and simulate correctly", async () => {
    const programs = [
        ["OpenQASM 2", new OpenQasm2Parser(), `OPENQASM 2.0;
include "qelib1.inc";
qreg a[1];
qreg b[1];
h a[0];
cx a[0],b[0];`],
        ["OpenQASM 3", new OpenQasm3Parser(), `OPENQASM 3.0;
include "stdgates.inc";
qubit[1] a;
qubit[1] b;
h a[0];
cx a[0],b[0];`],
    ];

    for (const [name, parser, source] of programs) {
        const result = parser.parse(source);
        assert.equal(result.diagnostics.length, 0, `${name}: ${result.diagnostics.map((d) => d.message).join("; ")}`);
        assert.equal(result.ir.qubits, 2);
        assert.deepEqual(result.ir.operations.map((op) => op.opcode), ["h", "cx"]);
        assert.deepEqual(result.ir.operations[1].targets, [1]);
        assert.deepEqual(result.ir.operations[1].controls, [0]);
        const simulated = await new StateVectorSimulator().runIR(result.ir, 1024);
        assert.ok(Math.abs(simulated.probabilities["00"] - 0.5) < 1e-12);
        assert.ok(Math.abs(simulated.probabilities["11"] - 0.5) < 1e-12);
    }
});

test("OpenQASM invalid and unsupported syntax produces diagnostics", () => {
    const oq2 = new OpenQasm2Parser().parse(`OPENQASM 2.0;
qreg q[2];
h missing[0];
unknown q[0];`);
    assert.ok(oq2.diagnostics.some((d) => d.message.includes("Unknown quantum register")));
    assert.ok(oq2.diagnostics.some((d) => d.line >= 3));

    const oq3 = new OpenQasm3Parser().parse(`OPENQASM 3.0;
qubit[2] q;
while (true) { h q[0]; }`);
    assert.ok(oq3.diagnostics.some((d) => d.message.includes("Unexpected")));
    assert.ok(oq3.diagnostics.some((d) => d.line === 3));
});

test("Q# Bell subset and ResetAll compile into real IR and simulate", async () => {
    const parsed = new QSharpParser().parse(`namespace Test {
    operation Bell() : Unit {
        use q = Qubit[2];
        H(q[0]);
        CNOT(q[0], q[1]);
        let m = M(q[0]);
        ResetAll(q);
    }
}`);
    assert.equal(parsed.diagnostics.length, 0, parsed.diagnostics.map((d) => d.message).join("; "));
    assert.deepEqual(parsed.ir.operations.map((op) => op.opcode), ["h", "cx", "measure", "reset", "reset"]);

    const bellOnly = { qubits: parsed.ir.qubits, operations: parsed.ir.operations.slice(0, 2) };
    const simulated = await new StateVectorSimulator().runIR(bellOnly, 1024);
    assert.ok(Math.abs(simulated.probabilities["00"] - 0.5) < 1e-12);
    assert.ok(Math.abs(simulated.probabilities["11"] - 0.5) < 1e-12);
});

test("Q# invalid syntax and unsupported constructs report diagnostics", () => {
    const parsed = new QSharpParser().parse(`operation Test() : Unit {
    use q = Qubit[-1];
    Adjoint H(q[0]);
}`);
    assert.ok(parsed.diagnostics.some((d) => d.message.includes("Unexpected") || d.message.includes("Expected number") || d.message.includes("Expected identifier")));
});

test("QuantumDebugger steps, breakpoints, backtracking, and reset match snapshots", async () => {
    const ir = {
        qubits: 2,
        operations: [
            { opcode: "h", targets: [0], controls: [] },
            { opcode: "cx", targets: [1], controls: [0] },
        ],
    };
    const quantumDebugger = new QuantumDebugger(ir);
    const initial = await quantumDebugger.goToStep(0);
    assert.equal(initial.step, 0);
    assert.equal(initial.state.probabilities["00"], 1);
    assert.equal(initial.state.probabilities["01"] ?? 0, 0);
    assert.equal(initial.state.probabilities["10"] ?? 0, 0);
    assert.equal(initial.state.probabilities["11"] ?? 0, 0);

    await quantumDebugger.goToStep(1);
    const hStep = await quantumDebugger.snapshot();
    assert.ok(Math.abs(hStep.state.probabilities["00"] - 0.5) < 1e-12);
    assert.ok(Math.abs(hStep.state.probabilities["01"] - 0.5) < 1e-12);

    await quantumDebugger.goToStep(2);
    const bell = await quantumDebugger.snapshot();
    assert.ok(Math.abs(bell.state.probabilities["00"] - 0.5) < 1e-12);
    assert.ok(Math.abs(bell.state.probabilities["11"] - 0.5) < 1e-12);

    await quantumDebugger.stepBack();
    assert.equal(quantumDebugger.currentStep, 1);

    quantumDebugger.addBreakpoint(1);
    await quantumDebugger.goToStep(0);
    await quantumDebugger.continue();
    assert.equal(quantumDebugger.currentStep, 1);
    assert.equal(quantumDebugger.isPaused(), true);

    quantumDebugger.reset();
    assert.equal(quantumDebugger.currentStep, 0);
    assert.equal(quantumDebugger.isPaused(), false);
});

test("QuantumDebugger Step Forward executes exactly one instruction and synchronizes locations", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: [
            { opcode: "x", targets: [0], controls: [], source: { start: 0, end: 4, line: 2, column: 1 } },
            { opcode: "x", targets: [0], controls: [], source: { start: 5, end: 9, line: 3, column: 1 } },
        ],
    });

    const first = await quantumDebugger.stepForward();
    assert.equal(first.programCounter, 1);
    assert.equal(first.status, "paused");
    assert.equal(first.state.probabilities["1"], 1);
    assert.equal(first.currentLocation.line, 3);
    assert.equal(quantumDebugger.inspectCircuit().currentOperationIndex, 1);
    assert.equal(quantumDebugger.currentLocation.line, 3);
    assert.deepEqual(quantumDebugger.getTimeline().map(({ step }) => step), [0, 1]);

    const second = await quantumDebugger.stepForward();
    assert.equal(second.programCounter, 2);
    assert.equal(second.status, "completed");
    assert.equal(second.state.probabilities["0"], 1);
});

test("QuantumDebugger Run can pause and resume to completion", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: Array.from({ length: 40 }, () => ({ opcode: "x", targets: [0], controls: [] })),
    });

    const running = quantumDebugger.run();
    assert.equal(quantumDebugger.executionStatus, "running");
    await quantumDebugger.pause();
    const pausedSnapshot = await running;
    assert.equal(pausedSnapshot.status, "paused");
    assert.ok(pausedSnapshot.programCounter < quantumDebugger.totalSteps);

    const completed = await quantumDebugger.resume();
    assert.equal(completed.status, "completed");
    assert.equal(completed.programCounter, quantumDebugger.totalSteps);
    assert.equal(quantumDebugger.executionStatus, "completed");
});

test("QuantumDebugger stops before a breakpoint and resumes past it after intervention", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: [
            { opcode: "x", targets: [0], controls: [] },
            { opcode: "x", targets: [0], controls: [] },
        ],
    });
    quantumDebugger.addBreakpoint(1);

    const breakpointSnapshot = await quantumDebugger.run();
    assert.equal(breakpointSnapshot.programCounter, 1);
    assert.equal(breakpointSnapshot.status, "paused");
    assert.equal(breakpointSnapshot.state.probabilities["1"], 1);
    assert.deepEqual(breakpointSnapshot.operation, quantumDebugger.program.operations[0]);

    const completed = await quantumDebugger.resume();
    assert.equal(completed.programCounter, 2);
    assert.equal(completed.status, "completed");
    assert.equal(completed.state.probabilities["0"], 1);
});

test("QuantumDebugger Step Back restores the previous simulator checkpoint", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: [
            { opcode: "h", targets: [0], controls: [] },
            { opcode: "x", targets: [0], controls: [] },
        ],
    });
    const afterFirst = await quantumDebugger.stepForward();
    const afterSecond = await quantumDebugger.stepForward();
    assert.ok(Math.abs(afterSecond.state.probabilities["0"] - 0.5) < 1e-12);

    const restored = await quantumDebugger.stepBack();
    assert.equal(restored.programCounter, 1);
    assert.equal(restored.state.probabilities["0"], afterFirst.state.probabilities["0"]);
    assert.equal(restored.state.probabilities["1"], afterFirst.state.probabilities["1"]);
    assert.equal(quantumDebugger.executionStatus, "paused");
});

test("QuantumDebugger replay after Step Back restores seeded reset randomness", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: [
            { opcode: "h", targets: [0], controls: [] },
            { opcode: "reset", targets: [0], controls: [] },
        ],
    });
    await quantumDebugger.stepForward();
    const afterReset = await quantumDebugger.stepForward();
    const restored = await quantumDebugger.stepBack();
    assert.ok(Math.abs(restored.state.probabilities["0"] - 0.5) < 1e-12);

    const replayed = await quantumDebugger.stepForward();
    assert.deepEqual(replayed.state.probabilities, afterReset.state.probabilities);
});

test("Debugger snapshot sampling does not consume simulator operation randomness", () => {
    const observed = new StateVectorSimulator(undefined, undefined, { seed: 1 });
    const control = new StateVectorSimulator(undefined, undefined, { seed: 1 });
    for (const simulator of [observed, control]) {
        simulator.initialize(1);
        simulator.apply({ opcode: "h", targets: [0], controls: [] });
    }

    observed.captureExecutionState(1);
    observed.apply({ opcode: "reset", targets: [0], controls: [] });
    control.apply({ opcode: "reset", targets: [0], controls: [] });

    assert.deepEqual(observed.probabilities(), control.probabilities());
});

test("QuantumDebugger reset restores the initial state and clears stale snapshots", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: [{ opcode: "x", targets: [0], controls: [] }],
    });
    await quantumDebugger.stepForward();
    assert.ok(quantumDebugger.snapshots.size > 1);

    const reset = quantumDebugger.reset();
    assert.equal(reset.programCounter, 0);
    assert.equal(reset.status, "idle");
    assert.equal(reset.state.probabilities["0"], 1);
    assert.equal(quantumDebugger.snapshots.size, 1);
    assert.deepEqual(quantumDebugger.getTimeline().map(({ step }) => step), [0]);
});

test("QuantumDebugger rejects resume after completion and stop prevents further execution", async () => {
    const completed = new QuantumDebugger({
        qubits: 1,
        operations: [{ opcode: "x", targets: [0], controls: [] }],
    });
    await completed.run();
    await assert.rejects(() => completed.resume(), /Resume is only valid from paused state/);

    const stopped = new QuantumDebugger({
        qubits: 1,
        operations: Array.from({ length: 40 }, () => ({ opcode: "x", targets: [0], controls: [] })),
    });
    const running = stopped.run();
    const stopSnapshot = await stopped.stop();
    await running;
    assert.equal(stopSnapshot.status, "stopped");
    const stoppedStep = stopped.currentStep;
    await assert.rejects(() => stopped.stepForward(), /not valid from stopped state/);
    assert.equal(stopped.currentStep, stoppedStep);
    await assert.rejects(() => stopped.resume(), /Resume is only valid from paused state/);
});

test("QuantumDebugger snapshots cannot be mutated through returned values", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: [{ opcode: "h", targets: [0], controls: [] }],
    });
    const returned = await quantumDebugger.stepForward();
    returned.state.probabilities["0"] = 99;
    returned.state.amplitudes[0].real = 99;

    const current = await quantumDebugger.snapshot();
    assert.ok(Math.abs(current.state.probabilities["0"] - 0.5) < 1e-12);
    assert.notEqual(current.state.amplitudes[0].real, 99);
});

test("QuantumDebugger supports mapped source breakpoints and rejects unmapped source lines", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: [
            { opcode: "x", targets: [0], controls: [], source: { start: 0, end: 4, line: 1, column: 1 } },
            { opcode: "h", targets: [0], controls: [], source: { start: 5, end: 9, line: 2, column: 3 } },
        ],
    });
    assert.equal(quantumDebugger.addSourceBreakpoint(2), 1);
    assert.throws(() => quantumDebugger.addSourceBreakpoint(3), /No instruction maps to source line 3/);
    const stopped = await quantumDebugger.run();
    assert.equal(stopped.programCounter, 1);
    assert.equal(stopped.currentLocation.line, 2);
});

test("QuantumDebugger errors leave a valid state and can be reset", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: [{ opcode: "unsupported", targets: [0], controls: [] }],
    });
    await assert.rejects(() => quantumDebugger.stepForward(), /Unsupported or invalid operation opcode/);
    assert.equal(quantumDebugger.executionStatus, "error");
    assert.equal(quantumDebugger.isValidState(), true);
    assert.equal(quantumDebugger.currentStep, 0);
    assert.match((await quantumDebugger.snapshot()).error, /Unsupported or invalid operation opcode/);
    assert.equal(quantumDebugger.reset().status, "idle");
});

test("QuantumDebugger loading another program clears history and breakpoints", async () => {
    const quantumDebugger = new QuantumDebugger({
        qubits: 1,
        operations: [{ opcode: "x", targets: [0], controls: [] }],
    });
    quantumDebugger.addBreakpoint(0);
    await quantumDebugger.stepForward();

    const loaded = quantumDebugger.loadProgram({
        qubits: 1,
        operations: [{ opcode: "h", targets: [0], controls: [] }],
    });
    assert.equal(loaded.programCounter, 0);
    assert.equal(loaded.status, "idle");
    assert.equal(quantumDebugger.snapshots.size, 1);
    assert.equal(quantumDebugger.hasBreakpoint(0), false);
    assert.equal(loaded.state.probabilities["0"], 1);
});

test("QuantumDebugger steps dynamic-circuit trajectories with classical targets and deterministic replay", async () => {
    const dbg = new QuantumDebugger({
        qubits: 1,
        classicalBits: 1,
        operations: [
            { opcode: "h", targets: [0], controls: [] },
            { opcode: "measure", targets: [0], controls: [], classicalTarget: 0 },
        ],
    }, undefined, { replaySeed: 7 });
    await dbg.stepForward();
    const afterMeasure = await dbg.stepForward();
    const outcome = afterMeasure.lastMeasurement.value;
    assert.deepEqual(afterMeasure.classicalBits, [outcome]);
    assert.ok(Math.abs(afterMeasure.state.probabilities[String(outcome)] - 1) < 1e-12);
    await dbg.stepBack();
    const replayed = await dbg.stepForward();
    assert.equal(replayed.lastMeasurement.value, outcome);
});

test("OpenAI-compatible provider handles mock success, consent, timeout, and malformed responses", async () => {
    const successFetch = async (url, options) => {
        assert.equal(url, "https://provider.example/v1/chat/completions");
        assert.equal(options.headers.Authorization, "Bearer test-secret");
        assert.equal(options.headers["Content-Type"], "application/json");
        return {
            ok: true,
            headers: new Headers(),
            text: async () => JSON.stringify({ choices: [{ message: { content: "mock completion" } }] }),
        };
    };
    const provider = new OpenAICompatibleProvider({
        baseUrl: "https://provider.example/v1",
        apiKey: "test-secret",
        model: "test-model",
        timeoutMs: 100,
        consentResolver: async () => true,
        fetchImpl: successFetch,
    });
    assert.equal(await provider.complete({ prompt: "Explain", context: "H(q[0]);" }), "mock completion");

    let consentSeen = false;
    const denied = new OpenAICompatibleProvider({
        baseUrl: "https://provider.example/v1",
        apiKey: "test-secret",
        model: "test-model",
        consentResolver: async () => { consentSeen = true; return false; },
        fetchImpl: async () => { throw new Error("fetch must not run"); },
    });
    await assert.rejects(() => denied.complete({ prompt: "Explain", context: "code" }), /declined sending code/);
    assert.equal(consentSeen, true);

    const missing = new OpenAICompatibleProvider({ fetchImpl: async () => null });
    await assert.rejects(() => missing.complete({ prompt: "Explain", context: "code" }), /AI is not configured/);

    const malformed = new OpenAICompatibleProvider({
        baseUrl: "http://localhost:1234/v1",
        apiKey: "test-secret",
        model: "test-model",
        fetchImpl: async () => ({ ok: true, headers: new Headers(), text: async () => "not-json" }),
    });
    await assert.rejects(() => malformed.complete({ prompt: "Explain", context: "code" }), /invalid JSON/i);

    const timeoutProvider = new OpenAICompatibleProvider({
        baseUrl: "http://localhost:1234/v1",
        apiKey: "test-secret",
        model: "test-model",
        timeoutMs: 5,
        fetchImpl: async (_url, options) => {
            await new Promise((resolve, reject) => {
                const timer = setTimeout(resolve, 50);
                options.signal.addEventListener("abort", () => { clearTimeout(timer); reject(new DOMException("Aborted", "AbortError")); });
            });
        },
    });
    await assert.rejects(() => timeoutProvider.complete({ prompt: "Explain", context: "code" }), /timed out/);
});

test("Legacy TensorFlowQuantumAdapter remains backward-compatible", async () => {
    const docs = tfqAdapter.getDocumentation();
    assert.ok(docs.title.includes("Legacy"));
    const probe = await tfqAdapter.probe();
    assert.equal(probe.id, "tensorflow_quantum");
    assert.equal(probe.available, false);
});

test("Existing QStudio features (SilqCompiler, QuantumDebugger, Cirq, qsim) remain functional", async () => {
    const compiler = new SilqCompiler();
    const compiled = await compiler.analyze("fn bell() {\n  let q = new Qubit[2];\n  H(q[0]);\n  X(q[1]).controlled(q[0]);\n  return measure(q);\n}");
    assert.equal(compiled.ir.qubits, 2);

    const dbg = new QuantumDebugger(compiled.ir);
    assert.ok(dbg.totalSteps > 0);
    const snap = await dbg.goToStep(1);
    assert.equal(snap.step, 1);

    const bellCircuit = {
        name: "Bell State",
        qubits: 2,
        operations: [
            { gate: "H", targets: [0] },
            { gate: "CX", targets: [0, 1] },
        ],
    };
    const cirqRes = await cirqAdapter.simulate(bellCircuit, 256, 11);
    assert.equal(cirqRes.backend, "cirq");
    assert.ok(Math.abs(cirqRes.probabilities[0] - 0.5) < 1e-6);

    const bench = await qsimAdapter.benchmark(bellCircuit, 256);
    assert.equal(bench.qubits, 2);
    assert.ok(bench.fidelityVsNative > 0.99);
});
