"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.evaluateAngleTokens = evaluateAngleTokens;

/**
 * Evaluate a slice of lexer tokens as a numeric angle expression.
 * Supports numeric literals, `pi` (and optional Q# `PI()`), unary +/-,
 * parentheses, and binary +, -, *, /.
 */
function evaluateAngleTokens(tokens, options = {}) {
    const allowPiCall = Boolean(options.allowPiCall);
    const allowBarePi = options.allowBarePi !== false;
    const variables = options.variables;
    let index = 0;

    const peek = () => tokens[index] ?? null;
    const consume = () => tokens[index++] ?? null;

    function fail(token, message) {
        const err = new Error(message);
        err.token = token;
        throw err;
    }

    function parseExpression() {
        let value = parseTerm();
        while (peek() && (peek().value === "+" || peek().value === "-")) {
            const op = consume().value;
            const right = parseTerm();
            value = op === "+" ? value + right : value - right;
        }
        return value;
    }

    function parseTerm() {
        let value = parseUnary();
        while (peek() && (peek().value === "*" || peek().value === "/")) {
            const opTok = consume();
            const right = parseUnary();
            if (opTok.value === "/") {
                if (right === 0) {
                    fail(opTok, "Division by zero in gate parameter expression.");
                }
                value = value / right;
            }
            else {
                value = value * right;
            }
        }
        return value;
    }

    function parseUnary() {
        const tok = peek();
        if (tok && (tok.value === "+" || tok.value === "-")) {
            consume();
            const inner = parseUnary();
            return tok.value === "-" ? -inner : inner;
        }
        return parsePrimary();
    }

    function parsePrimary() {
        const tok = peek();
        if (!tok) {
            fail(tokens[tokens.length - 1] ?? null, "Expected numeric expression in gate parameter.");
        }
        if (tok.value === "(") {
            consume();
            const value = parseExpression();
            const close = peek();
            if (!close || close.value !== ")") {
                fail(close ?? tok, "Missing closing ')' in gate parameter expression.");
            }
            consume();
            return value;
        }
        if (tok.kind === "number") {
            consume();
            const num = Number(tok.value);
            if (!Number.isFinite(num)) {
                fail(tok, `Invalid numeric literal '${tok.value}' in gate parameter.`);
            }
            return num;
        }
        if (tok.kind === "identifier") {
            consume();
            if (tok.value === "PI" && allowPiCall) {
                const open = peek();
                if (open && open.value === "(") {
                    consume();
                    const close = peek();
                    if (!close || close.value !== ")") {
                        fail(close ?? open, "Expected 'PI()' with no arguments in gate parameter expression.");
                    }
                    consume();
                    return Math.PI;
                }
            }
            if (allowBarePi && tok.value.toLowerCase() === "pi") {
                return Math.PI;
            }
            if (variables instanceof Map && variables.has(tok.value)) {
                return variables.get(tok.value);
            }
            if (variables && !(variables instanceof Map) && Object.prototype.hasOwnProperty.call(variables, tok.value)) {
                return variables[tok.value];
            }
            fail(tok, `Unsupported identifier '${tok.value}' in gate parameter expression.`);
        }
        fail(tok, `Unexpected token '${tok.value}' in gate parameter expression.`);
    }

    if (tokens.length === 0) {
        return { ok: false, error: "Empty gate parameter expression.", token: null };
    }
    try {
        const value = parseExpression();
        if (index < tokens.length) {
            fail(tokens[index], `Unexpected token '${tokens[index].value}' in gate parameter expression.`);
        }
        if (!Number.isFinite(value)) {
            return { ok: false, error: "Gate parameter expression evaluated to a non-finite value.", token: tokens[0] };
        }
        return { ok: true, value };
    }
    catch (error) {
        return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            token: error?.token ?? tokens[0],
        };
    }
}
