"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OpenQasm3Parser = void 0;
const CircuitGenerator_1 = require("../../compiler/CircuitGenerator");
const OpenQasmGenerator_1 = require("../../compiler/OpenQasmGenerator");
const AngleExpression_1 = require("../AngleExpression");
const OQ3_KEYWORDS = new Set([
    "OPENQASM",
    "include",
    "qubit",
    "bit",
    "qreg",
    "creg",
    "gate",
    "measure",
    "reset",
    "barrier",
    "if",
    "else",
    "for",
    "in",
    "int",
]);
const CONDITIONAL_GATE_OPCODES = new Set(["h", "x", "z"]);
const GATE_OPCODES = {
    h: "h",
    x: "x",
    y: "y",
    z: "z",
    s: "s",
    t: "t",
    cx: "cx",
    cnot: "cx",
    cz: "cz",
    rx: "rx",
    ry: "ry",
    rz: "rz",
    u1: "u1",
    u3: "u3",
    swap: "swap",
};
const GATE_PARAM_COUNTS = {
    rx: 1,
    ry: 1,
    rz: 1,
    u1: 1,
    u3: 3,
};
const MAX_GATE_EXPANSION_DEPTH = 32;
const MAX_FOR_LOOP_DEPTH = 16;
const MAX_EXPANDED_OPERATIONS = 10_000;
class OpenQasm3Parser {
    cursor = 0;
    diagnostics = [];
    tokenize(source) {
        const tokens = [];
        let position = 0;
        let line = 1;
        let column = 1;
        const push = (kind, value, start, startLine, startColumn) => {
            tokens.push({
                kind,
                value,
                start,
                end: position,
                line: startLine,
                column: startColumn,
            });
        };
        const advance = () => {
            const char = source[position++] ?? "";
            if (char === "\n") {
                line++;
                column = 1;
            }
            else {
                column++;
            }
            return char;
        };
        while (position < source.length) {
            const char = source[position];
            if (/\s/.test(char)) {
                advance();
                continue;
            }
            const start = position;
            const startLine = line;
            const startColumn = column;
            // Line comment
            if (char === "/" && source[position + 1] === "/") {
                let value = "";
                while (position < source.length && source[position] !== "\n") {
                    value += advance();
                }
                push("comment", value, start, startLine, startColumn);
                continue;
            }
            // Block comment
            if (char === "/" && source[position + 1] === "*") {
                let value = advance() + advance();
                while (position < source.length && !(source[position] === "*" && source[position + 1] === "/")) {
                    value += advance();
                }
                if (position < source.length) {
                    value += advance() + advance();
                }
                push("comment", value, start, startLine, startColumn);
                continue;
            }
            // Arrow ->
            if (char === "-" && source[position + 1] === ">") {
                advance();
                advance();
                push("symbol", "->", start, startLine, startColumn);
                continue;
            }
            // Equality == and !=
            if ((char === "=" || char === "!") && source[position + 1] === "=") {
                const op = advance() + advance();
                push("symbol", op, start, startLine, startColumn);
                continue;
            }
            // Identifier / Keyword
            if (/[A-Za-z_]/.test(char)) {
                let value = "";
                while (/[A-Za-z0-9_]/.test(source[position] ?? "")) {
                    value += advance();
                }
                push(OQ3_KEYWORDS.has(value) ? "keyword" : "identifier", value, start, startLine, startColumn);
                continue;
            }
            // Numbers
            if (/\d/.test(char)) {
                let value = "";
                while (/\d/.test(source[position] ?? "")) {
                    value += advance();
                }
                if (source[position] === "." && /\d/.test(source[position + 1] ?? "")) {
                    value += advance();
                    while (/\d/.test(source[position] ?? "")) {
                        value += advance();
                    }
                }
                push("number", value, start, startLine, startColumn);
                continue;
            }
            // Strings (e.g. "stdgates.inc")
            if (char === '"' || char === "'") {
                const quote = char;
                let value = advance();
                while (position < source.length && source[position] !== quote) {
                    value += advance();
                }
                if (source[position] === quote) {
                    value += advance();
                }
                push("string", value, start, startLine, startColumn);
                continue;
            }
            // Single-character symbols
            advance();
            push("symbol", char, start, startLine, startColumn);
        }
        tokens.push({ kind: "eof", value: "", start: position, end: position, line, column });
        return tokens;
    }
    parse(source) {
        const tokens = this.tokenize(source);
        this.cursor = 0;
        this.diagnostics = [];
        const body = [];
        const symbols = new Map();
        const operations = [];
        const classicalOffsets = new Map();
        const writtenClassicalBits = new Set();
        const qubitOffsets = new Map();
        const customGates = new Map();
        this.activeLoopEnv = new Map();
        this.activeLoopContext = null;
        let totalQubits = 0;
        let totalClassicalBits = 0;
        const firstToken = tokens[0] ?? { start: 0, end: 0, line: 1, column: 1 };
        const lastToken = tokens[tokens.length - 1] ?? firstToken;
        while (!this.at(tokens, "eof")) {
            const current = this.peek(tokens);
            if (current.kind === "comment" || current.value === ";") {
                this.next(tokens);
                continue;
            }
            // Header: OPENQASM 3.0; / OPENQASM 3;
            if (current.value === "OPENQASM") {
                this.next(tokens);
                const versionToken = this.peek(tokens);
                if (versionToken.kind === "number" || versionToken.value.startsWith("3")) {
                    this.next(tokens);
                }
                else {
                    this.error(versionToken, `Expected OpenQASM version '3.0' or '3', got '${versionToken.value}'`);
                }
                this.consumeUntil(tokens, ";");
                continue;
            }
            // Include: include "stdgates.inc";
            if (current.value === "include") {
                this.next(tokens);
                this.consumeUntil(tokens, ";");
                continue;
            }
            // Qubit declaration: qubit[2] q; or qubit q;
            if (current.value === "qubit" || current.value === "qreg") {
                const start = this.next(tokens);
                let size = 1;
                if (this.at(tokens, "[")) {
                    this.next(tokens);
                    const sizeToken = this.expect(tokens, "number");
                    size = Number(sizeToken.value || "1");
                    this.expectValue(tokens, "]");
                }
                const nameToken = this.expect(tokens, "identifier");
                this.consumeUntil(tokens, ";");
                const nodeRange = this.range(start, this.previous(tokens));
                if (size < 1 || size > 12) {
                    this.diagnostics.push({
                        severity: "error",
                        message: "The local state-vector simulator supports 1–12 qubits.",
                        line: nodeRange.line,
                        column: nodeRange.column,
                        endLine: nodeRange.line,
                        endColumn: nodeRange.column + nameToken.value.length,
                        range: nodeRange,
                    });
                }
                if (symbols.has(nameToken.value)) {
                    this.diagnostics.push({
                        severity: "error",
                        message: `Duplicate declaration '${nameToken.value}'.`,
                        line: nodeRange.line,
                        column: nodeRange.column,
                        endLine: nodeRange.line,
                        endColumn: nodeRange.column + nameToken.value.length,
                        range: nodeRange,
                    });
                }
                else {
                    qubitOffsets.set(nameToken.value, totalQubits);
                    symbols.set(nameToken.value, { kind: "qubit", size, range: nodeRange, baseOffset: totalQubits, references: [] });
                    totalQubits += size;
                }
                const qNode = {
                    kind: "QubitDeclaration",
                    name: nameToken.value,
                    size,
                    range: nodeRange,
                };
                body.push(qNode);
                continue;
            }
            // Classical Bit declaration: bit[2] c; or bit c;
            if (current.value === "bit" || current.value === "creg") {
                const start = this.next(tokens);
                let size = 1;
                if (this.at(tokens, "[")) {
                    this.next(tokens);
                    const sizeToken = this.expect(tokens, "number");
                    size = Number(sizeToken.value || "1");
                    this.expectValue(tokens, "]");
                }
                const nameToken = this.expect(tokens, "identifier");
                this.consumeUntil(tokens, ";");
                const nodeRange = this.range(start, this.previous(tokens));
                symbols.set(nameToken.value, { kind: "variable", size, range: nodeRange, references: [] });
                classicalOffsets.set(nameToken.value, { offset: totalClassicalBits, size });
                totalClassicalBits += size;
                body.push({
                    kind: "Variable",
                    name: nameToken.value,
                    range: nodeRange,
                });
                continue;
            }
            // Measure assignment syntax: c[0] = measure q[0]; or c = measure q;
            if (current.kind === "identifier" && this.isMeasureAssignment(tokens)) {
                const start = this.next(tokens); // bit name
                const classicalTarget = this.consumeClassicalBitIndex(tokens, start, classicalOffsets);
                this.consumeUntil(tokens, "=");
                this.expectValue(tokens, "measure");
                const qRef = this.parseQubitRef(tokens, symbols);
                this.consumeUntil(tokens, ";");
                if (qRef) {
                    if (classicalTarget !== undefined)
                        writtenClassicalBits.add(classicalTarget);
                    const gateNode = {
                        kind: "Gate",
                        gate: "measure",
                        targets: [qRef],
                        controls: [],
                        ...(classicalTarget === undefined ? {} : { classicalTarget }),
                        range: this.range(start, this.previous(tokens)),
                    };
                    body.push(gateNode);
                    operations.push({
                        opcode: "measure",
                        targets: [qRef.index],
                        controls: [],
                        ...(classicalTarget === undefined ? {} : { classicalTarget }),
                        source: gateNode.range,
                    });
                }
                continue;
            }
            // Measure statement syntax: measure q[0] -> c[0]; or measure q[0];
            if (current.value === "measure") {
                const start = this.next(tokens);
                const qRef = this.parseQubitRef(tokens, symbols);
                let classicalTarget;
                if (this.at(tokens, "->")) {
                    this.next(tokens);
                    const bitName = this.peek(tokens);
                    if (bitName.kind === "identifier") {
                        this.next(tokens);
                        classicalTarget = this.consumeClassicalBitIndex(tokens, bitName, classicalOffsets);
                    }
                    else {
                        this.error(bitName, "Expected a classical-bit destination after '->'.");
                    }
                }
                this.consumeUntil(tokens, ";");
                if (qRef) {
                    if (classicalTarget !== undefined)
                        writtenClassicalBits.add(classicalTarget);
                    const gateNode = {
                        kind: "Gate",
                        gate: "measure",
                        targets: [qRef],
                        controls: [],
                        ...(classicalTarget === undefined ? {} : { classicalTarget }),
                        range: this.range(start, this.previous(tokens)),
                    };
                    body.push(gateNode);
                    operations.push({
                        opcode: "measure",
                        targets: [qRef.index],
                        controls: [],
                        ...(classicalTarget === undefined ? {} : { classicalTarget }),
                        source: gateNode.range,
                    });
                }
                continue;
            }
            // Reset statement: reset q[0];
            if (current.value === "reset") {
                const start = this.next(tokens);
                const qRef = this.parseQubitRef(tokens, symbols);
                this.consumeUntil(tokens, ";");
                if (qRef) {
                    const gateNode = {
                        kind: "Gate",
                        gate: "reset",
                        targets: [qRef],
                        controls: [],
                        range: this.range(start, this.previous(tokens)),
                    };
                    body.push(gateNode);
                    operations.push({
                        opcode: "reset",
                        targets: [qRef.index],
                        controls: [],
                        source: gateNode.range,
                    });
                }
                continue;
            }
            // Barrier statement: barrier q[0], q[1];
            if (current.value === "barrier") {
                this.next(tokens);
                this.consumeUntil(tokens, ";");
                continue;
            }
            // Conditional statement: if (c[0] == 1) { x q[1]; } or if (c == 2) x q[1];
            if (current.value === "if") {
                this.parseConditionalStatement(tokens, symbols, classicalOffsets, writtenClassicalBits, body, operations);
                continue;
            }
            if (current.value === "else") {
                this.error(current, "'else' branches are not yet supported in conditional execution.");
                this.next(tokens);
                if (this.at(tokens, "{"))
                    this.consumeUntil(tokens, "}");
                else
                    this.consumeUntil(tokens, ";");
                continue;
            }
            // For loop: for int i in [start:stop] { ... } or [start:stop:step]
            if (current.value === "for") {
                this.parseForStatement(tokens, {
                    symbols,
                    body,
                    operations,
                    classicalOffsets,
                    writtenClassicalBits,
                    customGates,
                }, 0);
                continue;
            }
            // Custom gate definition: gate name(params...) q0, q1 { ... }
            if (current.value === "gate") {
                this.parseCustomGateDefinition(tokens, customGates, body);
                continue;
            }
            // Quantum Gates: h, x, y, z, s, t, cx, cnot, cz, swap
            const gateLower = current.value.toLowerCase();
            if (GATE_OPCODES[gateLower]) {
                this.parseGateStatement(tokens, symbols, body, operations, undefined);
                continue;
            }
            // Custom gate call: mygate(expr...) q[0], q[1];
            if (current.kind === "identifier" && customGates.has(current.value)) {
                this.parseCustomGateCall(tokens, symbols, customGates, body, operations);
                continue;
            }
            // Syntax error fallback
            this.error(current, `Unexpected token or statement '${current.value}'`);
            this.next(tokens);
        }
        const ast = {
            kind: "Program",
            body,
            range: this.range(firstToken, lastToken),
        };
        const semantic = {
            symbols: symbols,
            diagnostics: this.diagnostics,
        };
        const ir = {
            qubits: Math.max(totalQubits, ...operations.flatMap((op) => [...op.targets, ...op.controls]).map((i) => i + 1)),
            ...(totalClassicalBits > 0 ? { classicalBits: totalClassicalBits } : {}),
            operations,
        };
        const circuitGen = new CircuitGenerator_1.CircuitGenerator();
        const qasmGen = new OpenQasmGenerator_1.OpenQasmGenerator();
        return {
            tokens,
            ast,
            semantic,
            ir,
            qasm: qasmGen.generate(ir),
            circuit: circuitGen.generate(ir),
            diagnostics: this.diagnostics,
        };
    }
    parseGateStatement(tokens, symbols, body, operations, condition) {
        const start = this.next(tokens);
        const gateLower = start.value.toLowerCase();
        const opcode = GATE_OPCODES[gateLower];
        if (condition && !CONDITIONAL_GATE_OPCODES.has(opcode)) {
            this.error(start, `Conditional '${gateLower}' is unsupported; conditional H, X, and Z are supported.`);
            this.consumeUntil(tokens, ";");
            return;
        }
        const expectedParams = GATE_PARAM_COUNTS[opcode] ?? 0;
        const params = [];
        if (this.at(tokens, "(")) {
            const openParen = this.next(tokens);
            const { slices, closed } = this.parseParameterSlices(tokens);
            if (!closed) {
                this.error(openParen, `Missing closing ')' in parameter list for '${gateLower}'.`);
            }
            else if (expectedParams === 0) {
                this.error(openParen, `Gate '${gateLower}' does not accept parameters.`);
            }
            else if (slices.length !== expectedParams) {
                this.error(openParen, `Gate '${gateLower}' expects ${expectedParams} parameter(s), received ${slices.length}.`);
            }
            else {
                for (const slice of slices) {
                    const evaluated = (0, AngleExpression_1.evaluateAngleTokens)(slice, { allowPiCall: false, allowBarePi: true, variables: this.activeLoopEnv });
                    if (!evaluated.ok) {
                        this.error(evaluated.token ?? openParen, evaluated.error);
                    }
                    else {
                        params.push(evaluated.value);
                    }
                }
            }
        }
        else if (expectedParams > 0) {
            this.error(start, `Gate '${gateLower}' requires ${expectedParams} parameter(s) in '(...)'.`);
        }
        const refs = [];
        while (!this.at(tokens, "eof") && !this.at(tokens, ";")) {
            if (this.peek(tokens).kind === "identifier") {
                const qRef = this.parseQubitRef(tokens, symbols);
                if (qRef)
                    refs.push(qRef);
            }
            else if (this.at(tokens, ",")) {
                this.next(tokens);
            }
            else {
                this.next(tokens);
            }
        }
        this.consumeUntil(tokens, ";");
        const nodeRange = this.range(start, this.previous(tokens));
        let targets = [];
        let controls = [];
        if (opcode === "cx" || opcode === "cz") {
            if (refs.length < 2) {
                this.diagnostics.push({
                    severity: "error",
                    message: `${gateLower.toUpperCase()} requires two qubits (control, target).`,
                    line: nodeRange.line,
                    column: nodeRange.column,
                    endLine: nodeRange.line,
                    endColumn: nodeRange.column + start.value.length,
                    range: nodeRange,
                });
            }
            controls = refs.slice(0, 1);
            targets = refs.slice(1, 2);
        }
        else if (opcode === "swap") {
            if (refs.length < 2) {
                this.diagnostics.push({
                    severity: "error",
                    message: "SWAP requires two target qubits.",
                    line: nodeRange.line,
                    column: nodeRange.column,
                    endLine: nodeRange.line,
                    endColumn: nodeRange.column + start.value.length,
                    range: nodeRange,
                });
            }
            targets = refs.slice(0, 2);
        }
        else {
            targets = refs.slice(0, 1);
        }
        const opSource = this.activeLoopContext
            ? { ...nodeRange, loopSource: this.activeLoopContext.loopSource, iteration: this.activeLoopContext.iteration }
            : nodeRange;
        const gateNode = {
            kind: "Gate",
            gate: gateLower,
            targets,
            controls,
            ...(params.length > 0 ? { params } : {}),
            ...(condition ? { condition } : {}),
            range: opSource,
        };
        body.push(gateNode);
        if (targets.length > 0 || controls.length > 0) {
            operations.push({
                opcode,
                targets: targets.map((t) => t.index),
                controls: controls.map((c) => c.index),
                ...(params.length > 0 ? { params } : {}),
                ...(condition ? { condition } : {}),
                source: opSource,
            });
        }
    }
    parseParameterSlices(tokens) {
        const slices = [[]];
        let depth = 1;
        while (!this.at(tokens, "eof") && !this.at(tokens, ";") && !this.at(tokens, "{") && depth > 0) {
            const tok = this.peek(tokens);
            if (tok.value === "(") {
                depth++;
                slices[slices.length - 1].push(this.next(tokens));
            }
            else if (tok.value === ")") {
                depth--;
                if (depth === 0) {
                    this.next(tokens);
                    break;
                }
                slices[slices.length - 1].push(this.next(tokens));
            }
            else if (tok.value === "," && depth === 1) {
                this.next(tokens);
                slices.push([]);
            }
            else {
                slices[slices.length - 1].push(this.next(tokens));
            }
        }
        return { slices, closed: depth === 0 };
    }
    parseCustomGateDefinition(tokens, customGates, body) {
        const start = this.next(tokens); // consume 'gate'
        const nameToken = this.expect(tokens, "identifier");
        const gateName = nameToken.value;
        const isDuplicate = customGates.has(gateName) || Boolean(GATE_OPCODES[gateName.toLowerCase()]);
        if (customGates.has(gateName)) {
            this.error(nameToken, `Duplicate custom gate definition '${gateName}'.`);
        }
        else if (GATE_OPCODES[gateName.toLowerCase()]) {
            this.error(nameToken, `Cannot redefine built-in gate '${gateName}'.`);
        }
        const paramNames = [];
        const paramSet = new Set();
        if (this.at(tokens, "(")) {
            const openParen = this.next(tokens);
            const { slices, closed } = this.parseParameterSlices(tokens);
            if (!closed) {
                this.error(openParen, `Missing closing ')' in formal parameter list for gate '${gateName}'.`);
            }
            else if (slices.length === 1 && slices[0].length === 0) {
                this.error(openParen, `Gate '${gateName}' has an empty parameter list '()'.`);
            }
            else {
                for (const slice of slices) {
                    if (slice.length !== 1 || slice[0].kind !== "identifier") {
                        this.error(slice[0] ?? openParen, `Expected formal parameter identifier in gate '${gateName}'.`);
                        continue;
                    }
                    const pName = slice[0].value;
                    if (paramSet.has(pName)) {
                        this.error(slice[0], `Duplicate formal parameter '${pName}' in gate '${gateName}'.`);
                    }
                    else {
                        paramSet.add(pName);
                        paramNames.push(pName);
                    }
                }
            }
        }
        const qubitParams = [];
        const qubitSet = new Set();
        while (!this.at(tokens, "eof") && !this.at(tokens, "{") && !this.at(tokens, ";")) {
            if (this.at(tokens, ",")) {
                this.next(tokens);
                continue;
            }
            const qTok = this.peek(tokens);
            if (qTok.kind !== "identifier") {
                this.error(qTok, `Expected formal qubit argument in gate '${gateName}', received '${qTok.value}'.`);
                this.next(tokens);
                continue;
            }
            this.next(tokens);
            if (qubitSet.has(qTok.value) || paramSet.has(qTok.value)) {
                this.error(qTok, `Duplicate or conflicting formal argument '${qTok.value}' in gate '${gateName}'.`);
            }
            else {
                qubitSet.add(qTok.value);
                qubitParams.push(qTok.value);
            }
        }
        if (qubitParams.length === 0) {
            this.error(nameToken, `Custom gate '${gateName}' must declare at least one formal qubit argument.`);
        }
        if (!this.at(tokens, "{")) {
            this.error(this.peek(tokens), `Expected '{' to open body of gate '${gateName}'.`);
            this.consumeUntil(tokens, ";");
            return;
        }
        this.next(tokens); // consume '{'
        const statements = [];
        let closedBody = false;
        while (!this.at(tokens, "eof")) {
            if (this.at(tokens, "}")) {
                this.next(tokens);
                closedBody = true;
                break;
            }
            if (this.at(tokens, ";") || this.at(tokens, "comment")) {
                this.next(tokens);
                continue;
            }
            const stmtStart = this.peek(tokens);
            if (stmtStart.value === "barrier") {
                this.next(tokens);
                this.consumeUntil(tokens, ";");
                continue;
            }
            const stmtName = stmtStart.value;
            const stmtLower = stmtName.toLowerCase();
            if (stmtName === gateName) {
                this.error(stmtStart, `Recursive gate definition '${gateName}' is not supported.`);
                this.consumeUntil(tokens, ";");
                continue;
            }
            const builtinOpcode = GATE_OPCODES[stmtLower];
            const nestedDef = customGates.get(stmtName);
            if (!builtinOpcode && !nestedDef) {
                if (OQ3_KEYWORDS.has(stmtName) || OQ3_KEYWORDS.has(stmtLower)) {
                    this.error(stmtStart, `Operation '${stmtName}' is not supported inside custom gate '${gateName}'.`);
                }
                else {
                    this.error(stmtStart, `Unknown gate '${stmtName}' in definition of '${gateName}'.`);
                }
                this.consumeUntil(tokens, ";");
                continue;
            }
            this.next(tokens); // consume gate name
            const expectedParamCount = builtinOpcode
                ? (GATE_PARAM_COUNTS[builtinOpcode] ?? 0)
                : nestedDef.paramNames.length;
            const paramSlices = [];
            if (this.at(tokens, "(")) {
                const openParen = this.next(tokens);
                const parsed = this.parseParameterSlices(tokens);
                if (!parsed.closed) {
                    this.error(openParen, `Missing closing ')' in parameter list for '${stmtName}'.`);
                }
                else if (expectedParamCount === 0) {
                    this.error(openParen, `Gate '${stmtName}' does not accept parameters.`);
                }
                else if (parsed.slices.length !== expectedParamCount) {
                    this.error(openParen, `Gate '${stmtName}' expects ${expectedParamCount} parameter(s), received ${parsed.slices.length}.`);
                }
                else {
                    const placeholderVars = new Map(paramNames.map((p) => [p, 1]));
                    for (const slice of parsed.slices) {
                        const check = (0, AngleExpression_1.evaluateAngleTokens)(slice, { allowPiCall: false, allowBarePi: true, variables: placeholderVars });
                        if (!check.ok) {
                            this.error(check.token ?? openParen, check.error);
                        }
                        else {
                            paramSlices.push(slice);
                        }
                    }
                }
            }
            else if (expectedParamCount > 0) {
                this.error(stmtStart, `Gate '${stmtName}' requires ${expectedParamCount} parameter(s) in '(...)'.`);
            }
            const qubitArgNames = [];
            while (!this.at(tokens, "eof") && !this.at(tokens, ";") && !this.at(tokens, "}")) {
                if (this.at(tokens, ",")) {
                    this.next(tokens);
                    continue;
                }
                const argTok = this.peek(tokens);
                if (argTok.kind !== "identifier") {
                    this.error(argTok, `Expected formal qubit argument for '${stmtName}', received '${argTok.value}'.`);
                    this.next(tokens);
                    continue;
                }
                this.next(tokens);
                if (this.at(tokens, "[")) {
                    this.error(argTok, `Indexed qubit register '${argTok.value}[...]' is not allowed in gate '${gateName}'; use formal qubit arguments.`);
                    this.consumeUntil(tokens, "]");
                }
                else if (!qubitSet.has(argTok.value)) {
                    this.error(argTok, `Unknown formal qubit argument '${argTok.value}' in gate '${gateName}'.`);
                }
                else {
                    qubitArgNames.push(argTok.value);
                }
            }
            if (this.at(tokens, ";")) {
                this.next(tokens);
            }
            else {
                this.error(this.peek(tokens), `Expected ';' after statement '${stmtName}' in gate '${gateName}'.`);
            }
            const expectedQubitCount = builtinOpcode
                ? (builtinOpcode === "cx" || builtinOpcode === "cz" || builtinOpcode === "swap" ? 2 : 1)
                : nestedDef.qubitParams.length;
            if (qubitArgNames.length !== expectedQubitCount) {
                this.error(stmtStart, `Gate '${stmtName}' expects ${expectedQubitCount} qubit argument(s), received ${qubitArgNames.length}.`);
            }
            statements.push({
                name: stmtName,
                builtinOpcode,
                paramSlices,
                qubitArgNames,
                source: this.range(stmtStart, this.previous(tokens)),
            });
        }
        if (!closedBody) {
            this.error(start, `Unterminated gate body for '${gateName}'.`);
        }
        const defRange = this.range(start, this.previous(tokens));
        body.push({ kind: "GateDefinition", name: gateName, paramNames, qubitParams, range: defRange });
        if (!isDuplicate) {
            customGates.set(gateName, { name: gateName, paramNames, qubitParams, statements, range: defRange });
        }
    }
    parseCustomGateCall(tokens, symbols, customGates, body, operations) {
        const start = this.next(tokens);
        const def = customGates.get(start.value);
        const actualParams = [];
        if (this.at(tokens, "(")) {
            const openParen = this.next(tokens);
            const { slices, closed } = this.parseParameterSlices(tokens);
            if (!closed) {
                this.error(openParen, `Missing closing ')' in parameter list for '${def.name}'.`);
            }
            else if (def.paramNames.length === 0) {
                this.error(openParen, `Gate '${def.name}' does not accept parameters.`);
            }
            else if (slices.length !== def.paramNames.length) {
                this.error(openParen, `Gate '${def.name}' expects ${def.paramNames.length} parameter(s), received ${slices.length}.`);
            }
            else {
                for (const slice of slices) {
                    const evaluated = (0, AngleExpression_1.evaluateAngleTokens)(slice, { allowPiCall: false, allowBarePi: true, variables: this.activeLoopEnv });
                    if (!evaluated.ok) {
                        this.error(evaluated.token ?? openParen, evaluated.error);
                    }
                    else {
                        actualParams.push(evaluated.value);
                    }
                }
            }
        }
        else if (def.paramNames.length > 0) {
            this.error(start, `Gate '${def.name}' requires ${def.paramNames.length} parameter(s) in '(...)'.`);
        }
        const refs = [];
        while (!this.at(tokens, "eof") && !this.at(tokens, ";")) {
            if (this.peek(tokens).kind === "identifier") {
                const qRef = this.parseQubitRef(tokens, symbols);
                if (qRef)
                    refs.push(qRef);
            }
            else if (this.at(tokens, ",")) {
                this.next(tokens);
            }
            else {
                this.next(tokens);
            }
        }
        this.consumeUntil(tokens, ";");
        const baseRange = this.range(start, this.previous(tokens));
        const callRange = this.activeLoopContext
            ? { ...baseRange, loopSource: this.activeLoopContext.loopSource, iteration: this.activeLoopContext.iteration }
            : baseRange;
        if (refs.length !== def.qubitParams.length) {
            this.error(start, `Gate '${def.name}' expects ${def.qubitParams.length} qubit argument(s), received ${refs.length}.`);
            return;
        }
        if (actualParams.length !== def.paramNames.length) {
            return;
        }
        this.expandCustomGateCall(def, actualParams, refs.map((r) => r.index), callRange, customGates, body, operations, 1, new Set(), start);
    }
    expandCustomGateCall(def, actualParams, actualQubitIndices, callRange, customGates, body, operations, depth, expansionStack, errorToken) {
        if (expansionStack.has(def.name)) {
            this.error(errorToken, `Recursive gate definition '${def.name}' is not supported.`);
            return;
        }
        if (depth > MAX_GATE_EXPANSION_DEPTH) {
            this.error(errorToken, `Custom gate expansion exceeded maximum nesting depth (${MAX_GATE_EXPANSION_DEPTH}).`);
            return;
        }
        const paramEnv = new Map(def.paramNames.map((name, idx) => [name, actualParams[idx]]));
        const qubitEnv = new Map(def.qubitParams.map((name, idx) => [name, actualQubitIndices[idx]]));
        expansionStack.add(def.name);
        try {
            for (const stmt of def.statements) {
                if (operations.length >= MAX_EXPANDED_OPERATIONS) {
                    this.error(errorToken, `Custom gate expansion exceeded maximum operation limit (${MAX_EXPANDED_OPERATIONS}).`);
                    return;
                }
                const evaluatedParams = [];
                for (const slice of stmt.paramSlices) {
                    const evaluated = (0, AngleExpression_1.evaluateAngleTokens)(slice, { allowPiCall: false, allowBarePi: true, variables: paramEnv });
                    if (!evaluated.ok) {
                        this.error(evaluated.token ?? errorToken, evaluated.error);
                        return;
                    }
                    evaluatedParams.push(evaluated.value);
                }
                const mappedQubits = stmt.qubitArgNames.map((argName) => qubitEnv.get(argName));
                if (stmt.builtinOpcode) {
                    const opcode = stmt.builtinOpcode;
                    let controls = [];
                    let targets = mappedQubits;
                    if (opcode === "cx" || opcode === "cz") {
                        controls = mappedQubits.slice(0, 1);
                        targets = mappedQubits.slice(1, 2);
                    }
                    else if (opcode === "swap") {
                        targets = mappedQubits.slice(0, 2);
                    }
                    else {
                        targets = mappedQubits.slice(0, 1);
                    }
                    const source = { ...callRange, definitionSource: stmt.source };
                    body.push({
                        kind: "Gate",
                        gate: opcode,
                        targets: targets.map((index) => ({ name: "q", index, range: source })),
                        controls: controls.map((index) => ({ name: "q", index, range: source })),
                        ...(evaluatedParams.length > 0 ? { params: evaluatedParams } : {}),
                        range: source,
                    });
                    operations.push({
                        opcode,
                        targets,
                        controls,
                        ...(evaluatedParams.length > 0 ? { params: evaluatedParams } : {}),
                        source,
                    });
                }
                else {
                    const nestedDef = customGates.get(stmt.name);
                    if (!nestedDef) {
                        this.error(errorToken, `Unknown gate '${stmt.name}' during expansion of '${def.name}'.`);
                        return;
                    }
                    this.expandCustomGateCall(nestedDef, evaluatedParams, mappedQubits, callRange, customGates, body, operations, depth + 1, expansionStack, errorToken);
                }
            }
        }
        finally {
            expansionStack.delete(def.name);
        }
    }
    parseForStatement(tokens, state, loopDepth) {
        const startTok = this.next(tokens); // consume 'for'
        if (this.at(tokens, "int")) {
            this.next(tokens);
        }
        else if (this.peek(tokens).kind === "identifier" && this.peekAhead(tokens, 1).kind === "identifier") {
            const typeTok = this.next(tokens);
            this.error(typeTok, `Unsupported loop variable type '${typeTok.value}'; only 'int' is supported.`);
        }
        const varTok = this.expect(tokens, "identifier");
        const loopVar = varTok.value;
        if (state.symbols.has(loopVar) || this.activeLoopEnv.has(loopVar)) {
            this.error(varTok, `Loop variable '${loopVar}' conflicts with an existing declaration.`);
        }
        this.expectValue(tokens, "in");
        if (!this.at(tokens, "[")) {
            this.error(this.peek(tokens), "Expected '[' for static 'for' loop range (e.g. [0:2]).");
            this.consumeUntil(tokens, "{");
            this.consumeUntil(tokens, "}");
            return;
        }
        const rangeOpen = this.next(tokens);
        const rangeSlices = [[]];
        let bracketDepth = 1;
        while (!this.at(tokens, "eof") && !this.at(tokens, "{") && !this.at(tokens, ";") && bracketDepth > 0) {
            const tok = this.peek(tokens);
            if (tok.value === "[") {
                bracketDepth++;
                rangeSlices[rangeSlices.length - 1].push(this.next(tokens));
            }
            else if (tok.value === "]") {
                bracketDepth--;
                if (bracketDepth === 0) {
                    this.next(tokens);
                    break;
                }
                rangeSlices[rangeSlices.length - 1].push(this.next(tokens));
            }
            else if (tok.value === ":" && bracketDepth === 1) {
                this.next(tokens);
                rangeSlices.push([]);
            }
            else {
                rangeSlices[rangeSlices.length - 1].push(this.next(tokens));
            }
        }
        if (bracketDepth !== 0 || (rangeSlices.length !== 2 && rangeSlices.length !== 3)) {
            this.error(rangeOpen, "Malformed 'for' loop range; expected [start:stop] or [start:stop:step].");
        }
        const evalInt = (slice, label) => {
            const res = (0, AngleExpression_1.evaluateAngleTokens)(slice ?? [], { allowPiCall: false, allowBarePi: false, variables: this.activeLoopEnv });
            if (!res.ok) {
                this.error(res.token ?? rangeOpen, `Invalid ${label} in 'for' loop range: ${res.error}`);
                return null;
            }
            if (!Number.isInteger(res.value)) {
                this.error(slice?.[0] ?? rangeOpen, `For-loop ${label} must evaluate to an integer.`);
                return null;
            }
            return res.value;
        };
        const rangeStart = rangeSlices.length >= 2 ? evalInt(rangeSlices[0], "start") : null;
        const rangeStop = rangeSlices.length >= 2 ? evalInt(rangeSlices[1], "stop") : null;
        const rangeStep = rangeSlices.length === 3 ? evalInt(rangeSlices[2], "step") : 1;
        if (rangeStep === 0) {
            this.error(rangeOpen, "For-loop step cannot be zero.");
        }
        if (!this.at(tokens, "{")) {
            this.error(this.peek(tokens), "Expected '{' to open 'for' loop body.");
            this.consumeUntil(tokens, ";");
            return;
        }
        this.next(tokens); // consume '{'
        const bodyStartCursor = this.cursor;
        let braceDepth = 1;
        while (!this.at(tokens, "eof") && braceDepth > 0) {
            const tok = this.peek(tokens);
            if (tok.value === "{")
                braceDepth++;
            else if (tok.value === "}")
                braceDepth--;
            this.next(tokens);
        }
        if (braceDepth !== 0) {
            this.error(startTok, "Unterminated 'for' loop body.");
            return;
        }
        const afterCloseBraceCursor = this.cursor;
        const bodyEndCursor = afterCloseBraceCursor - 1;
        const loopSource = this.range(startTok, this.previous(tokens));
        if (loopDepth + 1 > MAX_FOR_LOOP_DEPTH) {
            this.error(startTok, `For-loop nesting exceeded maximum depth (${MAX_FOR_LOOP_DEPTH}).`);
            this.cursor = afterCloseBraceCursor;
            return;
        }
        if (rangeStart === null || rangeStop === null || rangeStep === null || rangeStep === 0) {
            this.cursor = afterCloseBraceCursor;
            return;
        }
        const iterationCount = rangeStep > 0
            ? (rangeStart <= rangeStop ? Math.floor((rangeStop - rangeStart) / rangeStep) + 1 : 0)
            : (rangeStart >= rangeStop ? Math.floor((rangeStart - rangeStop) / -rangeStep) + 1 : 0);
        if (state.operations.length + iterationCount > MAX_EXPANDED_OPERATIONS) {
            this.error(startTok, `For-loop expansion exceeded maximum operation limit (${MAX_EXPANDED_OPERATIONS}).`);
            this.cursor = afterCloseBraceCursor;
            return;
        }
        const previousEnv = this.activeLoopEnv;
        const previousContext = this.activeLoopContext;
        try {
            for (let val = rangeStart; rangeStep > 0 ? val <= rangeStop : val >= rangeStop; val += rangeStep) {
                if (state.operations.length >= MAX_EXPANDED_OPERATIONS) {
                    this.error(startTok, `For-loop expansion exceeded maximum operation limit (${MAX_EXPANDED_OPERATIONS}).`);
                    break;
                }
                const iterEnv = new Map(previousEnv);
                iterEnv.set(loopVar, val);
                this.activeLoopEnv = iterEnv;
                this.activeLoopContext = { loopSource, iteration: { variable: loopVar, value: val } };
                this.cursor = bodyStartCursor;
                while (this.cursor < bodyEndCursor) {
                    this.parseLoopBodyStatement(tokens, state, loopDepth + 1);
                }
            }
        }
        finally {
            this.activeLoopEnv = previousEnv;
            this.activeLoopContext = previousContext;
            this.cursor = afterCloseBraceCursor;
        }
    }
    parseLoopBodyStatement(tokens, state, loopDepth) {
        const current = this.peek(tokens);
        if (current.kind === "comment" || current.value === ";") {
            this.next(tokens);
            return;
        }
        if (current.value === "for") {
            this.parseForStatement(tokens, state, loopDepth);
            return;
        }
        if (current.value === "barrier") {
            this.next(tokens);
            this.consumeUntil(tokens, ";");
            return;
        }
        if (current.value === "reset") {
            const start = this.next(tokens);
            const qRef = this.parseQubitRef(tokens, state.symbols);
            this.consumeUntil(tokens, ";");
            if (qRef) {
                const baseRange = this.range(start, this.previous(tokens));
                const source = this.activeLoopContext
                    ? { ...baseRange, loopSource: this.activeLoopContext.loopSource, iteration: this.activeLoopContext.iteration }
                    : baseRange;
                state.body.push({ kind: "Gate", gate: "reset", targets: [qRef], controls: [], range: source });
                state.operations.push({ opcode: "reset", targets: [qRef.index], controls: [], source });
            }
            return;
        }
        if (current.value === "measure") {
            const start = this.next(tokens);
            const qRef = this.parseQubitRef(tokens, state.symbols);
            let classicalTarget;
            if (this.at(tokens, "->")) {
                this.next(tokens);
                const bitName = this.peek(tokens);
                if (bitName.kind === "identifier") {
                    this.next(tokens);
                    classicalTarget = this.consumeClassicalBitIndex(tokens, bitName, state.classicalOffsets);
                }
                else {
                    this.error(bitName, "Expected a classical-bit destination after '->'.");
                }
            }
            this.consumeUntil(tokens, ";");
            if (qRef) {
                if (classicalTarget !== undefined)
                    state.writtenClassicalBits.add(classicalTarget);
                const baseRange = this.range(start, this.previous(tokens));
                const source = this.activeLoopContext
                    ? { ...baseRange, loopSource: this.activeLoopContext.loopSource, iteration: this.activeLoopContext.iteration }
                    : baseRange;
                state.body.push({
                    kind: "Gate",
                    gate: "measure",
                    targets: [qRef],
                    controls: [],
                    ...(classicalTarget === undefined ? {} : { classicalTarget }),
                    range: source,
                });
                state.operations.push({
                    opcode: "measure",
                    targets: [qRef.index],
                    controls: [],
                    ...(classicalTarget === undefined ? {} : { classicalTarget }),
                    source,
                });
            }
            return;
        }
        if (current.value === "if") {
            this.parseConditionalStatement(tokens, state.symbols, state.classicalOffsets, state.writtenClassicalBits, state.body, state.operations);
            return;
        }
        const gateLower = current.value.toLowerCase();
        if (GATE_OPCODES[gateLower]) {
            this.parseGateStatement(tokens, state.symbols, state.body, state.operations, undefined);
            return;
        }
        if (current.kind === "identifier" && state.customGates.has(current.value)) {
            this.parseCustomGateCall(tokens, state.symbols, state.customGates, state.body, state.operations);
            return;
        }
        this.error(current, `Unsupported statement '${current.value}' inside 'for' loop.`);
        this.consumeUntil(tokens, ";");
    }
    parseConditionalStatement(tokens, symbols, classicalOffsets, writtenClassicalBits, body, operations) {
        this.next(tokens); // consume 'if'
        this.expectValue(tokens, "(");
        const regToken = this.expect(tokens, "identifier");
        const register = classicalOffsets.get(regToken.value);
        let bits = [];
        if (this.at(tokens, "[")) {
            this.next(tokens);
            const idxToken = this.expect(tokens, "number");
            const idx = Number(idxToken.value || "0");
            this.expectValue(tokens, "]");
            if (!register || !Number.isInteger(idx) || idx < 0 || idx >= register.size) {
                this.error(regToken, `Invalid classical bit reference '${regToken.value}[${idx}]'.`);
            }
            else {
                bits = [register.offset + idx];
            }
        }
        else if (!register) {
            this.error(regToken, `Unknown classical register '${regToken.value}'.`);
        }
        else {
            // Multi-bit register comparison uses MSB-first bit ordering to match integer/bitstring literals
            for (let i = register.size - 1; i >= 0; i--) {
                bits.push(register.offset + i);
            }
        }
        const opToken = this.peek(tokens);
        if (opToken.value !== "==") {
            this.error(opToken, `Unsupported conditional operator '${opToken.value || "end of file"}'; only '==' is supported.`);
        }
        else {
            this.next(tokens);
        }
        let equals = "";
        const valToken = this.peek(tokens);
        if (valToken.kind === "number") {
            this.next(tokens);
            const num = Number(valToken.value);
            const width = bits.length || 1;
            const maxVal = (1 << width) - 1;
            if (!Number.isInteger(num) || num < 0 || num > maxVal) {
                this.error(valToken, `Classical comparison value '${valToken.value}' is out of range for ${width}-bit register.`);
            }
            else {
                equals = num.toString(2).padStart(width, "0");
            }
        }
        else if (valToken.kind === "string") {
            this.next(tokens);
            const stripped = valToken.value.slice(1, -1);
            const width = bits.length || 1;
            if (!new RegExp(`^[01]{${width}}$`).test(stripped)) {
                this.error(valToken, `Classical bitstring comparison must be ${width} binary digits.`);
            }
            else {
                equals = stripped;
            }
        }
        else {
            this.error(valToken, `Expected integer or binary string in conditional comparison, received '${valToken.value || "end of file"}'.`);
        }
        if (bits.length > 0) {
            const unwritten = bits.find((bit) => !writtenClassicalBits.has(bit));
            if (unwritten !== undefined) {
                this.error(regToken, `Conditional statement reads classical bit ${unwritten} before it is measured.`);
            }
        }
        this.expectValue(tokens, ")");
        const condition = bits.length > 0 && equals.length === bits.length ? { bits, equals } : undefined;
        const parseSingle = () => {
            const stmt = this.peek(tokens);
            const gateLower = stmt.value.toLowerCase();
            if (GATE_OPCODES[gateLower]) {
                this.parseGateStatement(tokens, symbols, body, operations, condition);
            }
            else {
                this.error(stmt, `Conditional '${stmt.value}' is unsupported; conditional H, X, and Z are supported.`);
                this.consumeUntil(tokens, ";");
            }
        };
        if (this.at(tokens, "{")) {
            this.next(tokens);
            while (!this.at(tokens, "eof") && !this.at(tokens, "}")) {
                if (this.at(tokens, ";") || this.at(tokens, "comment")) {
                    this.next(tokens);
                    continue;
                }
                parseSingle();
            }
            this.expectValue(tokens, "}");
        }
        else {
            parseSingle();
        }
    }
    parseQubitRef(tokens, symbols) {
        const start = this.expect(tokens, "identifier");
        let index = 0;
        if (this.at(tokens, "[")) {
            const openBracket = this.next(tokens);
            const indexTokens = [];
            let bracketDepth = 1;
            while (!this.at(tokens, "eof") && bracketDepth > 0) {
                const tok = this.peek(tokens);
                if (tok.value === "[") {
                    bracketDepth++;
                    indexTokens.push(this.next(tokens));
                }
                else if (tok.value === "]") {
                    bracketDepth--;
                    if (bracketDepth === 0) {
                        this.next(tokens);
                        break;
                    }
                    indexTokens.push(this.next(tokens));
                }
                else {
                    indexTokens.push(this.next(tokens));
                }
            }
            if (bracketDepth !== 0) {
                this.error(openBracket, "Missing closing ']' in qubit index expression.");
            }
            else if (indexTokens.length === 1 && indexTokens[0].kind === "number") {
                index = Number(indexTokens[0].value || "0");
            }
            else {
                const evaluated = (0, AngleExpression_1.evaluateAngleTokens)(indexTokens, {
                    allowPiCall: false,
                    allowBarePi: false,
                    variables: this.activeLoopEnv,
                });
                if (!evaluated.ok) {
                    this.error(evaluated.token ?? openBracket, evaluated.error);
                }
                else if (!Number.isInteger(evaluated.value)) {
                    this.error(indexTokens[0] ?? openBracket, `Qubit index expression must evaluate to an integer, got ${evaluated.value}.`);
                }
                else {
                    index = evaluated.value;
                }
            }
        }
        const range = this.range(start, this.previous(tokens));
        const symbol = symbols.get(start.value);
        if (!symbol) {
            this.diagnostics.push({
                severity: "error",
                message: `Unknown quantum register '${start.value}'.`,
                line: range.line,
                column: range.column,
                endLine: range.line,
                endColumn: range.column + start.value.length,
                range,
            });
            return { name: start.value, index, range };
        }
        if (symbol.kind !== "qubit") {
            this.diagnostics.push({
                severity: "error",
                message: `'${start.value}' is not a quantum register.`,
                line: range.line,
                column: range.column,
                endLine: range.line,
                endColumn: range.column + start.value.length,
                range,
            });
            return { name: start.value, index, range };
        }
        symbol.references.push(range);
        if (symbol.size !== undefined && (index < 0 || index >= symbol.size)) {
            this.diagnostics.push({
                severity: "error",
                message: `Invalid qubit index ${index} for register '${start.value}' (size ${symbol.size}).`,
                line: range.line,
                column: range.column,
                endLine: range.line,
                endColumn: range.column + start.value.length + 3,
                range,
            });
        }
        return { name: start.value, index: (symbol.baseOffset ?? 0) + index, range };
    }
    consumeClassicalBitIndex(tokens, nameToken, offsets) {
        const register = offsets.get(nameToken.value);
        let index = 0;
        let explicitIndex = false;
        if (this.at(tokens, "[")) {
            explicitIndex = true;
            this.next(tokens);
            index = Number(this.expect(tokens, "number").value || "0");
            this.expectValue(tokens, "]");
        }
        if (!register || index < 0 || index >= register.size || (!explicitIndex && register.size !== 1)) {
            this.error(nameToken, `Invalid classical bit reference '${nameToken.value}${explicitIndex ? `[${index}]` : ""}'.`);
            return undefined;
        }
        return register.offset + index;
    }
    isMeasureAssignment(tokens) {
        let offset = 0;
        let foundEquals = false;
        while (true) {
            const tok = this.peekAhead(tokens, offset++);
            if (tok.kind === "eof" || tok.value === ";")
                break;
            if (tok.value === "=")
                foundEquals = true;
            if (foundEquals && tok.value === "measure")
                return true;
        }
        return false;
    }
    consumeUntil(tokens, value) {
        while (!this.at(tokens, "eof") && !this.at(tokens, value)) {
            this.next(tokens);
        }
        if (this.at(tokens, value)) {
            this.next(tokens);
        }
    }
    expect(tokens, kind) {
        const token = this.peek(tokens);
        if (token.kind !== kind) {
            this.error(token, `Expected ${kind}, received '${token.value || "end of file"}'`);
        }
        else {
            this.next(tokens);
        }
        return token;
    }
    expectValue(tokens, value) {
        const token = this.peek(tokens);
        if (token.value !== value) {
            this.error(token, `Expected '${value}', received '${token.value || "end of file"}'`);
        }
        else {
            this.next(tokens);
        }
    }
    error(token, message) {
        const endColumn = token.column + Math.max(1, token.value.length);
        this.diagnostics.push({
            severity: "error",
            message,
            line: token.line,
            column: token.column,
            endLine: token.line,
            endColumn,
            range: { start: token.start, end: token.end },
        });
    }
    peek(tokens) {
        return tokens[this.cursor] ?? tokens[tokens.length - 1];
    }
    peekAhead(tokens, offset) {
        return tokens[this.cursor + offset] ?? tokens[tokens.length - 1];
    }
    next(tokens) {
        return tokens[this.cursor++] ?? tokens[tokens.length - 1];
    }
    previous(tokens) {
        return tokens[Math.max(0, this.cursor - 1)];
    }
    at(tokens, value) {
        const token = this.peek(tokens);
        return token.kind === value || token.value === value;
    }
    range(start, end) {
        return { start: start.start, end: end.end, line: start.line, column: start.column };
    }
}
exports.OpenQasm3Parser = OpenQasm3Parser;
