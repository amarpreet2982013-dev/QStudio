const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { pathToFileURL } = require("node:url");

const { OpenQasm3LanguageAdapter } = require("../dist/backend/src/languages/openqasm3/OpenQasm3LanguageAdapter");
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

test("QuantumDebugger and DebuggerService reject bare measurement instead of stepping as no-op", async () => {
    const adapter = new OpenQasm3LanguageAdapter();
    const compiled = await adapter.compile("OPENQASM 3.0;\nqubit[1] q;\nh q[0];\nmeasure q[0];");

    assert.throws(() => new QuantumDebugger(compiled.ir), /does not yet support measurement or dynamic-circuit trajectories/);

    const unitary = await adapter.compile("OPENQASM 3.0;\nqubit[1] q;\nh q[0];");
    const dbg = new QuantumDebugger(unitary.ir);
    assert.throws(() => dbg.loadProgram(compiled.ir), /does not yet support measurement or dynamic-circuit trajectories/);

    const service = new DebuggerService();
    await assert.rejects(
        () => service.create(1, "OPENQASM 3.0;\nqubit[1] q;\nh q[0];\nmeasure q[0];", "openqasm3"),
        /does not yet support measurement or dynamic-circuit trajectories/,
    );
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
