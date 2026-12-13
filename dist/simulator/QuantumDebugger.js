"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.QuantumDebugger = void 0;
const StateVectorSimulator_1 = require("./StateVectorSimulator");

const VALID_STATES = new Set(["idle", "running", "paused", "completed", "stopped", "error"]);
const MAX_DYNAMIC_CLASSICAL_BITS = 12;
const SUPPORTED_CONDITIONAL_OPCODES = new Set(["h", "x", "z"]);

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
    classicalBits = [];
    measurementHistory = [];
    executionHistory = [];
    lastMeasurement = null;
    isDynamicProgram = false;

    constructor(program, simulator = new StateVectorSimulator_1.StateVectorSimulator(), options = {}) {
        this.assertProgram(program);
        this.program = program;
        this.simulator = simulator;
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
        this.isDynamicProgram = this.program.operations.some((operation) => operation.opcode === "measure" ||
            operation.opcode === "reset" ||
            operation.classicalTarget !== undefined ||
            operation.condition !== undefined);
        const classicalCount = Number.isInteger(this.program.classicalBits) ? this.program.classicalBits : 0;
        this.classicalBits = Array.from({ length: classicalCount }, () => null);
        this.measurementHistory = [];
        this.executionHistory = [];
        this.lastMeasurement = null;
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
        this.classicalBits = [...saved.classicalBits];
        this.measurementHistory = saved.measurementHistory.map((entry) => ({ ...entry }));
        this.executionHistory = saved.executionHistory.map((entry) => ({ ...entry }));
        this.lastMeasurement = saved.lastMeasurement ? { ...saved.lastMeasurement } : null;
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
        const classicalBits = [...this.classicalBits];
        const measurementHistory = this.measurementHistory.map((entry) => ({ ...entry }));
        const executionHistory = this.executionHistory.map((entry) => ({ ...entry }));
        const lastMeasurement = this.lastMeasurement ? { ...this.lastMeasurement } : null;
        const state = {
            ...simulatorState.result,
            executionMode: this.isDynamicProgram ? "dynamic" : simulatorState.result.executionMode,
            classicalBits,
            ...(measurementHistory.length > 0
                ? {
                    measurementRecords: [{
                            shot: 0,
                            measurements: measurementHistory.map((entry) => ({ ...entry })),
                            classicalBits,
                        }],
                }
                : {}),
        };
        return {
            step: this.cursor,
            programCounter: this.cursor,
            operation,
            currentInstruction: nextOperation,
            currentLocation: this.locationFor(nextOperation, this.cursor),
            status: this.status,
            error: this.lastError,
            classicalBits,
            lastMeasurement,
            measurementHistory,
            executionHistory,
            state,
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
        const beforeClassicalBits = [...this.classicalBits];
        const beforeMeasurementHistory = this.measurementHistory.map((entry) => ({ ...entry }));
        const beforeExecutionHistory = this.executionHistory.map((entry) => ({ ...entry }));
        const beforeLastMeasurement = this.lastMeasurement ? { ...this.lastMeasurement } : null;
        try {
            let skipped = false;
            let outcome = null;
            if (operation.condition) {
                const observed = operation.condition.bits.map((bit) => this.classicalBits[bit]).join("");
                skipped = observed !== operation.condition.equals;
            }
            if (!skipped) {
                if (operation.opcode === "measure") {
                    const qubit = operation.targets[0];
                    const value = this.simulator.measureNow(qubit);
                    const classicalBit = operation.classicalTarget ?? null;
                    if (classicalBit !== null) {
                        this.classicalBits[classicalBit] = value;
                    }
                    const record = {
                        operationIndex: this.cursor,
                        qubit,
                        classicalBit,
                        value,
                    };
                    this.measurementHistory.push(record);
                    this.lastMeasurement = record;
                    outcome = value;
                }
                else {
                    this.simulator.apply(operation);
                }
            }
            this.executionHistory.push({
                step: this.cursor + 1,
                operationIndex: this.cursor,
                opcode: operation.opcode,
                targets: [...(operation.targets ?? [])],
                controls: [...(operation.controls ?? [])],
                classicalTarget: operation.classicalTarget ?? null,
                condition: operation.condition
                    ? { bits: [...operation.condition.bits], equals: operation.condition.equals }
                    : null,
                outcome,
                skipped,
            });
            this.cursor++;
            const captured = this.captureSnapshot();
            this.snapshots.set(this.cursor, captured);
        }
        catch (error) {
            this.simulator.restoreExecutionState(before);
            this.classicalBits = beforeClassicalBits;
            this.measurementHistory = beforeMeasurementHistory;
            this.executionHistory = beforeExecutionHistory;
            this.lastMeasurement = beforeLastMeasurement;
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
        const usesClassicalState = program.operations.some((operation) => operation.classicalTarget !== undefined || operation.condition !== undefined);
        if (usesClassicalState &&
            (!Number.isInteger(program.classicalBits) ||
                program.classicalBits < 1 ||
                program.classicalBits > MAX_DYNAMIC_CLASSICAL_BITS)) {
            throw new Error(`Dynamic circuits in the step debugger require 1–${MAX_DYNAMIC_CLASSICAL_BITS} allocated classical bits.`);
        }
        const writtenBits = new Set();
        for (const [operationIndex, operation] of program.operations.entries()) {
            if (!operation || typeof operation.opcode !== "string" || !Array.isArray(operation.targets)) {
                throw new Error(`Invalid operation at index ${operationIndex}.`);
            }
            const controls = operation.controls ?? [];
            if (operation.classicalTarget !== undefined) {
                if (operation.opcode !== "measure") {
                    throw new Error(`Operation ${operationIndex} assigns a classical bit but is not a measurement.`);
                }
                if (!Number.isInteger(operation.classicalTarget) ||
                    operation.classicalTarget < 0 ||
                    operation.classicalTarget >= program.classicalBits) {
                    throw new Error(`Measurement operation ${operationIndex} has an invalid classical destination.`);
                }
                writtenBits.add(operation.classicalTarget);
            }
            if (operation.opcode === "measure") {
                if (operation.targets.length !== 1 || controls.length !== 0) {
                    throw new Error(`Measurement operation ${operationIndex} must target exactly one qubit with no controls.`);
                }
                if (operation.condition !== undefined) {
                    throw new Error(`Measurement operation ${operationIndex} cannot be conditional in the step debugger.`);
                }
            }
            if (operation.opcode === "reset") {
                if (operation.targets.length !== 1 || controls.length !== 0) {
                    throw new Error(`Reset operation ${operationIndex} must target exactly one qubit with no controls.`);
                }
            }
            if (operation.condition !== undefined) {
                if (typeof operation.condition !== "object" ||
                    operation.condition === null ||
                    Array.isArray(operation.condition)) {
                    throw new Error(`Conditional operation ${operationIndex} has an invalid condition.`);
                }
                if (!SUPPORTED_CONDITIONAL_OPCODES.has(operation.opcode)) {
                    throw new Error(`Conditional '${operation.opcode}' is unsupported in the step debugger; conditional H, X, and Z are supported.`);
                }
                if (operation.targets.length !== 1 || controls.length !== 0) {
                    throw new Error(`Conditional ${operation.opcode.toUpperCase()} must target exactly one qubit with no controls.`);
                }
                const { bits, equals } = operation.condition;
                if (!Array.isArray(bits) ||
                    bits.length === 0 ||
                    bits.length > MAX_DYNAMIC_CLASSICAL_BITS ||
                    new Set(bits).size !== bits.length ||
                    bits.some((bit) => !Number.isInteger(bit) || bit < 0 || bit >= program.classicalBits)) {
                    throw new Error(`Conditional operation ${operationIndex} has invalid classical-bit references.`);
                }
                if (typeof equals !== "string" || !new RegExp(`^[01]{${bits.length}}$`).test(equals)) {
                    throw new Error(`Conditional operation ${operationIndex} requires an expected bit string of length ${bits.length}.`);
                }
                const unwritten = bits.find((bit) => !writtenBits.has(bit));
                if (unwritten !== undefined) {
                    throw new Error(`Conditional operation ${operationIndex} reads classical bit ${unwritten} before it is measured.`);
                }
            }
        }
    }
}
exports.QuantumDebugger = QuantumDebugger;
