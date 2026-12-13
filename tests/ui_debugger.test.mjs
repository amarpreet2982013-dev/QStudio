import test from "node:test";
import assert from "node:assert/strict";

import {
  DebuggerUiController,
  getDebuggerControlState,
  mountDebuggerPanel,
} from "../dist/renderer/debugger-integration.mjs";

const initialSnapshot = {
  programCounter: 0,
  status: "idle",
  currentInstruction: { opcode: "x", targets: [0], controls: [] },
  currentLocation: { kind: "source", line: 2, operationIndex: 0 },
  state: { registers: [{}], amplitudes: [], probabilities: { "0": 1 } },
};

function createApi() {
  const calls = [];
  let step = 0;
  let status = "idle";
  let breakpoints = [];
  const stateAt = (pc, currentStatus) => ({
    ...initialSnapshot,
    programCounter: pc,
    status: currentStatus,
    currentInstruction: pc < 2 ? { opcode: pc === 0 ? "x" : "h", targets: [0], controls: [] } : null,
    currentLocation: pc < 2 ? { kind: "source", line: pc + 2, operationIndex: pc } : null,
    state: { registers: [{}], amplitudes: [], probabilities: { [pc === 1 ? "1" : "0"]: 1 } },
  });
  return {
    calls,
    async create(source, languageId) {
      calls.push(["create", source, languageId]);
      step = 0;
      status = "idle";
      breakpoints = [];
      return {
        sessionId: `session-${source}`,
        totalSteps: 2,
        sourceMappings: [{ operationIndex: 0, line: 2 }, { operationIndex: 1, line: 3 }],
        snapshot: stateAt(step, status),
      };
    },
    async action(sessionId, action, payload) {
      calls.push([action, sessionId, payload]);
      if (action === "snapshot")
        return { snapshot: stateAt(step, status), breakpoints };
      if (action === "toggleBreakpoint") {
        breakpoints = breakpoints.includes(payload.operationIndex)
          ? breakpoints.filter((index) => index !== payload.operationIndex)
          : [...breakpoints, payload.operationIndex];
        return { snapshot: stateAt(step, status), breakpoints, breakpointAdded: breakpoints.includes(payload.operationIndex) };
      }
      if (action === "stepForward") {
        step++;
        status = step === 2 ? "completed" : "paused";
      } else if (action === "stepBack") {
        step--;
        status = "paused";
      } else if (action === "run" || action === "resume") {
        step = 2;
        status = "completed";
      } else if (action === "pause") {
        status = "paused";
      } else if (action === "stop") {
        status = "stopped";
      } else if (action === "reset") {
        step = 0;
        status = "idle";
      } else if (action === "goToStep") {
        step = payload.step;
        status = step === 2 ? "completed" : "paused";
      }
      return { snapshot: stateAt(step, status), breakpoints };
    },
  };
}

class FakeElement {
  constructor() {
    this.listeners = new Map();
    this.classList = {
      values: new Set(),
      toggle(name, force) {
        if (force) this.values.add(name);
        else this.values.delete(name);
      },
    };
    this.dataset = {};
    this.disabled = false;
    this.value = "";
    this._innerHTML = "";
    this.selectorElements = new Map();
  }
  set innerHTML(value) {
    this._innerHTML = value;
    this.selectorElements.clear();
  }
  get innerHTML() { return this._innerHTML; }
  replaceChildren(...children) { this.children = children; }
  addEventListener(name, callback) { this.listeners.set(name, callback); }
  querySelectorAll(selector) {
    if (selector !== "[data-action]") return [];
    if (this.selectorElements.has(selector))
      return this.selectorElements.get(selector);
    return [...this._innerHTML.matchAll(/<button data-action="([^"]+)"([^>]*)>/g)].map((match) => {
      const element = new FakeElement();
      element.dataset.action = match[1];
      element.disabled = match[2].includes("disabled");
      element.listeners = new Map();
      element.click = () => element.listeners.get("click")?.();
      return element;
    }).map((element, index, elements) => {
      if (index === elements.length - 1)
        this.selectorElements.set(selector, elements);
      return element;
    });
  }
  querySelector(selector) {
    if (this.selectorElements.has(selector))
      return this.selectorElements.get(selector);
    if (selector === "#qstudio-breakpoint-index") {
      const match = this._innerHTML.match(/id="qstudio-breakpoint-index"[^>]*value="([^"]+)"/);
      if (!match) return null;
      const input = new FakeElement();
      input.value = match[1];
      this.selectorElements.set(selector, input);
      return input;
    }
    if (selector === "#qstudio-debugger-timeline") {
      const match = this._innerHTML.match(/id="qstudio-debugger-timeline"[^>]*value="([^"]+)"/);
      if (!match) return null;
      const input = new FakeElement();
      input.value = match[1];
      input.trigger = (eventName, value) => {
        input.value = value;
        input.listeners.get(eventName)?.({ target: input });
      };
      this.selectorElements.set(selector, input);
      return input;
    }
    return null;
  }
}

