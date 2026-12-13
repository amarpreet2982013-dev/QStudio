const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { OpenQasm3LanguageAdapter } = require("../dist/backend/src/languages/openqasm3/OpenQasm3LanguageAdapter");
const { QSharpLanguageAdapter } = require("../dist/backend/src/languages/qsharp/QSharpLanguageAdapter");
const { CircuitGenerator, circuitModelToIR } = require("../dist/backend/src/compiler/CircuitGenerator");
const { StateVectorSimulator } = require("../dist/simulator/StateVectorSimulator");
const { QuantumDebugger } = require("../dist/simulator/QuantumDebugger");
const { DebuggerService } = require("../dist/simulator/DebuggerService");
const { isTrustedAppUrl, validateIpcSender } = require("../dist/app/ipcSecurity");
const { OpenAICompatibleProvider, MAX_AI_RESPONSE_BYTES } = require("../dist/ai/OpenAICompatibleProvider");

test("OpenQASM 3 bare measurement (H q[0]; measure q[0];) runs as collapsing trajectory, not unitary no-op", async () => {
    const adapter = new OpenQasm3LanguageAdapter();
    const compiled = await adapter.compile("OPENQASM 3.0;\nqubit[1] q;\nh q[0];\nmeasure q[0];");
    assert.equal(compiled.diagnostics.filter((d) => d.severity === "error").length, 0);

    const sim = new StateVectorSimulator(undefined, undefined, { seed: 42 });
    const result = await sim.runIR(compiled.ir, 256);

    assert.equal(result.executionMode, "trajectory");
    assert.equal(result.stateVectorAvailable, false);
    assert.equal(result.probabilitiesAreEmpirical, true);
    assert.deepEqual(result.stateVector, []);
    // Averaged Bloch x over collapsed |0> and |1> shots must be near 0, not 1 (unitary |+>).
    assert.ok(Math.abs(result.registers[0].bloch.x) < 0.25);
});

test("OpenQASM 3 mid-circuit bare measurement collapses state before subsequent H gate", async () => {
    const adapter = new OpenQasm3LanguageAdapter();
    const compiled = await adapter.compile("OPENQASM 3.0;\nqubit[1] q;\nh q[0];\nmeasure q[0];\nh q[0];");
    assert.equal(compiled.diagnostics.filter((d) => d.severity === "error").length, 0);

    const sim = new StateVectorSimulator(undefined, undefined, { seed: 7 });
    const result = await sim.runIR(compiled.ir, 512);

    assert.equal(result.executionMode, "trajectory");
    // If measure were a no-op, H(H|0>) = |0> (0% |1>). With collapse, ~50% |0> and ~50% |1>.
    assert.ok((result.counts["0"] ?? 0) > 180);
    assert.ok((result.counts["1"] ?? 0) > 180);
});

test("QuantumDebugger and DebuggerService step bare measurement as collapsing trajectory with deterministic Step Back", async () => {
    const adapter = new OpenQasm3LanguageAdapter();
    const compiled = await adapter.compile("OPENQASM 3.0;\nqubit[1] q;\nh q[0];\nmeasure q[0];");

    const dbg = new QuantumDebugger(compiled.ir, undefined, { replaySeed: 42 });
    await dbg.stepForward();
    const afterMeasure = await dbg.stepForward();
    const outcome = afterMeasure.lastMeasurement.value;
    assert.ok(outcome === 0 || outcome === 1);
    assert.ok(Math.abs(afterMeasure.state.probabilities[String(outcome)] - 1) < 1e-12);

    const steppedBack = await dbg.stepBack();
    assert.equal(steppedBack.programCounter, 1);
    assert.equal(steppedBack.lastMeasurement, null);
    assert.ok(Math.abs(steppedBack.state.probabilities["0"] - 0.5) < 1e-6);

    const replayed = await dbg.stepForward();
    assert.equal(replayed.lastMeasurement.value, outcome);

    const service = new DebuggerService();
    const created = await service.create(1, "OPENQASM 3.0;\nqubit[1] q;\nh q[0];\nmeasure q[0];", "openqasm3");
    assert.equal(created.totalSteps, 2);
    const res = await service.action(1, created.sessionId, "run");
    assert.equal(res.snapshot.status, "completed");
    assert.equal(res.snapshot.measurementHistory.length, 1);
});

