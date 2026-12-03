"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.isTrustedAppUrl = isTrustedAppUrl;
exports.validateIpcSender = validateIpcSender;
const node_fs_1 = __importDefault(require("node:fs"));
const node_path_1 = __importDefault(require("node:path"));
const node_url_1 = require("node:url");

const DEFAULT_TRUSTED_INDEX_PATH = node_path_1.default.resolve(__dirname, "../renderer/index.html");
const DEFAULT_DEV_ORIGINS = new Set(["http://127.0.0.1:5173", "http://localhost:5173"]);

function canonicalizePath(targetPath) {
    const resolved = node_path_1.default.resolve(targetPath);
    try {
        return node_fs_1.default.realpathSync(resolved);
    }
    catch {
        return resolved;
    }
}

function isLoopbackDevOrigin(parsed) {
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
        return false;
    }
    const host = parsed.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
}

function isTrustedAppUrl(rawUrl, options = {}) {
    if (typeof rawUrl !== "string" || rawUrl.length === 0) {
        return false;
    }
    let parsed;
    try {
        parsed = new URL(rawUrl);
    }
    catch {
        return false;
    }
    if (parsed.username || parsed.password) {
        return false;
    }
    if (parsed.protocol === "file:") {
        if (parsed.hostname !== "") {
            return false;
        }
        let filePath;
        try {
            filePath = (0, node_url_1.fileURLToPath)(parsed);
        }
        catch {
            return false;
        }
        const trustedPath = canonicalizePath(options.trustedIndexPath ?? DEFAULT_TRUSTED_INDEX_PATH);
        return canonicalizePath(filePath) === trustedPath;
    }
    if (options.isDev) {
        if (DEFAULT_DEV_ORIGINS.has(parsed.origin)) {
            return true;
        }
        if (options.devServerUrl) {
            try {
                const devParsed = new URL(options.devServerUrl);
                if (isLoopbackDevOrigin(devParsed) && parsed.origin === devParsed.origin) {
                    return true;
                }
            }
            catch {
                return false;
            }
        }
    }
    return false;
}

function validateIpcSender(event, options = {}) {
    const frame = event?.senderFrame;
    if (!frame || typeof frame.url !== "string") {
        throw new Error("Invalid IPC invocation: missing sender frame.");
    }
    if (frame.parent != null) {
        throw new Error("Unauthorized IPC invocation from subframe.");
    }
    if (event?.sender?.mainFrame && event.sender.mainFrame !== frame) {
        throw new Error("Unauthorized IPC invocation from non-main frame.");
    }
    if (options.expectedWebContentsId !== undefined && event?.sender?.id !== options.expectedWebContentsId) {
        throw new Error("Unauthorized IPC invocation from unrecognized window.");
    }
    if (!isTrustedAppUrl(frame.url, options)) {
        throw new Error(`Unauthorized IPC invocation from origin: ${frame.url}`);
    }
}