test("Debugger UI disables controls for invalid engine states", () => {
  const idle = getDebuggerControlState("idle", 0, 3);
  assert.deepEqual(idle, {
    run: true,
    pause: false,
    resume: false,
    stepForward: true,
    stepBack: false,
    stop: true,
    reset: true,
    timeline: true,
    breakpoint: true,
  });
  const running = getDebuggerControlState("running", 1, 3);
  assert.equal(running.pause, true);
  assert.equal(running.stepForward, false);
  assert.equal(running.stepBack, false);
  assert.equal(running.timeline, false);
  const completed = getDebuggerControlState("completed", 3, 3);
  assert.equal(completed.run, false);
  assert.equal(completed.resume, false);
  assert.equal(completed.stepForward, false);
  assert.equal(completed.reset, true);
  assert.equal(getDebuggerControlState("stopped", 1, 3).resume, false);
  assert.equal(getDebuggerControlState("error", 1, 3).run, false);
});

test("Debugger UI controls call corresponding engine actions and publish snapshots", async () => {
  const api = createApi();
  const updates = [];
  const controller = new DebuggerUiController(api, (update) => updates.push(update));
  const session = await controller.start("source-a", "qsharp");
  assert.equal(session.totalSteps, 2);
  assert.equal(controller.snapshot.status, "idle");

  await controller.dispatch("stepForward");
  assert.equal(api.calls.at(-1)[0], "stepForward");
  assert.equal(controller.snapshot.programCounter, 1);
  assert.equal(controller.snapshot.currentInstruction.opcode, "h");
  assert.equal(controller.snapshot.currentLocation.line, 3);

  await controller.dispatch("stepBack");
  assert.equal(controller.snapshot.programCounter, 0);
  assert.equal(controller.snapshot.state.probabilities["0"], 1);

  await controller.dispatch("toggleBreakpoint", { operationIndex: 1 });
  assert.deepEqual(controller.breakpoints, [1]);
  await controller.dispatch("goToStep", { step: 1 });
  assert.equal(controller.snapshot.programCounter, 1);
  await controller.dispatch("reset");
  assert.equal(controller.snapshot.status, "idle");
  assert.deepEqual(controller.breakpoints, [1]);
  assert.ok(updates.length >= 5);
});

test("Debugger UI maps Run, Pause, Resume, Stop, and Reset to engine actions", async () => {
  const api = createApi();
  const controller = new DebuggerUiController(api);
  await controller.start("source-a", "qsharp");
  await controller.dispatch("run");
  assert.equal(controller.snapshot.status, "completed");

  await controller.start("source-b", "qsharp");
  controller.snapshot = { ...controller.snapshot, status: "running" };
  await controller.dispatch("pause");
  assert.equal(controller.snapshot.status, "paused");
  await controller.dispatch("resume");
  assert.equal(controller.snapshot.status, "completed");

  await controller.dispatch("reset");
  await controller.dispatch("stop");
  assert.equal(controller.snapshot.status, "stopped");
  assert.deepEqual(api.calls.filter(([action]) => ["run", "pause", "resume", "stop", "reset"].includes(action)).map(([action]) => action), [
    "run", "pause", "resume", "reset", "stop",
  ]);
});

test("Debugger UI action validation prevents invalid engine calls", async () => {
  const api = createApi();
  const controller = new DebuggerUiController(api);
  await controller.start("source-a", "openqasm3");

  await assert.rejects(() => controller.dispatch("resume"), /not valid in idle state/);
  assert.equal(api.calls.some(([action]) => action === "resume"), false);
  await controller.dispatch("stepForward");
  await assert.rejects(() => controller.dispatch("run"), /not valid in paused state/);
  assert.equal(api.calls.some(([action]) => action === "run"), false);
});