test("DebuggerService rejects null action payload cleanly", async () => {
    const service = new DebuggerService();
    const created = await service.create(99, "OPENQASM 3.0;\nqubit[1] q;\nh q[0];", "openqasm3");
    await assert.rejects(
        () => service.action(99, created.sessionId, "toggleBreakpoint", null),
        /Debugger action payload must be an object/,
    );
    service.delete(99);
});

test("Electron IPC security trusts exact app document and rejects arbitrary files, lookalikes, and subframes", () => {
    const trustedIndexPath = path.resolve(__dirname, "../dist/renderer/index.html");
    const trustedFileUrl = pathToFileURL(trustedIndexPath).href;

    assert.equal(isTrustedAppUrl(trustedFileUrl, { isDev: false, trustedIndexPath }), true);
    assert.equal(isTrustedAppUrl(trustedFileUrl, { isDev: true, trustedIndexPath }), true);

    // Arbitrary local files and non-empty file hosts must be rejected
    assert.equal(isTrustedAppUrl("file:///tmp/evil.html", { isDev: false, trustedIndexPath }), false);
    assert.equal(isTrustedAppUrl("file:///etc/passwd", { isDev: true, trustedIndexPath }), false);
    assert.equal(isTrustedAppUrl("file://evil.com/index.html", { isDev: false, trustedIndexPath }), false);

    // Dev server origins allowed only in dev mode, never lookalikes or unexpected protocols
    assert.equal(isTrustedAppUrl("http://127.0.0.1:5173/", { isDev: true, trustedIndexPath }), true);
    assert.equal(isTrustedAppUrl("http://localhost:5173/index.html", { isDev: true, trustedIndexPath }), true);
    assert.equal(isTrustedAppUrl("http://127.0.0.1:5173/", { isDev: false, trustedIndexPath }), false);
    assert.equal(isTrustedAppUrl("http://127.0.0.1:5173.evil.com/", { isDev: true, trustedIndexPath }), false);
    assert.equal(isTrustedAppUrl("http://user@127.0.0.1:5173/", { isDev: true, trustedIndexPath }), false);
    assert.equal(isTrustedAppUrl("https://example.com/", { isDev: true, trustedIndexPath }), false);
    assert.equal(isTrustedAppUrl("javascript:alert(1)", { isDev: true, trustedIndexPath }), false);
    assert.equal(isTrustedAppUrl("data:text/html,<h1>hi</h1>", { isDev: true, trustedIndexPath }), false);

    // Valid main-frame sender passes
    const mainFrame = { url: trustedFileUrl, parent: null };
    assert.doesNotThrow(() => validateIpcSender(
        { senderFrame: mainFrame, sender: { id: 1, mainFrame } },
        { isDev: false, trustedIndexPath, expectedWebContentsId: 1 },
    ));

    // Subframe, mismatched window ID, and untrusted origin fail
    assert.throws(() => validateIpcSender(
        { senderFrame: { url: trustedFileUrl, parent: mainFrame }, sender: { id: 1, mainFrame } },
        { isDev: false, trustedIndexPath, expectedWebContentsId: 1 },
    ), /subframe/);

    assert.throws(() => validateIpcSender(
        { senderFrame: mainFrame, sender: { id: 2, mainFrame } },
        { isDev: false, trustedIndexPath, expectedWebContentsId: 1 },
    ), /unrecognized window/);

    assert.throws(() => validateIpcSender(
        { senderFrame: { url: "file:///tmp/evil.html", parent: null }, sender: { id: 1 } },
        { isDev: false, trustedIndexPath, expectedWebContentsId: 1 },
    ), /Unauthorized IPC invocation/);
});

