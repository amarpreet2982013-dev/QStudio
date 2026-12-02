"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.QuantumDebugger = void 0;
const StateVectorSimulator_1 = require("./StateVectorSimulator");

const VALID_STATES = new Set(["idle", "running", "paused", "completed", "stopped", "error"]);

class QuantumDebugger {
    program;
    simulator;
    options;
    cursor = 0;
    breakpoints = new Set();
    snapshots = new Map();
    status = "idle";
    lastError = null;
    skipBreakpointAtCursor = false;
    runPromise = null;
    initialSnapshot;

    constructor(program, simulator = new StateVectorSimulator_1.StateVectorSimulator(), options = {}) {
        this.assertProgram(program);
        this.program = program;
        this.simulator = simulator;
        this.options = options;
        if (program.operations.some((operation) => operation.classicalTarget !== undefined || operation.condition !== undefined)) {
            throw new Error("The step debugger does not yet support dynamic-circuit trajectories. Use simulation output for per-shot measurement records.");
        }
        this.options = { ...options, replaySeed: options.replaySeed ?? 0 };
        this.initialize();
    }

    get currentStep() { return this.cursor; }
    get programCounter() { return this.cursor; }
    get totalSteps() { return this.program.operations.length; }
    get executionStatus() { return this.status; }
    get currentInstruction() { return this.program.operations[this.cursor] ?? null; }
    get currentLocation() { return this.locationFor(this.currentInstruction, this.cursor); }

    loadProgram(program) {
        if (this.status === "running")
            throw new Error("Stop or pause the debugger before loading another program.");
        this.assertProgram(program);
        this.program = program;
        this.breakpoints.clear();
        this.initialize();
        return this.publicSnapshot(this.initialSnapshot);
    }

    initialize() {
        if (this.options.replaySeed !== undefined)
            this.simulator.setSeed(this.options.replaySeed);
        this.simulator.initialize(this.program.qubits);
        this.cursor = 0;
        this.status = "idle";
        this.lastError = null;
        this.skipBreakpointAtCursor = false;
        this.snapshots.clear();
        this.initialSnapshot = this.captureSnapshot();
        this.snapshots.set(0, this.initialSnapshot);
    }

    reset() {
        if (this.status === "running")
            throw new Error("Stop or pause the debugger before resetting it.");
        this.initialize();
        return this.publicSnapshot(this.initialSnapshot);
    }

    async goToStep(step) {
        if (!Number.isInteger(step) || step < 0 || step > this.totalSteps) {
            throw new Error("Execution step is outside the compiled program.");
        }
        if (this.status === "running")
            throw new Error("Pause the debugger before changing the execution step.");
        this.initialize();
        while (this.cursor < step) {
            await this.executeOne();
        }
        this.status = this.cursor === this.totalSteps ? "completed" : "paused";
        return this.snapshot();
    }

    addBreakpoint(operationIndex) {
        this.assertOperation(operationIndex);
        this.breakpoints.add(operationIndex);
    }

    addSourceBreakpoint(line) {
        if (!Number.isInteger(line) || line < 1)
            throw new Error("Source-line breakpoint must use a positive line number.");
        const operationIndex = this.program.operations.findIndex((operation) => this.sourceLineFor(operation) === line);
        if (operationIndex < 0)
            throw new Error(`No instruction maps to source line ${line}; use an instruction breakpoint instead.`);
        this.breakpoints.add(operationIndex);
        return operationIndex;
    }

    removeBreakpoint(operationIndex) {
        this.breakpoints.delete(operationIndex);
        if (this.cursor === operationIndex)
            this.skipBreakpointAtCursor = false;
    }

    toggleBreakpoint(operationIndex) {
        if (this.breakpoints.has(operationIndex)) {
            this.removeBreakpoint(operationIndex);
            return false;
        }
        this.addBreakpoint(operationIndex);
        return true;
    }

    hasBreakpoint(operationIndex) { return this.breakpoints.has(operationIndex); }

    async stepForward() {
        this.assertCanStep();
        if (this.cursor >= this.totalSteps) {
            this.status = "completed";
            return this.snapshot();
        }
        this.status = "running";
        this.skipBreakpointAtCursor = false;
        try {
            await this.executeOne();
            this.status = this.cursor === this.totalSteps ? "completed" : "paused";
            return this.snapshot();
        }
        catch (error) {
            this.fail(error);
            throw error;
        }
    }

    async stepBack() {
        if (this.status === "running")
            throw new Error("Pause the debugger before stepping backward.");
        if (this.cursor === 0)
            return this.snapshot();
        this.cursor--;
        const saved = this.snapshots.get(this.cursor);
        if (!saved)
            throw new Error(`No debugger snapshot is available for step ${this.cursor}.`);
        this.simulator.restoreExecutionState(saved.simulatorState);
        this.status = "paused";
        this.lastError = null;
        this.skipBreakpointAtCursor = false;
        return this.snapshot();
    }

    async run() {
        if (this.status !== "idle")
            throw new Error(`Run is only valid from idle state (current state: ${this.status}).`);
        return this.startRun(false);
    }