test("Debugger UI reload replaces session data and clears stale state", async () => {
  const api = createApi();
  const controller = new DebuggerUiController(api);
  await controller.start("old-program", "qsharp");
  await controller.dispatch("stepForward");
  await controller.dispatch("toggleBreakpoint", { operationIndex: 0 });

  await controller.start("new-program", "openqasm2");
  assert.equal(controller.session.sessionId, "session-new-program");
  assert.equal(controller.snapshot.programCounter, 0);
  assert.equal(controller.snapshot.status, "idle");
  assert.deepEqual(controller.breakpoints, []);
  assert.deepEqual(api.calls.at(-1), ["create", "new-program", "openqasm2"]);
});

test("Debugger UI recovers engine state after an action error", async () => {
  const api = createApi();
  const action = api.action;
  api.action = async (...args) => {
    if (args[1] === "stepForward")
      throw new Error("Unsupported operation");
    return action(...args);
  };
  const controller = new DebuggerUiController(api);
  await controller.start("source-a", "qsharp");

  await assert.rejects(() => controller.dispatch("stepForward"), /Unsupported operation/);
  assert.equal(controller.snapshot.status, "idle");
  assert.match(controller.error, /Unsupported operation/);
  assert.equal(controller.busyAction, null);
});

test("Debugger panel shows compile errors and clears the previous snapshot on reload", async () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  globalThis.document = {
    createElement: () => new FakeElement(),
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  globalThis.window = { monaco: { editor: {} } };
  try {
    const api = createApi();
    const create = api.create;
    api.create = async (source, languageId) => {
      if (source === "invalid")
        throw new Error("Cannot start debugger: line 4: Invalid qubit index 4.");
      return create(source, languageId);
    };
    const container = new FakeElement();
    const mounted = mountDebuggerPanel({
      container,
      api,
      model: { getValue: () => "valid", getLanguageId: () => "openqasm3" },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(container.children[0].innerHTML, /Step 0 \/ 2/);

    await mounted.reload({ getValue: () => "invalid", getLanguageId: () => "openqasm3" });
    assert.match(container.children[0].innerHTML, /role="alert"/);
    assert.match(container.children[0].innerHTML, /Invalid qubit index 4/);
    assert.doesNotMatch(container.children[0].innerHTML, /Step 0 \/ 2/);
    mounted.dispose();
  } finally {
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
  }
});

test("Debugger panel controls and Monaco gutter markers call the engine and sync views", async () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  globalThis.document = {
    createElement: () => new FakeElement(),
    querySelectorAll: () => [],
  };
  const gateGroups = [new FakeElement(), new FakeElement()];
  const svg = {
    querySelectorAll: (selector) => selector === ".operations > .gate-group" ? gateGroups : [],
  };
  globalThis.document.querySelector = (selector) => selector === ".circuit-svg" ? svg : null;
  class Range {
    constructor(startLineNumber, startColumn, endLineNumber, endColumn) {
      Object.assign(this, { startLineNumber, startColumn, endLineNumber, endColumn });
    }
  }
  globalThis.window = {
    monaco: {
      Range,
      editor: { MouseTargetType: { GUTTER_GLYPH_MARGIN: 2 } },
    },
  };
  try {
    const api = createApi();
    const container = new FakeElement();
    const subscriptions = [];
    const editor = {
      decorations: [],
      updateOptions: (options) => { editor.options = options; },
      deltaDecorations: (_old, decorations) => {
        editor.decorations = decorations;
        return decorations.map((_, index) => `d${index}`);
      },
      revealLineInCenterIfOutsideViewport: (line) => { editor.revealedLine = line; },
      onMouseDown: (callback) => {
        editor.onMouseDown = callback;
        const subscription = { dispose() { subscriptions.push("disposed"); } };
        return subscription;
      },
    };
    const model = { getValue: () => "x q[0];\nh q[0];", getLanguageId: () => "openqasm3" };
    const mounted = mountDebuggerPanel({ container, api, editor, model });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(container.children[0].innerHTML, /Step 0 \/ 2/);
    assert.equal(editor.options.glyphMargin, true);

    const stepForward = container.children[0].querySelectorAll("[data-action]")
      .find((button) => button.dataset.action === "stepForward");
    assert.equal(stepForward.disabled, false);
    stepForward.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(container.children[0].innerHTML, /Step 1 \/ 2/);
    assert.match(container.children[0].innerHTML, /H · targets q\[0\]/);
    assert.match(container.children[0].innerHTML, /\|1⟩/);
    assert.equal(editor.revealedLine, 3);
    assert.equal(gateGroups[0].classList.values.has("qstudio-debug-current-operation"), false);
    assert.equal(gateGroups[1].classList.values.has("qstudio-debug-current-operation"), true);

    editor.onMouseDown({
      target: { type: 2, position: { lineNumber: 3 } },
      event: { preventDefault() {} },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.ok(api.calls.some(([action, , payload]) => action === "toggleBreakpoint" && payload.operationIndex === 1));
    assert.match(container.children[0].innerHTML, /Source line 3 · operation 2/);

    const stepBack = container.children[0].querySelectorAll("[data-action]")
      .find((button) => button.dataset.action === "stepBack");
    stepBack.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(container.children[0].innerHTML, /Step 0 \/ 2/);
    assert.match(container.children[0].innerHTML, /\|0⟩/);
    assert.equal(gateGroups[0].classList.values.has("qstudio-debug-current-operation"), true);
    assert.equal(gateGroups[1].classList.values.has("qstudio-debug-current-operation"), false);

    container.children[0].querySelector("#qstudio-debugger-timeline").trigger("change", 0);
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(container.children[0].innerHTML, /Step 0 \/ 2/);
    assert.equal(gateGroups[0].classList.values.has("qstudio-debug-current-operation"), true);
    assert.equal(gateGroups[1].classList.values.has("qstudio-debug-current-operation"), false);
    const reset = container.children[0].querySelectorAll("[data-action]")
      .find((button) => button.dataset.action === "reset");
    reset.click();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(gateGroups[0].classList.values.has("qstudio-debug-current-operation"), false);
    assert.equal(gateGroups[1].classList.values.has("qstudio-debug-current-operation"), false);
    mounted.dispose();
    assert.ok(subscriptions.includes("disposed"));
  } finally {
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
  }
});

test("Debugger panel renders measurement outcome, classical registers, and execution history", async () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  const container = new FakeElement();
  globalThis.document = {
    createElement: () => new FakeElement(),
    querySelectorAll: () => [],
    querySelector: () => null,
  };
  globalThis.window = { monaco: { Range: class {} } };

  try {
    const api = {
      async create() {
        return {
          sessionId: "dyn-1",
          totalSteps: 2,
          qubits: 1,
          sourceMappings: [],
          snapshot: {
            programCounter: 1,
            status: "paused",
            currentInstruction: { opcode: "x", targets: [0], controls: [], condition: { bits: [0], equals: "1" } },
            currentLocation: { kind: "instruction", operationIndex: 1 },
            classicalBits: [1],
            lastMeasurement: { operationIndex: 0, qubit: 0, classicalBit: 0, value: 1 },
            executionHistory: [
              { step: 1, operationIndex: 0, opcode: "measure", targets: [0], controls: [], classicalTarget: 0, outcome: 1, skipped: false },
            ],
            state: {
              executionMode: "dynamic",
              registers: [{ qubit: 0 }],
              amplitudes: [{ basis: "1", real: 1, imag: 0, probability: 1 }],
              probabilities: { "1": 1 },
              measurementRecords: [{ shot: 0, measurements: [{ operationIndex: 0, qubit: 0, classicalBit: 0, value: 1 }], classicalBits: [1] }],
            },
          },
        };
      },
      async action() {
        throw new Error("Unexpected action");
      },
    };
    const mounted = mountDebuggerPanel({
      container,
      api,
      editor: null,
      model: { getValue: () => "", getLanguageId: () => "openqasm3" },
    });
    await new Promise((resolve) => setImmediate(resolve));
    const html = container.children[0].innerHTML;
    assert.match(html, /q\[0\] → c\[0\] = 1/);
    assert.match(html, /c\[0\]<\/code> <span>1<\/span>/);
    assert.match(html, /Execution history/);
    assert.match(html, /outcome = 1/);
    assert.match(html, /if c\[0\] == 1/);
    mounted.dispose();
  } finally {
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
  }
});