test("AI provider cancels oversized streaming responses before buffering entire body", async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(300 * 1024); // 300 KB per chunk; 4 chunks = 1.2 MB > 1 MB limit

    const stream = new ReadableStream({
        pull(controller) {
            chunksPulled++;
            controller.enqueue(chunk);
        },
        cancel() {
            cancelled = true;
        },
    }, new CountQueuingStrategy({ highWaterMark: 0 }));

    const provider = new OpenAICompatibleProvider({
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: "test-key",
        model: "test-model",
        fetchImpl: async () => new Response(stream, { status: 200 }),
    });

    await assert.rejects(
        () => provider.complete({ prompt: "hello", context: "H q[0];" }),
        new RegExp(`exceeded maximum allowed size of ${MAX_AI_RESPONSE_BYTES} bytes`),
    );
    assert.equal(cancelled, true);
    assert.ok(chunksPulled <= 4);
});

test("OpenQASM 3 conditional execution (single-bit, zero/one, multi-bit) simulates and debugs with source maps", async () => {
    const adapter = new OpenQasm3LanguageAdapter();
    const qasmOne = `OPENQASM 3.0;
include "stdgates.inc";
qubit[2] q;
bit[1] c;
x q[0];
c[0] = measure q[0];
if (c[0] == 1) { x q[1]; }`;
    const compiledOne = await adapter.compile(qasmOne);
    assert.equal(compiledOne.diagnostics.length, 0);
    assert.equal(compiledOne.ir.classicalBits, 1);
    assert.deepEqual(compiledOne.ir.operations[2].condition, { bits: [0], equals: "1" });
    assert.equal(compiledOne.ir.operations[2].source.line, 7);

    const sim = new StateVectorSimulator(undefined, undefined, { seed: 5 });
    const resOne = await sim.runIR(compiledOne.ir, 16);
    assert.equal(resOne.executionMode, "dynamic");
    assert.equal(resOne.counts["11"], 16);

    const qasmZero = `OPENQASM 3.0;
qubit[2] q;
bit[1] c;
c[0] = measure q[0];
if (c[0] == 0) { h q[1]; }`;
    const compiledZero = await adapter.compile(qasmZero);
    assert.equal(compiledZero.diagnostics.length, 0);
    assert.deepEqual(compiledZero.ir.operations[1].condition, { bits: [0], equals: "0" });
    const resZero = await sim.runIR(compiledZero.ir, 128);
    assert.ok((resZero.counts["00"] ?? 0) > 40);
    assert.ok((resZero.counts["10"] ?? 0) > 40);

    const qasmMulti = `OPENQASM 3.0;
qubit[2] q;
bit[2] c;
x q[1];
c[0] = measure q[0];
c[1] = measure q[1];
if (c == 2) { x q[0]; }`;
    const compiledMulti = await adapter.compile(qasmMulti);
    assert.equal(compiledMulti.diagnostics.length, 0);
    assert.deepEqual(compiledMulti.ir.operations[3].condition, { bits: [1, 0], equals: "10" });
    const resMulti = await sim.runIR(compiledMulti.ir, 8);
    assert.equal(resMulti.counts["11"], 8);

    const service = new DebuggerService();
    const session = await service.create(201, qasmOne, "openqasm3");
    assert.ok(session.sourceMappings.some((m) => m.operationIndex === 2 && m.line === 7));
    const finalSnap = await service.action(201, session.sessionId, "run");
    assert.equal(finalSnap.snapshot.status, "completed");
    assert.deepEqual(finalSnap.snapshot.classicalBits, [1]);
    assert.equal(finalSnap.snapshot.state.probabilities["11"], 1);
});