    async resume() {
        if (this.status !== "paused")
            throw new Error(`Resume is only valid from paused state (current state: ${this.status}).`);
        return this.startRun(this.breakpoints.has(this.cursor));
    }

    async continue() {
        if (this.status === "idle")
            return this.run();
        return this.resume();
    }

    startRun(skipCurrentBreakpoint) {
        this.status = "running";
        this.skipBreakpointAtCursor = skipCurrentBreakpoint;
        if (!this.runPromise) {
            this.runPromise = this.runLoop().finally(() => {
                this.runPromise = null;
            });
        }
        return this.runPromise;
    }

    async runLoop() {
        try {
            while (this.status === "running") {
                if (this.cursor >= this.totalSteps) {
                    this.status = "completed";
                    break;
                }
                if (this.breakpoints.has(this.cursor) && !this.skipBreakpointAtCursor) {
                    this.status = "paused";
                    break;
                }
                this.skipBreakpointAtCursor = false;
                await this.executeOne();
                await new Promise((resolve) => setTimeout(resolve, 0));
            }
            return this.snapshot();
        }
        catch (error) {
            this.fail(error);
            throw error;
        }
    }

    async pause() {
        if (this.status !== "running")
            throw new Error(`Pause is only valid while running (current state: ${this.status}).`);
        this.status = "paused";
        return this.snapshot();
    }

    async stop() {
        if (this.status === "running" || this.status === "paused" || this.status === "idle") {
            this.status = "stopped";
            this.skipBreakpointAtCursor = false;
        }
        return this.snapshot();
    }

    isPaused() { return this.status === "paused"; }
    isRunning() { return this.status === "running"; }
    isValidState() { return VALID_STATES.has(this.status); }

    inspectCircuit() {
        return {
            qubits: this.program.qubits,
            operations: this.program.operations.slice(0, this.cursor),
            currentOperationIndex: this.cursor < this.totalSteps ? this.cursor : null,
        };
    }

    async inspectRegisters() { return this.snapshot().state.registers; }
    async inspectProbabilities() { return this.snapshot().state.probabilities; }

    snapshot() {
        const cached = this.snapshots.get(this.cursor);
        if (cached)
            return this.publicSnapshot(cached);
        const captured = this.captureSnapshot();
        this.snapshots.set(this.cursor, captured);
        return this.publicSnapshot(captured);
    }

    getTimeline() {
        return Array.from(this.snapshots.values(), (snapshot) => this.publicSnapshot(snapshot));
    }

    captureSnapshot() {
        const simulatorState = this.simulator.captureExecutionState(1);
        const operation = this.program.operations[this.cursor - 1] ?? null;
        const nextOperation = this.program.operations[this.cursor] ?? null;
        return {
            step: this.cursor,
            programCounter: this.cursor,
            operation,
            currentInstruction: nextOperation,
            currentLocation: this.locationFor(nextOperation, this.cursor),
            status: this.status,
            error: this.lastError,
            state: simulatorState.result,
            simulatorState: simulatorState.checkpoint,
        };
    }

    publicSnapshot(snapshot) {
        const { simulatorState, ...publicData } = snapshot;
        return structuredClone({ ...publicData, status: this.status, error: this.lastError });
    }

    locationFor(operation, index) {
        if (!operation)
            return null;
        const line = this.sourceLineFor(operation);
        if (line !== null) {
            return { kind: "source", line, column: operation.source.column ?? 1, operationIndex: index };
        }
        return { kind: "instruction", operationIndex: index };
    }

    sourceLineFor(operation) {
        const source = operation?.source;
        return source &&
            Number.isInteger(source.line) &&
            Number.isInteger(source.start) &&
            Number.isInteger(source.end) &&
            source.end > source.start
            ? source.line
            : null;
    }

    async executeOne() {
        const operation = this.program.operations[this.cursor];
        if (!operation)
            throw new Error(`No instruction exists at program counter ${this.cursor}.`);
        const previousCursor = this.cursor;
        const before = this.simulator.captureExecutionState(0).checkpoint;
        try {
            this.simulator.apply(operation);
            this.cursor++;
            const captured = this.captureSnapshot();
            this.snapshots.set(this.cursor, captured);
        }
        catch (error) {
            this.simulator.restoreExecutionState(before);
            this.cursor = previousCursor;
            throw error;
        }
    }

    assertCanStep() {
        if (this.status !== "idle" && this.status !== "paused")
            throw new Error(`Step Forward is not valid from ${this.status} state.`);
    }

    fail(error) {
        this.status = "error";
        this.lastError = error instanceof Error ? error.message : String(error);
    }

    assertOperation(index) {
        if (!Number.isInteger(index) || index < 0 || index >= this.totalSteps)
            throw new Error("Breakpoint is outside the compiled circuit.");
    }

    assertProgram(program) {
        if (!program || !Number.isInteger(program.qubits) || !Array.isArray(program.operations)) {
            throw new Error("Debugger requires a compiled program with qubits and operations.");
        }
        if (program.operations.some((operation) => operation.classicalTarget !== undefined || operation.condition !== undefined)) {
            throw new Error("The step debugger does not yet support dynamic-circuit trajectories. Use simulation output for per-shot measurement records.");
        }
    }
}
exports.QuantumDebugger = QuantumDebugger;
