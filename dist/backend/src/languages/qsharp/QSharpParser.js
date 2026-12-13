"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.QSharpParser = void 0;
const CircuitGenerator_1 = require("../../compiler/CircuitGenerator");
const OpenQasmGenerator_1 = require("../../compiler/OpenQasmGenerator");
const AngleExpression_1 = require("../AngleExpression");
const QSHARP_KEYWORDS = new Set([
    "namespace",
    "open",
    "operation",
    "function",
    "body",
    "use",
    "borrow",
    "let",
    "mutable",
    "set",
    "return",
    "if",
    "elif",
    "else",
    "for",
    "in",
    "while",
    "repeat",
    "until",
    "fixup",
    "within",
    "apply",
    "Adjoint",
    "Controlled",
    "is",
    "newtype",
    "Unit",
    "Result",
    "Qubit",
    "Int",
    "Double",
    "Bool",
    "Pauli",
    "String",
    "Zero",
    "One",
    "H",
    "X",
    "Y",
    "Z",
    "S",
    "T",
    "CNOT",
    "CZ",
    "SWAP",
    "M",
    "Reset",
    "ResetAll",
]);
const GATE_OPCODES = {
    h: "h",
    x: "x",
    y: "y",
    z: "z",
    s: "s",
    t: "t",
    cnot: "cx",
    cx: "cx",
    cz: "cz",
    rx: "rx",
    ry: "ry",
    rz: "rz",
    swap: "swap",
    m: "measure",
    reset: "reset",
    resetall: "reset",
};
const CONDITIONAL_GATE_OPCODES = new Set(["h", "x", "z"]);
const GATE_PARAM_COUNTS = {
    rx: 1,
    ry: 1,
    rz: 1,
};
const MAX_CLASSICAL_BITS = 12;
class QSharpParser {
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
            // Line comments: //
            if (char === "/" && source[position + 1] === "/") {
                let value = "";
                while (position < source.length && source[position] !== "\n") {
                    value += advance();
                }
                push("comment", value, start, startLine, startColumn);
                continue;
            }
            // Identifiers / Keywords (including dotted namespace components)
            if (/[A-Za-z_]/.test(char)) {
                let value = "";
                while (/[A-Za-z0-9_]/.test(source[position] ?? "")) {
                    value += advance();
                }
                push(QSHARP_KEYWORDS.has(value) ? "keyword" : "identifier", value, start, startLine, startColumn);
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
            // Strings
            if (char === '"') {
                let value = advance();
                while (position < source.length && source[position] !== '"') {
                    value += advance();
                }
                if (source[position] === '"')
                    value += advance();
                push("string", value, start, startLine, startColumn);
                continue;
            }
            // Equality == and !=
            if ((char === "=" || char === "!") && source[position + 1] === "=") {
                const op = advance() + advance();
                push("symbol", op, start, startLine, startColumn);
                continue;
            }
            // Single symbol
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
        const qubitOffsets = new Map();
        let totalQubits = 0;
        let totalClassicalBits = 0;
        const writtenClassicalBits = new Set();
        const firstToken = tokens[0] ?? { start: 0, end: 0, line: 1, column: 1 };
        const lastToken = tokens[tokens.length - 1] ?? firstToken;
        while (!this.at(tokens, "eof")) {
            const current = this.peek(tokens);
            if (current.kind === "comment" || current.value === ";") {
                this.next(tokens);
                continue;
            }
            // namespace Name { ... }
            if (current.value === "namespace") {
                this.next(tokens);
                this.consumeNamespaceOrDotted(tokens);
                this.consumeUntil(tokens, "{");
                continue;
            }
            // open Namespace;
            if (current.value === "open") {
                this.next(tokens);
                this.consumeUntil(tokens, ";");
                continue;
            }
            // operation Name() : Type { ... }
            if (current.value === "operation" || current.value === "function") {
                const start = this.next(tokens);
                const nameToken = this.expect(tokens, "identifier");
                this.consumeUntil(tokens, "{");
                body.push({
                    kind: "Function",
                    name: nameToken.value,
                    body: [],
                    range: this.range(start, this.previous(tokens)),
                });
                continue;
            }
            // use q = Qubit[2]; or use (q0, q1) = (Qubit(), Qubit());
            if (current.value === "use" || current.value === "borrow") {
                const start = this.next(tokens);
                const regName = this.expect(tokens, "identifier");
                this.expectValue(tokens, "=");
                let size = 1;
                if (this.at(tokens, "Qubit")) {
                    this.next(tokens);
                    if (this.at(tokens, "[")) {
                        this.next(tokens);
                        const sizeToken = this.expect(tokens, "number");
                        size = Number(sizeToken.value || "1");
                        this.expectValue(tokens, "]");
                    }
                    else if (this.at(tokens, "(")) {
                        this.next(tokens);
                        this.expectValue(tokens, ")");
                        size = 1;
                    }
                }
                this.consumeUntil(tokens, ";");
                const nodeRange = this.range(start, this.previous(tokens));
                if (size < 1 || size > 12) {
                    this.diagnostics.push({
                        severity: "error",
                        message: "The local state-vector simulator supports 1–12 qubits.",
                        line: nodeRange.line,
                        column: nodeRange.column,
                        endLine: nodeRange.line,
                        endColumn: nodeRange.column + regName.value.length,
                        range: nodeRange,
                    });
                }
                if (symbols.has(regName.value)) {
                    this.diagnostics.push({
                        severity: "error",
                        message: `Duplicate declaration '${regName.value}'.`,
                        line: nodeRange.line,
                        column: nodeRange.column,
                        endLine: nodeRange.line,
                        endColumn: nodeRange.column + regName.value.length,
                        range: nodeRange,
                    });
                }
                else {
                    qubitOffsets.set(regName.value, totalQubits);
                    symbols.set(regName.value, { kind: "qubit", size, range: nodeRange, baseOffset: totalQubits, references: [] });
                    totalQubits += size;
                }
                const qNode = {
                    kind: "QubitDeclaration",
                    name: regName.value,
                    size,
                    range: nodeRange,
                };
                body.push(qNode);
                continue;
            }
            // let / mutable declarations: let r = M(q[0]); or let results = [M(q[0]), M(q[1])];
            if (current.value === "let" || current.value === "mutable") {
                const start = this.next(tokens);
                const varName = this.expect(tokens, "identifier");
                this.consumeUntil(tokens, "=");
                const boundBits = [];
                // Check if there are M(...) calls inside the expression
                while (!this.at(tokens, "eof") && !this.at(tokens, ";")) {
                    if (this.peek(tokens).value === "M") {
                        const mStart = this.next(tokens);
                        this.consumeUntil(tokens, "(");
                        const qRef = this.parseQubitRef(tokens, symbols);
                        this.consumeUntil(tokens, ")");
                        if (qRef) {
                            if (totalClassicalBits >= MAX_CLASSICAL_BITS) {
                                this.error(mStart, `Q# parser supports at most ${MAX_CLASSICAL_BITS} classical measurement bits.`);
                            }
                            else {
                                const classicalTarget = totalClassicalBits++;
                                boundBits.push(classicalTarget);
                                writtenClassicalBits.add(classicalTarget);
                                const gateNode = {
                                    kind: "Gate",
                                    gate: "measure",
                                    targets: [qRef],
                                    controls: [],
                                    classicalTarget,
                                    range: this.range(mStart, this.previous(tokens)),
                                };
                                body.push(gateNode);
                                operations.push({
                                    opcode: "measure",
                                    targets: [qRef.index],
                                    controls: [],
                                    classicalTarget,
                                    source: gateNode.range,
                                });
                            }
                        }
                    }
                    else {
                        this.next(tokens);
                    }
                }
                this.consumeUntil(tokens, ";");
                const nodeRange = this.range(start, this.previous(tokens));
                if (boundBits.length === 1) {
                    symbols.set(varName.value, { kind: "result", classicalBit: boundBits[0], range: nodeRange, references: [] });
                }
                else if (boundBits.length > 1) {
                    symbols.set(varName.value, { kind: "resultArray", classicalBits: boundBits, range: nodeRange, references: [] });
                }
                else {
                    symbols.set(varName.value, { kind: "variable", range: nodeRange, references: [] });
                }
                body.push({
                    kind: "Variable",
                    name: varName.value,
                    range: nodeRange,
                });
                continue;
            }
            // Conditional statement: if (r == One) { X(q[1]); } or if r == Zero { H(q[1]); }
            if (current.value === "if") {
                this.parseConditionalStatement(tokens, symbols, writtenClassicalBits, body, operations);
                continue;
            }
            if (current.value === "elif" || current.value === "else") {
                this.error(current, `'${current.value}' branches are not yet supported in conditional execution.`);
                this.next(tokens);
                if (this.at(tokens, "{"))
                    this.consumeUntil(tokens, "}");
                else
                    this.consumeUntil(tokens, ";");
                continue;
            }
            // return statement
            if (current.value === "return") {
                const start = this.next(tokens);
                this.consumeUntil(tokens, ";");
                body.push({
                    kind: "Return",
                    range: this.range(start, this.previous(tokens)),
                });
                continue;
            }
            // ResetAll(q); - In Q#, ResetAll is the release/deallocation cleanup idiom before returning
            if (current.value === "ResetAll") {
                const start = this.next(tokens);
                this.consumeUntil(tokens, "(");
                const regToken = this.expect(tokens, "identifier");
                this.consumeUntil(tokens, ")");
                this.consumeUntil(tokens, ";");
                const nodeRange = this.range(start, this.previous(tokens));
                const symbol = symbols.get(regToken.value);
                if (symbol && symbol.size) {
                    for (let idx = 0; idx < symbol.size; idx++) {
                        const absoluteIndex = (symbol.baseOffset ?? 0) + idx;
                        body.push({
                            kind: "Gate",
                            gate: "reset",
                            targets: [{ name: regToken.value, index: absoluteIndex, range: nodeRange }],
                            controls: [],
                            range: nodeRange,
                        });
                        operations.push({ opcode: "reset", targets: [absoluteIndex], controls: [], source: nodeRange });
                    }
                }
                continue;
            }
            // Gates: H(q[0]); CNOT(q[0], q[1]); Reset(q[0]); M(q[0]);
            const gateLower = current.value.toLowerCase();
            if (GATE_OPCODES[gateLower]) {
                this.parseGateStatement(tokens, symbols, body, operations, undefined);
                continue;
            }
            // Closing brace of namespace / operation
            if (current.value === "}") {
                this.next(tokens);
                continue;
            }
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
            this.error(start, `Conditional '${start.value}' is unsupported; conditional H, X, and Z are supported.`);
            this.consumeUntil(tokens, ";");
            return;
        }
        this.expectValue(tokens, "(");
        const expectedParams = GATE_PARAM_COUNTS[opcode] ?? 0;
        const params = [];
        if (expectedParams > 0) {
            const paramTokens = [];
            let depth = 0;
            while (!this.at(tokens, "eof") && !this.at(tokens, ";")) {
                const tok = this.peek(tokens);
                if (tok.value === "(") {
                    depth++;
                    paramTokens.push(this.next(tokens));
                }
                else if (tok.value === ")") {
                    if (depth === 0)
                        break;
                    depth--;
                    paramTokens.push(this.next(tokens));
                }
                else if (tok.value === "," && depth === 0) {
                    break;
                }
                else {
                    paramTokens.push(this.next(tokens));
                }
            }
            const evaluated = (0, AngleExpression_1.evaluateAngleTokens)(paramTokens, { allowPiCall: true, allowBarePi: false });
            if (!evaluated.ok) {
                this.error(evaluated.token ?? start, evaluated.error);
            }
            else {
                params.push(evaluated.value);
            }
            if (!this.at(tokens, ",")) {
                this.error(this.peek(tokens), `${start.value} requires an angle parameter followed by ', qubit'.`);
            }
            else {
                this.next(tokens);
            }
        }
        const refs = [];
        while (!this.at(tokens, "eof") && !this.at(tokens, ")")) {
            if (this.peek(tokens).kind === "identifier") {
                const qRef = this.parseQubitRef(tokens, symbols);
                if (qRef)
                    refs.push(qRef);
            }
            else {
                this.next(tokens);
            }
        }
        if (this.at(tokens, ")"))
            this.next(tokens);
        this.consumeUntil(tokens, ";");
        const nodeRange = this.range(start, this.previous(tokens));
        let targets = [];
        let controls = [];
        if (opcode === "cx" || opcode === "cz") {
            if (refs.length < 2) {
                this.diagnostics.push({
                    severity: "error",
                    message: `${start.value} requires two qubits (control, target).`,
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
        const gateNode = {
            kind: "Gate",
            gate: gateLower,
            targets,
            controls,
            ...(params.length > 0 ? { params } : {}),
            ...(condition ? { condition } : {}),
            range: nodeRange,
        };
        body.push(gateNode);
        if (targets.length > 0 || controls.length > 0) {
            operations.push({
                opcode,
                targets: targets.map((t) => t.index),
                controls: controls.map((c) => c.index),
                ...(params.length > 0 ? { params } : {}),
                ...(condition ? { condition } : {}),
                source: nodeRange,
            });
        }
    }
    parseConditionalStatement(tokens, symbols, writtenClassicalBits, body, operations) {
        this.next(tokens); // consume 'if'
        const hasParens = this.at(tokens, "(");
        if (hasParens)
            this.next(tokens);
        const varToken = this.expect(tokens, "identifier");
        const symbol = symbols.get(varToken.value);
        let classicalBit;
        if (this.at(tokens, "[")) {
            this.next(tokens);
            const idxToken = this.expect(tokens, "number");
            const idx = Number(idxToken.value || "0");
            this.expectValue(tokens, "]");
            if (!symbol || symbol.kind !== "resultArray" || !Number.isInteger(idx) || idx < 0 || idx >= symbol.classicalBits.length) {
                this.error(varToken, `Invalid measurement result reference '${varToken.value}[${idx}]'.`);
            }
            else {
                classicalBit = symbol.classicalBits[idx];
            }
        }
        else if (!symbol || symbol.kind !== "result") {
            this.error(varToken, `'${varToken.value}' is not a measured Result variable.`);
        }
        else {
            classicalBit = symbol.classicalBit;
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
        if (valToken.value === "One") {
            this.next(tokens);
            equals = "1";
        }
        else if (valToken.value === "Zero") {
            this.next(tokens);
            equals = "0";
        }
        else {
            this.error(valToken, `Expected 'One' or 'Zero' in Q# Result comparison, received '${valToken.value || "end of file"}'.`);
        }
        if (classicalBit !== undefined && !writtenClassicalBits.has(classicalBit)) {
            this.error(varToken, `Conditional statement reads classical bit ${classicalBit} before it is measured.`);
        }
        if (hasParens)
            this.expectValue(tokens, ")");
        const condition = classicalBit !== undefined && equals.length === 1 ? { bits: [classicalBit], equals } : undefined;
        this.expectValue(tokens, "{");
        while (!this.at(tokens, "eof") && !this.at(tokens, "}")) {
            if (this.at(tokens, ";") || this.at(tokens, "comment")) {
                this.next(tokens);
                continue;
            }
            const stmt = this.peek(tokens);
            const gateLower = stmt.value.toLowerCase();
            if (GATE_OPCODES[gateLower]) {
                this.parseGateStatement(tokens, symbols, body, operations, condition);
            }
            else {
                this.error(stmt, `Conditional '${stmt.value}' is unsupported; conditional H, X, and Z are supported.`);
                this.consumeUntil(tokens, ";");
            }
        }
        this.expectValue(tokens, "}");
    }
    parseQubitRef(tokens, symbols) {
        const start = this.expect(tokens, "identifier");
        let index = 0;
        if (this.at(tokens, "[")) {
            this.next(tokens);
            const indexToken = this.expect(tokens, "number");
            index = Number(indexToken.value || "0");
            this.expectValue(tokens, "]");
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
    consumeNamespaceOrDotted(tokens) {
        while (!this.at(tokens, "eof") && !this.at(tokens, "{") && !this.at(tokens, ";")) {
            this.next(tokens);
        }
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
exports.QSharpParser = QSharpParser;