test("Q# Result binding and conditional execution (Zero/One) simulate and debug with source maps", async () => {
    const adapter = new QSharpLanguageAdapter();
    const qsharpOne = `namespace Test {
    operation TeleportBranch() : Unit {
        use q = Qubit[2];
        X(q[0]);
        let r = M(q[0]);
        if (r == One) {
            X(q[1]);
        }
    }
}`;
    const compiledOne = await adapter.compile(qsharpOne);
    assert.equal(compiledOne.diagnostics.length, 0);
    assert.equal(compiledOne.ir.classicalBits, 1);
    assert.equal(compiledOne.ir.operations[1].classicalTarget, 0);
    assert.deepEqual(compiledOne.ir.operations[2].condition, { bits: [0], equals: "1" });
    assert.equal(compiledOne.ir.operations[2].source.line, 7);

    const sim = new StateVectorSimulator(undefined, undefined, { seed: 3 });
    const resOne = await sim.runIR(compiledOne.ir, 16);
    assert.equal(resOne.counts["11"], 16);

    const qsharpZero = `namespace Test {
    operation ZeroBranch() : Unit {
        use q = Qubit[2];
        let r = M(q[0]);
        if (r == Zero) {
            X(q[1]);
        }
    }
}`;
    const compiledZero = await adapter.compile(qsharpZero);
    assert.equal(compiledZero.diagnostics.length, 0);
    assert.deepEqual(compiledZero.ir.operations[1].condition, { bits: [0], equals: "0" });
    const resZero = await sim.runIR(compiledZero.ir, 16);
    assert.equal(resZero.counts["10"], 16);

    const service = new DebuggerService();
    const session = await service.create(202, qsharpOne, "qsharp");
    assert.ok(session.sourceMappings.some((m) => m.operationIndex === 2 && m.line === 7));
    const done = await service.action(202, session.sessionId, "run");
    assert.equal(done.snapshot.status, "completed");
    assert.deepEqual(done.snapshot.classicalBits, [1]);
});

test("OpenQASM 3 and Q# reject unwritten classical bits, invalid comparisons, and unsupported conditional gates", async () => {
    const oq3 = new OpenQasm3LanguageAdapter();
    const unwrittenOq3 = await oq3.compile("OPENQASM 3.0;\nqubit[2] q;\nbit[1] c;\nif (c[0] == 1) { x q[1]; }");
    assert.ok(unwrittenOq3.diagnostics.some((d) => /before it is measured/.test(d.message)));

    const badGateOq3 = await oq3.compile("OPENQASM 3.0;\nqubit[2] q;\nbit[1] c;\nc[0] = measure q[0];\nif (c[0] == 1) { cx q[0], q[1]; }");
    assert.ok(badGateOq3.diagnostics.some((d) => /Conditional 'cx' is unsupported/.test(d.message)));

    const badOpOq3 = await oq3.compile("OPENQASM 3.0;\nqubit[1] q;\nbit[1] c;\nc[0] = measure q[0];\nif (c[0] != 1) { x q[0]; }");
    assert.ok(badOpOq3.diagnostics.some((d) => /only '==' is supported/.test(d.message)));

    const qs = new QSharpLanguageAdapter();
    const badVarQs = await qs.compile("namespace Test { operation Op() : Unit { use q = Qubit[1]; let k = 1; if (k == One) { X(q[0]); } } }");
    assert.ok(badVarQs.diagnostics.some((d) => /not a measured Result variable/.test(d.message)));

    const badGateQs = await qs.compile("namespace Test { operation Op() : Unit { use q = Qubit[2]; let r = M(q[0]); if (r == One) { CNOT(q[0], q[1]); } } }");
    assert.ok(badGateQs.diagnostics.some((d) => /Conditional 'CNOT' is unsupported/.test(d.message)));
});

