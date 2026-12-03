"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DebuggerService = void 0;
const node_crypto_1 = require("node:crypto");
const QuantumDebugger_1 = require("./QuantumDebugger");
const StateVectorSimulator_1 = require("./StateVectorSimulator");

const MAX_DEBUGGER_SOURCE_BYTES = 500_000;
const MAX_DEBUGGER_QUBITS = 12;
const MAX_DEBUGGER_OPERATIONS = 10_000;
async function compileDebuggerProgram(source, languageId) {
    const simulator = new StateVectorSimulator_1.StateVectorSimulator();
    const adapter = languageId && simulator.registry.has(languageId)
        ? simulator.registry.get(languageId)
        : simulator.registry.detectByContent(source);
    const compilation = adapter
        ? await adapter.compile(source)
        : await simulator.compiler.analyze(source);
    const errors = (compilation.diagnostics ?? []).filter((diagnostic) => diagnostic.severity === "error");
    if (errors.length > 0) {
        const detail = errors
            .slice(0, 5)
            .map((diagnostic) => `line ${diagnostic.line}: ${diagnostic.message}`)
            .join("; ");
        throw new Error(`Cannot start debugger: ${detail}`);
    }
    return compilation.ir;
}
const ACTIONS = new Set([
    "run",
    "pause",
    "resume",
    "stepForward",
    "stepBack",
    "stop",
    "reset",
    "goToStep",
    "snapshot",
    "toggleBreakpoint",
]);

class DebuggerService {
    compile;
    sessions = new Map();

    constructor(compile = compileDebuggerProgram) {
        this.compile = compile;
    }

    async create(ownerId, source, languageId) {
        if (typeof ownerId !== "number" || !Number.isInteger(ownerId)) {
            throw new Error("Invalid debugger owner.");
        }
        if (typeof source !== "string" || Buffer.byteLength(source, "utf8") > MAX_DEBUGGER_SOURCE_BYTES) {
            throw new Error(`Debugger source must be a string no larger than ${MAX_DEBUGGER_SOURCE_BYTES} bytes.`);
        }
        if (languageId !== undefined && typeof languageId !== "string") {
            throw new Error("Debugger language identifier must be a string.");
        }
        const previous = this.sessions.get(ownerId);
        if (previous) {
            await previous.debuggerInstance.stop();
            this.sessions.delete(ownerId);
        }
        const program = await this.compile(source, languageId);
        if (!Number.isInteger(program.qubits) || program.qubits < 1 || program.qubits > MAX_DEBUGGER_QUBITS) {
            throw new Error(`Debugger supports 1–${MAX_DEBUGGER_QUBITS} qubits.`);
        }
        if (!Array.isArray(program.operations) || program.operations.length > MAX_DEBUGGER_OPERATIONS) {
            throw new Error(`Debugger supports at most ${MAX_DEBUGGER_OPERATIONS} compiled operations.`);
        }
        const simulator = new StateVectorSimulator_1.StateVectorSimulator(undefined, undefined, { seed: 0 });
        const debuggerInstance = new QuantumDebugger_1.QuantumDebugger(program, simulator, { replaySeed: 0 });
        const sessionId = (0, node_crypto_1.randomUUID)();
        const session = { sessionId, debuggerInstance };
        this.sessions.set(ownerId, session);
        return {
            sessionId,
            totalSteps: debuggerInstance.totalSteps,
            qubits: program.qubits,
            sourceMappings: program.operations.flatMap((operation, operationIndex) => {
                const source = operation.source;
                if (!source ||
                    !Number.isInteger(source.line) ||
                    !Number.isInteger(source.start) ||
                    !Number.isInteger(source.end) ||
                    source.end <= source.start) {
                    return [];
                }
                return [{ operationIndex, line: source.line, column: source.column ?? 1 }];
            }),
            snapshot: debuggerInstance.snapshot(),
        };
    }

    async action(ownerId, sessionId, action, payload = {}) {
        const session = this.sessions.get(ownerId);
        if (!session || session.sessionId !== sessionId) {
            throw new Error("Debugger session is no longer available.");
        }
        if (!ACTIONS.has(action)) {
            throw new Error(`Unsupported debugger action: '${action}'.`);
        }
        const safePayload = payload === undefined ? {} : payload;
        if (!safePayload || typeof safePayload !== "object" || Array.isArray(safePayload)) {
            throw new Error("Debugger action payload must be an object.");
        }
        const debuggerInstance = session.debuggerInstance;
        if (action === "toggleBreakpoint") {
            if (!Number.isInteger(safePayload.operationIndex)) {
                throw new Error("Breakpoint operation index must be an integer.");
            }
            const breakpointAdded = debuggerInstance.toggleBreakpoint(safePayload.operationIndex);
            return { breakpointAdded, breakpoints: this.breakpoints(debuggerInstance), snapshot: debuggerInstance.snapshot() };
        }
        if (action === "goToStep") {
            if (!Number.isInteger(safePayload.step)) {
                throw new Error("Timeline step must be an integer.");
            }
            return { snapshot: await debuggerInstance.goToStep(safePayload.step) };
        }
        if (action === "snapshot") {
            return { breakpoints: this.breakpoints(debuggerInstance), snapshot: debuggerInstance.snapshot() };
        }
        const result = await debuggerInstance[action]();
        return { snapshot: result ?? debuggerInstance.snapshot() };
    }

    delete(ownerId) {
        const session = this.sessions.get(ownerId);
        if (!session)
            return;
        void session.debuggerInstance.stop();
        this.sessions.delete(ownerId);
    }

    breakpoints(debuggerInstance) {
        return Array.from({ length: debuggerInstance.totalSteps }, (_, index) => index)
            .filter((index) => debuggerInstance.hasBreakpoint(index));
    }
}
exports.DebuggerService = DebuggerService;