test("OpenQASM 3 parameterized gates evaluate expressions, preserve multi-param order, and reject invalid lists", async () => {
    const adapter = new OpenQasm3LanguageAdapter();
    const compiled = await adapter.compile(`OPENQASM 3.0;
include "stdgates.inc";
qubit[3] q;
rx(pi / 2) q[0];
ry(pi / 4) q[1];
rz(-pi / 2) q[2];
rx((3 * pi) / 4) q[0];
u3(pi / 2, 0, pi) q[1];`);
    assert.equal(compiled.diagnostics.length, 0);
    assert.ok(Math.abs(compiled.ir.operations[0].params[0] - Math.PI / 2) < 1e-12);
    assert.ok(Math.abs(compiled.ir.operations[1].params[0] - Math.PI / 4) < 1e-12);
    assert.ok(Math.abs(compiled.ir.operations[2].params[0] + Math.PI / 2) < 1e-12);
    assert.ok(Math.abs(compiled.ir.operations[3].params[0] - (3 * Math.PI) / 4) < 1e-12);
    assert.deepEqual(compiled.ir.operations[4].params, [Math.PI / 2, 0, Math.PI]);

    // Round-trip IR -> Circuit -> IR preserves params and ordering
    const gen = new CircuitGenerator();
    const circuit = gen.generate(compiled.ir);
    assert.deepEqual(circuit.operations[4].params, [Math.PI / 2, 0, Math.PI]);
    const roundTripped = circuitModelToIR(circuit);
    assert.deepEqual(roundTripped.operations[4].params, [Math.PI / 2, 0, Math.PI]);

    // Invalid expressions & malformed parameter lists
    const divZero = await adapter.compile("OPENQASM 3.0;\nqubit[1] q;\nrx(pi / 0) q[0];");
    assert.ok(divZero.diagnostics.some((d) => /Division by zero/.test(d.message)));

    const badIdent = await adapter.compile("OPENQASM 3.0;\nqubit[1] q;\nrx(theta) q[0];");
    assert.ok(badIdent.diagnostics.some((d) => /Unsupported identifier 'theta'/.test(d.message)));

    const wrongArity = await adapter.compile("OPENQASM 3.0;\nqubit[1] q;\nu3(pi, 0) q[0];");
    assert.ok(wrongArity.diagnostics.some((d) => /expects 3 parameter\(s\), received 2/.test(d.message)));

    const missingParen = await adapter.compile("OPENQASM 3.0;\nqubit[1] q;\nrx(pi / 2 q[0];");
    assert.ok(missingParen.diagnostics.some((d) => /Missing closing '\)'/.test(d.message)));
});

test("Q# parameterized gates (Rx, Ry, Rz) evaluate numeric and PI() expressions and reject invalid syntax", async () => {
    const adapter = new QSharpLanguageAdapter();
    const compiled = await adapter.compile(`namespace Test {
    operation Rotations() : Unit {
        use q = Qubit[3];
        Ry(1.5708, q[0]);
        Rx(PI() / 2.0, q[1]);
        Rz(-PI() / 4.0, q[2]);
    }
}`);
    assert.equal(compiled.diagnostics.length, 0);
    assert.ok(Math.abs(compiled.ir.operations[0].params[0] - 1.5708) < 1e-12);
    assert.equal(compiled.ir.operations[0].targets[0], 0);
    assert.ok(Math.abs(compiled.ir.operations[1].params[0] - Math.PI / 2) < 1e-12);
    assert.equal(compiled.ir.operations[1].targets[0], 1);
    assert.ok(Math.abs(compiled.ir.operations[2].params[0] + Math.PI / 4) < 1e-12);
    assert.equal(compiled.ir.operations[2].targets[0], 2);

    const badExpr = await adapter.compile("namespace Test { operation Bad() : Unit { use q = Qubit[1]; Rx(theta, q[0]); } }");
    assert.ok(badExpr.diagnostics.some((d) => /Unsupported identifier 'theta'/.test(d.message)));

    const missingTarget = await adapter.compile("namespace Test { operation Bad2() : Unit { use q = Qubit[1]; Ry(1.0); } }");
    assert.ok(missingTarget.diagnostics.some((d) => /requires an angle parameter followed by ', qubit'/.test(d.message)));
});

test("Parameterized gates match between direct StateVectorSimulator and QuantumDebugger with Step Back and replay", async () => {
    const adapter = new OpenQasm3LanguageAdapter();
    const compiled = await adapter.compile(`OPENQASM 3.0;
include "stdgates.inc";
qubit[2] q;
rx(pi) q[0];
ry(pi / 2) q[1];`);
    assert.equal(compiled.diagnostics.length, 0);

    const sim = new StateVectorSimulator(undefined, undefined, { seed: 11 });
    const simResult = await sim.runIR(compiled.ir, 1);
    assert.ok(Math.abs(simResult.probabilities["01"] - 0.5) < 1e-9);
    assert.ok(Math.abs(simResult.probabilities["11"] - 0.5) < 1e-9);

    const dbg = new QuantumDebugger(compiled.ir, undefined, { replaySeed: 11 });
    const step1 = await dbg.stepForward();
    assert.ok(Math.abs(step1.state.probabilities["01"] - 1) < 1e-9);

    const step2 = await dbg.stepForward();
    assert.ok(Math.abs(step2.state.probabilities["01"] - 0.5) < 1e-9);
    assert.ok(Math.abs(step2.state.probabilities["11"] - 0.5) < 1e-9);

    const backed = await dbg.stepBack();
    assert.ok(Math.abs(backed.state.probabilities["01"] - 1) < 1e-9);

    const replayed = await dbg.stepForward();
    assert.ok(Math.abs(replayed.state.probabilities["11"] - 0.5) < 1e-9);
});

test("OpenQASM 3 custom gate definitions expand Bell, parameterized, and nested gates with source metadata", async () => {
    const adapter = new OpenQasm3LanguageAdapter();
    const compiled = await adapter.compile(`OPENQASM 3.0;
include "stdgates.inc";
gate bell a, b {
    h a;
    cx a, b;
}
gate rot2(a, b) q {
    rx(a) q;
    ry(-b) q;
}
gate outer(theta) q {
    rot2(theta, pi / 4) q;
    rz(theta * 2) q;
}
qubit[3] q;
bell q[0], q[1];
outer(pi / 2) q[2];`);
    assert.equal(compiled.diagnostics.length, 0);
    assert.deepEqual(
        compiled.ir.operations.map((op) => op.opcode),
        ["h", "cx", "rx", "ry", "rz"],
    );
    assert.deepEqual(compiled.ir.operations[0].targets, [0]);
    assert.deepEqual(compiled.ir.operations[1].controls, [0]);
    assert.deepEqual(compiled.ir.operations[1].targets, [1]);
    assert.ok(Math.abs(compiled.ir.operations[2].params[0] - Math.PI / 2) < 1e-12);
    assert.ok(Math.abs(compiled.ir.operations[3].params[0] + Math.PI / 4) < 1e-12);
    assert.ok(Math.abs(compiled.ir.operations[4].params[0] - Math.PI) < 1e-12);
    assert.equal(compiled.ir.operations[0].source.line, 16);
    assert.equal(compiled.ir.operations[0].source.definitionSource.line, 4);

    // Execute Bell-only custom gate via StateVectorSimulator and QuantumDebugger
    const bellCompiled = await adapter.compile(`OPENQASM 3.0;
gate bell a, b {
    h a;
    cx a, b;
}
qubit[2] q;
bell q[0], q[1];`);
    assert.equal(bellCompiled.diagnostics.length, 0);
    const sim = new StateVectorSimulator(undefined, undefined, { seed: 9 });
    const simRes = await sim.runIR(bellCompiled.ir, 1);
    assert.ok(Math.abs(simRes.probabilities["00"] - 0.5) < 1e-9);
    assert.ok(Math.abs(simRes.probabilities["11"] - 0.5) < 1e-9);

    const dbg = new QuantumDebugger(bellCompiled.ir, undefined, { replaySeed: 9 });
    await dbg.stepForward();
    const afterBell = await dbg.stepForward();
    assert.ok(Math.abs(afterBell.state.probabilities["00"] - 0.5) < 1e-9);
    assert.ok(Math.abs(afterBell.state.probabilities["11"] - 0.5) < 1e-9);
});

test("OpenQASM 3 custom gate validation rejects recursion, duplicates, bad arity, unsupported ops, and expansion limits", async () => {
    const adapter = new OpenQasm3LanguageAdapter();

    const recursive = await adapter.compile("OPENQASM 3.0;\ngate rec q { rec q; }\nqubit q;\nrec q;");
    assert.ok(recursive.diagnostics.some((d) => /Recursive gate definition 'rec'/.test(d.message)));

    const unknownNested = await adapter.compile("OPENQASM 3.0;\ngate a q { b q; }\ngate b q { a q; }\nqubit q;\na q;");
    assert.ok(unknownNested.diagnostics.some((d) => /Unknown gate 'b'/.test(d.message)));

    const duplicate = await adapter.compile("OPENQASM 3.0;\ngate dup q { h q; }\ngate dup q { x q; }");
    assert.ok(duplicate.diagnostics.some((d) => /Duplicate custom gate definition 'dup'/.test(d.message)));

    const badCounts = await adapter.compile("OPENQASM 3.0;\ngate p(t) a, b { rx(t) a; h b; }\nqubit[2] q;\np(1, 2) q[0];");
    assert.ok(badCounts.diagnostics.some((d) => /expects 1 parameter\(s\), received 2/.test(d.message)));
    assert.ok(badCounts.diagnostics.some((d) => /expects 2 qubit argument\(s\), received 1/.test(d.message)));

    const unsupportedOp = await adapter.compile("OPENQASM 3.0;\ngate bad q { measure q; }");
    assert.ok(unsupportedOp.diagnostics.some((d) => /not supported inside custom gate 'bad'/.test(d.message)));

    const unterminated = await adapter.compile("OPENQASM 3.0;\ngate open q { h q;");
    assert.ok(unterminated.diagnostics.some((d) => /Unterminated gate body/.test(d.message)));

    // Depth limit (> 32)
    const depthLines = ["OPENQASM 3.0;", "gate g0 q { h q; }"];
    for (let i = 1; i <= 33; i++) {
        depthLines.push(`gate g${i} q { g${i - 1} q; }`);
    }
    depthLines.push("qubit q;", "g33 q;");
    const depthExceeded = await adapter.compile(depthLines.join("\n"));
    assert.ok(depthExceeded.diagnostics.some((d) => /maximum nesting depth/.test(d.message)));

    // Operation-count limit (> 10,000) via doubling chain 2^14 = 16,384
    const blowupLines = ["OPENQASM 3.0;", "gate d0 q { h q; }"];
    for (let i = 1; i <= 14; i++) {
        blowupLines.push(`gate d${i} q { d${i - 1} q; d${i - 1} q; }`);
    }
    blowupLines.push("qubit q;", "d14 q;");
    const opLimitExceeded = await adapter.compile(blowupLines.join("\n"));
    assert.ok(opLimitExceeded.diagnostics.some((d) => /maximum operation limit/.test(d.message)));
});

test("OpenQASM 3 static for loops unroll 2/3-part ranges, negative steps, nested loops, params, and source maps", async () => {
    const adapter = new OpenQasm3LanguageAdapter();
    const compiled = await adapter.compile(`OPENQASM 3.0;
include "stdgates.inc";
qubit[6] q;
for int i in [0:2] {
    rx(pi / (i + 1)) q[i];
}
for int k in [1:5:2] {
    x q[k];
}
for int m in [2:0:-1] {
    z q[m];
}`);
    assert.equal(compiled.diagnostics.length, 0);
    assert.deepEqual(
        compiled.ir.operations.map((op) => [op.opcode, op.targets[0]]),
        [
            ["rx", 0], ["rx", 1], ["rx", 2],
            ["x", 1], ["x", 3], ["x", 5],
            ["z", 2], ["z", 1], ["z", 0],
        ],
    );
    assert.ok(Math.abs(compiled.ir.operations[0].params[0] - Math.PI) < 1e-12);
    assert.ok(Math.abs(compiled.ir.operations[1].params[0] - Math.PI / 2) < 1e-12);
    assert.ok(Math.abs(compiled.ir.operations[2].params[0] - Math.PI / 3) < 1e-12);
    assert.equal(compiled.ir.operations[0].source.line, 5);
    assert.equal(compiled.ir.operations[0].source.loopSource.line, 4);
    assert.deepEqual(compiled.ir.operations[0].source.iteration, { variable: "i", value: 0 });

    // Nested loops + simulator & debugger execution
    const nested = await adapter.compile(`OPENQASM 3.0;
qubit[3] q;
h q[0];
for int i in [0:1] {
    for int j in [0:0] {
        cx q[i], q[j + i + 1];
    }
}`);
    assert.equal(nested.diagnostics.length, 0);
    assert.deepEqual(
        nested.ir.operations.map((op) => [op.opcode, ...op.controls, ...op.targets]),
        [["h", 0], ["cx", 0, 1], ["cx", 1, 2]],
    );
    const sim = new StateVectorSimulator(undefined, undefined, { seed: 13 });
    const simRes = await sim.runIR(nested.ir, 1);
    assert.ok(Math.abs(simRes.probabilities["000"] - 0.5) < 1e-9);
    assert.ok(Math.abs(simRes.probabilities["111"] - 0.5) < 1e-9);

    const dbg = new QuantumDebugger(nested.ir, undefined, { replaySeed: 13 });
    await dbg.run();
    const snap = dbg.snapshot();
    assert.equal(snap.status, "completed");
    assert.ok(Math.abs(snap.state.probabilities["000"] - 0.5) < 1e-9);
    assert.ok(Math.abs(snap.state.probabilities["111"] - 0.5) < 1e-9);
});

test("OpenQASM 3 static for loops enforce scoping, range/bounds validation, depth, and operation limits", async () => {
    const adapter = new OpenQasm3LanguageAdapter();

    // Loop variable must not leak outside loop
    const leaked = await adapter.compile("OPENQASM 3.0;\nqubit[2] q;\nfor int i in [0:1] { h q[i]; }\nrx(i) q[0];");
    assert.ok(leaked.diagnostics.some((d) => /Unsupported identifier 'i'/.test(d.message)));

    // Shadowing existing declaration rejected
    const shadow = await adapter.compile("OPENQASM 3.0;\nqubit[2] q;\nfor int q in [0:1] { h q[0]; }");
    assert.ok(shadow.diagnostics.some((d) => /conflicts with an existing declaration/.test(d.message)));

    // Zero step rejected
    const zeroStep = await adapter.compile("OPENQASM 3.0;\nqubit[2] q;\nfor int i in [0:2:0] { h q[i]; }");
    assert.ok(zeroStep.diagnostics.some((d) => /step cannot be zero/.test(d.message)));

    // Malformed range & dynamic bound rejected
    const badRange = await adapter.compile("OPENQASM 3.0;\nqubit[2] q;\nfor int i in [0:n] { h q[i]; }");
    assert.ok(badRange.diagnostics.some((d) => /Invalid stop in 'for' loop range/.test(d.message)));

    // Out-of-range qubit reference caught
    const outOfRange = await adapter.compile("OPENQASM 3.0;\nqubit[2] q;\nfor int i in [0:2] { h q[i]; }");
    assert.ok(outOfRange.diagnostics.some((d) => /Invalid qubit index 2/.test(d.message)));

    // Nesting depth > 16 rejected
    const deep = ["OPENQASM 3.0;", "qubit q;"];
    for (let d = 0; d < 17; d++) deep.push(`for int i${d} in [0:0] {`);
    deep.push("h q[0];");
    for (let d = 0; d < 17; d++) deep.push("}");
    const deepRes = await adapter.compile(deep.join("\n"));
    assert.ok(deepRes.diagnostics.some((d) => /maximum depth \(16\)/.test(d.message)));

    // Expanded operation limit > 10,000 rejected
    const huge = await adapter.compile("OPENQASM 3.0;\nqubit q;\nfor int i in [0:20000] { h q[0]; }");
    assert.ok(huge.diagnostics.some((d) => /maximum operation limit \(10000\)/.test(d.message)));
});
