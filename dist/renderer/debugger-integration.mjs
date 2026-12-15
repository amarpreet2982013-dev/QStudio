import {
  amplitudesFromSnapshot,
  analyzePureState,
  entanglementEpsilon,
  reducedDensityMatrix,
  vonNeumannEntropy,
} from "./entanglement-math.mjs";

const VALID_STATES = new Set(["idle", "running", "paused", "completed", "stopped", "error"]);
const NON_RUNNING_STATES = new Set(["idle", "paused", "completed", "stopped", "error"]);

export function getDebuggerControlState(status, step, totalSteps) {
  const valid = VALID_STATES.has(status);
  return {
    run: valid && status === "idle",
    pause: valid && status === "running",
    resume: valid && status === "paused",
    stepForward: valid && (status === "idle" || status === "paused") && step < totalSteps,
    stepBack: valid && status !== "running" && step > 0,
    stop: valid && (status === "idle" || status === "running" || status === "paused"),
    reset: valid && NON_RUNNING_STATES.has(status),
    timeline: valid && status !== "running",
    breakpoint: valid && status !== "running",
  };
}

export class DebuggerUiController {
  constructor(api, onChange = () => {}) {
    this.api = api;
    this.onChange = onChange;
    this.session = null;
    this.snapshot = null;
    this.breakpoints = [];
    this.busyAction = null;
    this.error = null;
  }

  async start(source, languageId) {
    this.session = null;
    this.snapshot = null;
    this.breakpoints = [];
    this.error = null;
    this.publish();
    const session = await this.api.create(source, languageId);
    this.session = session;
    this.snapshot = session.snapshot;
    this.breakpoints = [];
    this.publish();
    return session;
  }

  async dispatch(action, payload = {}) {
    if (!this.session)
      throw new Error("No debugger session is active.");
    const controls = getDebuggerControlState(
      this.snapshot?.status,
      this.snapshot?.programCounter ?? 0,
      this.session.totalSteps,
    );
    if (action in controls && !controls[action])
      throw new Error(`Debugger action '${action}' is not valid in ${this.snapshot?.status ?? "idle"} state.`);
    if (action === "goToStep" && !controls.timeline)
      throw new Error(`Timeline navigation is not valid in ${this.snapshot?.status ?? "idle"} state.`);
    if (action === "toggleBreakpoint" && !controls.breakpoint)
      throw new Error(`Breakpoint changes are not valid in ${this.snapshot?.status ?? "idle"} state.`);

    this.busyAction = action;
    if (action === "run" || action === "resume")
      this.snapshot = { ...this.snapshot, status: "running" };
    this.publish();
    try {
      const response = await this.api.action(this.session.sessionId, action, payload);
      if (response.snapshot)
        this.snapshot = response.snapshot;
      if (Array.isArray(response.breakpoints))
        this.breakpoints = response.breakpoints;
      this.error = null;
      return response;
    } catch (error) {
      this.error = error instanceof Error ? error.message : String(error);
      try {
        const latest = await this.api.action(this.session.sessionId, "snapshot");
        this.snapshot = latest.snapshot;
        this.breakpoints = latest.breakpoints ?? this.breakpoints;
      } catch (snapshotError) {
        this.error += `; unable to refresh debugger state: ${snapshotError instanceof Error ? snapshotError.message : String(snapshotError)}`;
      }
      throw error;
    } finally {
      this.busyAction = null;
      this.publish();
    }
  }

  async refresh() {
    if (!this.session)
      return null;
    const response = await this.api.action(this.session.sessionId, "snapshot");
    this.snapshot = response.snapshot;
    this.breakpoints = response.breakpoints ?? this.breakpoints;
    this.publish();
    return this.snapshot;
  }

  clear() {
    this.session = null;
    this.snapshot = null;
    this.breakpoints = [];
    this.error = null;
    this.busyAction = null;
    this.publish();
  }

  publish() {
    this.onChange({
      session: this.session,
      snapshot: this.snapshot,
      breakpoints: [...this.breakpoints],
      error: this.error,
      busyAction: this.busyAction,
    });
  }
}

function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (char) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#39;",
  })[char]);
}

function instructionDescription(instruction) {
  if (!instruction)
    return "No instruction selected";
  const targetText = (instruction.targets ?? []).map((qubit) => `q[${qubit}]`).join(", ");
  const controlText = (instruction.controls ?? []).map((qubit) => `q[${qubit}]`).join(", ");
  const classicalText = Number.isInteger(instruction.classicalTarget) ? ` → c[${instruction.classicalTarget}]` : "";
  const conditionText = instruction.condition
    ? ` · if c[${instruction.condition.bits.join(",")}] == ${instruction.condition.equals}`
    : "";
  return `${instruction.opcode.toUpperCase()}${targetText ? ` · targets ${targetText}` : ""}${controlText ? ` · controls ${controlText}` : ""}${classicalText}${conditionText}`;
}

function renderClassicalRegisters(snapshot) {
  const classicalBits = snapshot?.classicalBits ?? snapshot?.state?.classicalBits ?? [];
  if (!Array.isArray(classicalBits) || classicalBits.length === 0)
    return `<p class="debugger-muted">No classical bits allocated.</p>`;
  return `<ul class="debugger-classical-bits">${classicalBits.map((value, index) => `<li><code>c[${index}]</code> <span>${value === null || value === undefined ? "unset" : escapeHtml(value)}</span></li>`).join("")}</ul>`;
}

function renderLastMeasurement(snapshot) {
  const last = snapshot?.lastMeasurement;
  if (!last)
    return `<p class="debugger-muted">No measurement executed yet.</p>`;
  const targetLabel = Number.isInteger(last.classicalBit) ? ` → c[${last.classicalBit}]` : " (bare)";
  return `<div class="debugger-last-measurement"><code>q[${escapeHtml(last.qubit)}]${escapeHtml(targetLabel)} = ${escapeHtml(last.value)}</code> <small>(op ${escapeHtml(last.operationIndex + 1)})</small></div>`;
}

function renderExecutionHistory(snapshot) {
  const history = snapshot?.executionHistory;
  if (!Array.isArray(history) || history.length === 0)
    return `<p class="debugger-muted">No instructions executed yet.</p>`;
  return `<ol class="debugger-history-list">${history.slice(-24).map((entry) => {
    const label = instructionDescription(entry);
    const outcome = entry.skipped
      ? "skipped (condition not met)"
      : entry.outcome !== null && entry.outcome !== undefined
        ? `outcome = ${entry.outcome}`
        : "applied";
    return `<li><strong>#${escapeHtml(entry.step)}</strong> <code>${escapeHtml(label)}</code> <small>${escapeHtml(outcome)}</small></li>`;
  }).join("")}</ol>`;
}

function boundedRows(values, limit = 48) {
  return [...values].sort((a, b) => b.probability - a.probability).slice(0, limit);
}

function renderState(snapshot) {
  const state = snapshot?.state;
  if (!state)
    return `<p class="debugger-muted">Waiting for simulator state.</p>`;
  const amplitudes = boundedRows((state.amplitudes ?? []).filter((row) => row.probability > 1e-14));
  const probabilities = boundedRows(Object.entries(state.probabilities ?? {}).map(([basis, probability]) => ({ basis, probability })));
  const measurements = Array.isArray(state.measurementRecords) && state.measurementRecords.length
    ? `<pre>${escapeHtml(JSON.stringify(state.measurementRecords.slice(0, 8), null, 2))}</pre>`
    : `<p class="debugger-muted">No per-shot measurement records are available at this step.</p>`;
  return `
    <div class="debugger-state-summary">${state.registers?.length ?? snapshot.qubits ?? "?"} qubits · ${state.executionMode ?? "unitary"} state</div>
    <div class="debugger-dynamic-grid">
      <section class="debugger-last-outcome"><h4>Measurement outcome</h4>${renderLastMeasurement(snapshot)}</section>
      <section class="debugger-classical-register"><h4>Classical registers</h4>${renderClassicalRegisters(snapshot)}</section>
    </div>
    <div class="debugger-state-columns">
      <section><h4>Amplitudes${amplitudes.length ? ` (${amplitudes.length}${state.amplitudes?.length > amplitudes.length ? ` of ${state.amplitudes.length}` : ""})` : ""}</h4>
        ${amplitudes.length ? `<ol>${amplitudes.map((row) => `<li><code>|${escapeHtml(row.basis)}⟩</code> ${Number(row.real).toFixed(5)} ${Number(row.imag) < 0 ? "−" : "+"} ${Math.abs(Number(row.imag)).toFixed(5)}i <small>p=${Number(row.probability).toFixed(5)}</small></li>`).join("")}</ol>` : `<p class="debugger-muted">No non-zero amplitudes.</p>`}
      </section>
      <section><h4>Basis probabilities${probabilities.length ? ` (${probabilities.length}${Object.keys(state.probabilities ?? {}).length > probabilities.length ? ` of ${Object.keys(state.probabilities).length}` : ""})` : ""}</h4>
        ${probabilities.length ? `<ol>${probabilities.map((row) => `<li><code>|${escapeHtml(row.basis)}⟩</code> <span>${(row.probability * 100).toFixed(3)}%</span></li>`).join("")}</ol>` : `<p class="debugger-muted">No basis probabilities.</p>`}
      </section>
    </div>
    <section class="debugger-history"><h4>Execution history</h4>${renderExecutionHistory(snapshot)}</section>
    <section class="debugger-measurements"><h4>Measurement results</h4>${measurements}</section>`;
}

function complexText(value) {
  const real = Math.abs(value.real) < 1e-12 ? 0 : value.real;
  const imag = Math.abs(value.imag) < 1e-12 ? 0 : value.imag;
  return `${real.toFixed(3)}${imag < 0 ? " − " : " + "}${Math.abs(imag).toFixed(3)}i`;
}

function renderDensityMatrix(matrix, subsystem) {
  const basisLabels = Array.from({ length: matrix.length }, (_, basis) =>
    `|${basis.toString(2).padStart(subsystem.length, "0")}⟩`);
  return `<div class="entanglement-density-scroll"><table class="entanglement-density-matrix" aria-label="Reduced density matrix for ${subsystem.map(qubitLabel).join(", ")}"><thead><tr><th></th>${basisLabels.map((label) => `<th>${label}</th>`).join("")}</tr></thead><tbody>${matrix.map((row, rowIndex) =>
    `<tr><th>${basisLabels[rowIndex]}</th>${row.map((value) => `<td>${complexText(value)}</td>`).join("")}</tr>`).join("")}</tbody></table></div>`;
}

function qubitLabel(qubit) {
  return `q[${qubit}]`;
}

function stateSignature(state, qubits) {
  return `${qubits}:${state.executionMode ?? ""}:${JSON.stringify(
    state.amplitudes.map(({ real, imag }) => [real, imag]),
  )}`;
}

function renderEntanglementMap({
  snapshot,
  qubits,
  totalSteps,
  selectedQubits,
  view,
  analysisCache,
}) {
  const state = snapshot?.state;
  let amplitudes = null;
  let analysis = null;
  let analysisError = null;
  if (state?.stateVectorAvailable) {
    try {
      amplitudes = amplitudesFromSnapshot(state, qubits);
      if (amplitudes) {
        const signature = stateSignature(state, qubits);
        if (analysisCache.signature !== signature) {
          analysisCache.signature = signature;
          analysisCache.analysis = null;
          analysisCache.error = null;
          try {
            analysisCache.analysis = analyzePureState(amplitudes, qubits);
          } catch (error) {
            analysisCache.error = error instanceof Error ? error.message : String(error);
          }
        }
        analysis = analysisCache.analysis;
        analysisError = analysisCache.error;
      }
    } catch (error) {
      analysisError = error instanceof Error ? error.message : String(error);
    }
  }

  const selected = [...selectedQubits].filter((qubit) => qubit < qubits).sort((a, b) => a - b);
  const selectedSet = new Set(selected);
  const complement = Array.from({ length: qubits }, (_, qubit) => qubit)
    .filter((qubit) => !selectedSet.has(qubit));
  const nodePositions = Array.from({ length: qubits }, (_, qubit) => {
    const angle = -Math.PI / 2 + (2 * Math.PI * qubit) / qubits;
    return { qubit, x: 320 + 235 * Math.cos(angle), y: 160 + 108 * Math.sin(angle) };
  });
  const positions = new Map(nodePositions.map((node) => [node.qubit, node]));
  const epsilon = entanglementEpsilon();
  const edges = analysis?.pairwiseNegativities.filter((pair) => pair.negativity > epsilon) ?? [];
  const links = edges.map(({ first, second, negativity }) => {
    const start = positions.get(first);
    const end = positions.get(second);
    return `<line class="entanglement-edge${selectedSet.has(first) || selectedSet.has(second) ? " selected" : ""}" x1="${start.x.toFixed(2)}" y1="${start.y.toFixed(2)}" x2="${end.x.toFixed(2)}" y2="${end.y.toFixed(2)}"><title>${qubitLabel(first)} ↔ ${qubitLabel(second)} · negativity ${negativity.toFixed(4)}</title></line>`;
  }).join("");
  const nodes = nodePositions.map(({ qubit, x, y }) => {
    const entropy = analysis?.nodeEntropies[qubit];
    const status = entropy === undefined
      ? "unknown"
      : entropy > epsilon ? "entangled" : "separable";
    return `<g class="entanglement-node ${status}${selectedSet.has(qubit) ? " selected" : ""}" data-qubit="${qubit}" role="button" tabindex="0" aria-label="${qubitLabel(qubit)}, ${status === "unknown" ? "state information unavailable" : status === "entangled" ? "entangled with the complement" : "separable from the complement"}" transform="translate(${x.toFixed(2)} ${y.toFixed(2)})"><circle r="23"></circle><text y="4">${qubitLabel(qubit)}</text><title>${qubitLabel(qubit)} · ${status === "unknown" ? "unknown" : `${status} with complement; entropy ${entropy.toFixed(4)} bits`}</title></g>`;
  }).join("");

  let inspection = `<p class="entanglement-muted">Select one or more qubits to inspect the subsystem.</p>`;
  if (selected.length > 0) {
    const selectedNames = selected.map(qubitLabel).join(", ");
    const complementNames = complement.length ? complement.map(qubitLabel).join(", ") : "none";
    const executionPosition = snapshot?.programCounter ?? 0;
    const circuitPosition = snapshot?.operation
      ? `${instructionDescription(snapshot.operation)} just executed`
      : snapshot?.currentInstruction
        ? `${instructionDescription(snapshot.currentInstruction)} next`
        : "Circuit complete";
    let reduction = `<p class="entanglement-muted">Reduced density matrix and entropy are unavailable without an exact state vector.</p>`;
    if (analysisError) {
      reduction = `<p class="entanglement-error" role="alert">Entanglement analysis unavailable: ${escapeHtml(analysisError)}</p>`;
    } else if (amplitudes && selected.length <= 6) {
      const density = reducedDensityMatrix(amplitudes, qubits, selected);
      const entropy = vonNeumannEntropy(density);
      const label = state.executionMode === "dynamic"
        ? "Exact for this debugger trajectory; not an ensemble result."
        : "Exact pure-state entanglement entropy (numerical precision limited).";
      reduction = `
        <div class="entanglement-metric"><span>Bipartition entropy S(A) = S(B)</span><strong>${entropy.toFixed(6)} bits</strong></div>
        <p class="entanglement-method">${label}</p>
        ${renderDensityMatrix(density, selected)}`;
    } else if (amplitudes) {
      reduction = `<p class="entanglement-muted">Reduced matrices are currently limited to subsystems of six qubits or fewer.</p>`;
    }
    const pairs = analysis
      ? analysis.pairwiseNegativities.filter(({ first, second }) => selectedSet.has(first) || selectedSet.has(second))
      : [];
    const pairwise = analysis
      ? `<ul class="entanglement-pair-list">${pairs.map(({ first, second, negativity }) =>
        `<li>${qubitLabel(first)} ↔ ${qubitLabel(second)}: ${negativity > epsilon ? `entangled (negativity ${negativity.toFixed(6)})` : "no pairwise entanglement detected"}</li>`).join("") || "<li>No pairs in this register.</li>"}</ul>`
      : `<p class="entanglement-muted">Pairwise entanglement is unavailable without an exact state vector.</p>`;
    inspection = `
      <div class="entanglement-inspection-meta">
        <p><strong>Selected subsystem:</strong> ${escapeHtml(selectedNames)}</p>
        <p><strong>Complement:</strong> ${escapeHtml(complementNames)}</p>
        <p><strong>Simulation:</strong> step ${executionPosition} / ${totalSteps} · ${escapeHtml(circuitPosition)}</p>
        <p><strong>Result:</strong> ${amplitudes ? state.executionMode === "dynamic" ? "Exact single-trajectory state" : "Exact state vector" : "Unavailable"}</p>
      </div>
      ${reduction}
      <h5>Pairwise entanglement (two-qubit negativity)</h5>
      <p class="entanglement-method">Edges are shown only for positive two-qubit negativity. Correlations alone do not create an edge; multipartite entanglement can exist without pairwise edges.</p>
      ${pairwise}`;
  }

  const informationStatus = analysis
    ? state.executionMode === "dynamic"
      ? "Exact debugger trajectory (not a mixed-state ensemble)"
      : "Exact pure state"
    : analysisError
      ? `Unavailable · ${analysisError}`
      : "Unknown · exact state vector unavailable";
  return `
    <section class="entanglement-map-panel" aria-label="Quantum entanglement map">
      <div class="entanglement-header">
        <div><h3>Entanglement Map</h3><span class="entanglement-state-label">${escapeHtml(informationStatus)}</span></div>
        <div class="entanglement-view-controls">
          <button type="button" data-entanglement-action="zoomIn" aria-label="Zoom in">+</button>
          <button type="button" data-entanglement-action="zoomOut" aria-label="Zoom out">−</button>
          <button type="button" data-entanglement-action="resetView">Reset view</button>
        </div>
      </div>
      <div class="entanglement-legend">
        <span class="separable">Separable from complement</span><span class="entangled">Entangled with complement</span><span class="unknown">Unknown</span><span class="edge-key">Pairwise entanglement edge</span>
      </div>
      <svg class="entanglement-graph" viewBox="0 0 640 320" role="img" aria-label="Interactive graph of qubit entanglement">
        <g class="entanglement-viewport" transform="translate(${view.x} ${view.y}) scale(${view.scale})">${links}${nodes}</g>
      </svg>
      <div class="entanglement-qubit-selector" aria-label="Select qubits">
        ${nodePositions.map(({ qubit }) =>
          `<label><input type="checkbox" data-qubit-toggle="${qubit}" ${selectedSet.has(qubit) ? "checked" : ""} ${!selectedSet.has(qubit) && selected.length >= 6 ? "disabled" : ""}><span>${qubitLabel(qubit)}</span></label>`).join("")}
      </div>
      <div class="entanglement-inspection"><h4>Subsystem inspection</h4>${inspection}</div>
    </section>`;
}

export function mountDebuggerPanel({ container, api, editor, model }) {
  const root = document.createElement("div");
  root.className = "qstudio-debugger-root";
  container.replaceChildren(root);
  let metadata = null;
  let currentSnapshot = null;
  let currentBreakpoints = [];
  let controller;
  let pollTimer = null;
  let decorationIds = [];
  let editorDecorationKey = null;
  let circuitDecorationKey = null;
  let circuitSvg = null;
  let source = model?.getValue() ?? "";
  let languageId = model?.getLanguageId() ?? "";
  let initializing = false;
  let disposed = false;
  const selectedQubits = new Set([0]);
  const graphView = { scale: 1, x: 0, y: 0 };
  const entanglementCache = { signature: null, analysis: null, error: null };
  const lineToOperation = new Map();
  const onChange = (data) => {
    currentSnapshot = data.snapshot;
    currentBreakpoints = data.breakpoints;
    render(data);
    syncEditor();
    syncCircuit();
    if (currentSnapshot?.status === "running")
      startPolling();
    else
      stopPolling();
  };

  controller = new DebuggerUiController(api, onChange);

  function syncEditor() {
    if (!editor || !metadata || !currentSnapshot)
      return;
    const decorations = [];
    const activeLocation = currentSnapshot.currentLocation;
    const activeLine = currentSnapshot.status === "running" || currentSnapshot.status === "paused"
      ? activeLocation?.kind === "source" ? activeLocation.line : null
      : null;
    const breakpointKey = [...currentBreakpoints].sort((a, b) => a - b).join(",");
    const nextDecorationKey = `${activeLine ?? ""}|${currentSnapshot.status}|${breakpointKey}`;
    if (nextDecorationKey === editorDecorationKey)
      return;
    editorDecorationKey = nextDecorationKey;
    if (activeLine) {
      decorations.push({
        range: new window.monaco.Range(activeLine, 1, activeLine, 1),
        options: { isWholeLine: true, className: "qstudio-debug-current-line" },
      });
    }
    const mappingByIndex = new Map(metadata.sourceMappings.map((mapping) => [mapping.operationIndex, mapping]));
    for (const operationIndex of currentBreakpoints) {
      const mapping = mappingByIndex.get(operationIndex);
      if (!mapping)
        continue;
      decorations.push({
        range: new window.monaco.Range(mapping.line, 1, mapping.line, 1),
        options: {
          isWholeLine: false,
          glyphMarginClassName: "qstudio-debug-breakpoint-glyph",
          hoverMessage: { value: `Source-line breakpoint · operation ${operationIndex + 1}` },
        },
      });
    }
    decorationIds = editor.deltaDecorations(decorationIds, decorations);
    if (activeLine)
      editor.revealLineInCenterIfOutsideViewport(activeLine);
  }

  function syncCircuit() {
    const svg = document.querySelector(".circuit-svg");
    const currentIndex = currentSnapshot?.currentLocation?.operationIndex;
    const isActive = currentSnapshot?.status === "running" || currentSnapshot?.status === "paused";
    const nextDecorationKey = `${isActive ? currentIndex ?? "" : ""}`;
    if (svg === circuitSvg && nextDecorationKey === circuitDecorationKey)
      return;
    circuitSvg = svg;
    circuitDecorationKey = nextDecorationKey;
    svg?.querySelectorAll(".operations > .gate-group").forEach((operation, index) => {
      operation.classList.toggle(
        "qstudio-debug-current-operation",
        currentIndex === index && isActive,
      );
    });
  }

  function controlState(snapshot) {
    return getDebuggerControlState(snapshot?.status, snapshot?.programCounter ?? 0, metadata?.totalSteps ?? 0);
  }

  function render(data = {}) {
    if (disposed)
      return;
    const snapshot = data.snapshot ?? currentSnapshot;
    const status = snapshot?.status ?? (data.error ? "error" : "idle");
    const controls = controlState(snapshot);
    const instruction = snapshot?.currentInstruction;
    const sourceLocation = snapshot?.currentLocation?.kind === "source"
      ? `Source line ${snapshot.currentLocation.line}`
      : snapshot?.currentLocation?.kind === "instruction"
        ? `Instruction ${snapshot.currentLocation.operationIndex + 1} (no source mapping)`
        : "No current instruction";
    const breakpointIndex = snapshot?.currentLocation?.operationIndex ?? snapshot?.programCounter ?? 0;
    const breakpointEntries = currentBreakpoints.map((operationIndex) => {
      const mapping = metadata?.sourceMappings.find((entry) => entry.operationIndex === operationIndex);
      return mapping
        ? `<li>Source line ${mapping.line} · operation ${operationIndex + 1}</li>`
        : `<li>Instruction ${operationIndex + 1} · no source mapping</li>`;
    }).join("");
    const statusClass = status === "error" ? "error" : status;
    root.innerHTML = `
      <div class="debugger-integration-header">
        <div><h3>Quantum Debugger</h3><span class="debugger-status ${statusClass}">${escapeHtml(status)}</span></div>
        <span>${snapshot ? `Step ${snapshot.programCounter} / ${metadata?.totalSteps ?? 0}` : "Preparing session"}</span>
      </div>
      <div class="debugger-integration-controls">
        <button data-action="run" ${controls.run ? "" : "disabled"}>Run</button>
        <button data-action="pause" ${controls.pause ? "" : "disabled"}>Pause</button>
        <button data-action="resume" ${controls.resume ? "" : "disabled"}>Resume</button>
        <button data-action="stepForward" ${controls.stepForward ? "" : "disabled"}>Step Forward</button>
        <button data-action="stepBack" ${controls.stepBack ? "" : "disabled"}>Step Back</button>
        <button data-action="stop" ${controls.stop ? "" : "disabled"}>Stop</button>
        <button data-action="reset" ${controls.reset ? "" : "disabled"}>Reset</button>
      </div>
      <div class="debugger-current-instruction">
        <strong>${escapeHtml(instructionDescription(instruction))}</strong>
        <span>${escapeHtml(sourceLocation)}</span>
      </div>
      <section class="debugger-timeline">
        <label for="qstudio-debugger-timeline">Execution timeline</label>
        <input id="qstudio-debugger-timeline" type="range" min="0" max="${metadata?.totalSteps ?? 0}" value="${snapshot?.programCounter ?? 0}" ${controls.timeline ? "" : "disabled"} aria-label="Debugger timeline" />
        <div class="debugger-timeline-labels"><span>0 · Initial state</span><span>${metadata?.totalSteps ?? 0} · Complete</span></div>
      </section>
      ${renderEntanglementMap({
        snapshot,
        qubits: metadata?.qubits ?? snapshot?.state?.registers?.length ?? 0,
        totalSteps: metadata?.totalSteps ?? 0,
        selectedQubits,
        view: graphView,
        analysisCache: entanglementCache,
      })}
      <section class="debugger-breakpoints">
        <div class="debugger-breakpoint-controls">
          <label for="qstudio-breakpoint-index">Instruction breakpoint</label>
          <input id="qstudio-breakpoint-index" type="number" min="0" max="${Math.max(0, (metadata?.totalSteps ?? 1) - 1)}" value="${Math.min(breakpointIndex, Math.max(0, (metadata?.totalSteps ?? 1) - 1))}" ${controls.breakpoint && metadata?.totalSteps ? "" : "disabled"} />
          <button data-action="toggleBreakpoint" ${controls.breakpoint && metadata?.totalSteps ? "" : "disabled"}>${currentBreakpoints.includes(breakpointIndex) ? "Remove breakpoint" : "Toggle breakpoint"}</button>
        </div>
        <p>Click a mapped Monaco gutter marker for a source-line breakpoint. Unmapped locations are instruction-only.</p>
        <ul>${breakpointEntries || `<li class="debugger-muted">No breakpoints</li>`}</ul>
      </section>
      ${data.error ? `<div class="debugger-error" role="alert">${escapeHtml(data.error)}</div>` : ""}
      ${status === "error" || status === "stopped"
        ? `<div class="debugger-notice">${status === "error" ? "Execution failed. Reset or load another program to start again." : "Execution stopped; the current snapshot is retained for inspection."}</div>`
        : ""}
      <section class="debugger-state-inspector"><h3>State Inspector</h3>${renderState(snapshot)}</section>`;

    root.querySelectorAll("[data-action]").forEach((button) => {
      button.addEventListener("click", () => {
        const action = button.dataset.action;
        const payload = action === "toggleBreakpoint"
          ? { operationIndex: Number(root.querySelector("#qstudio-breakpoint-index")?.value) }
          : {};
        void controller.dispatch(action, payload).catch((error) => {
          render({ snapshot: currentSnapshot, error: error instanceof Error ? error.message : String(error) });
          syncEditor();
          syncCircuit();
        });
      });
    });
    root.querySelector("#qstudio-debugger-timeline")?.addEventListener("change", (event) => {
      void controller.dispatch("goToStep", { step: Number(event.target.value) }).catch((error) => {
        render({ snapshot: currentSnapshot, error: error instanceof Error ? error.message : String(error) });
      });
    });

    const renderSelection = () => render({ snapshot: currentSnapshot });
    const toggleQubit = (qubit) => {
      if (selectedQubits.has(qubit)) {
        selectedQubits.delete(qubit);
      } else if (selectedQubits.size < 6) {
        selectedQubits.add(qubit);
      }
      renderSelection();
    };
    root.querySelectorAll("[data-qubit-toggle]").forEach((input) => {
      input.addEventListener("change", () => toggleQubit(Number(input.dataset.qubitToggle)));
    });
    root.querySelectorAll(".entanglement-node").forEach((node) => {
      node.addEventListener("click", () => {
        if (dragMoved) {
          dragMoved = false;
          return;
        }
        toggleQubit(Number(node.dataset.qubit));
      });
      node.addEventListener("keydown", (event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          toggleQubit(Number(node.dataset.qubit));
        }
      });
    });
    root.querySelectorAll("[data-entanglement-action]").forEach((button) => {
      button.addEventListener("click", () => {
        switch (button.dataset.entanglementAction) {
          case "zoomIn":
            graphView.scale = Math.min(2.8, graphView.scale * 1.2);
            break;
          case "zoomOut":
            graphView.scale = Math.max(0.65, graphView.scale / 1.2);
            break;
          case "resetView":
            graphView.scale = 1;
            graphView.x = 0;
            graphView.y = 0;
            break;
        }
        root.querySelector(".entanglement-viewport")?.setAttribute(
          "transform",
          `translate(${graphView.x} ${graphView.y}) scale(${graphView.scale})`,
        );
      });
    });
    const graph = root.querySelector(".entanglement-graph");
    let dragStart = null;
    let dragMoved = false;
    graph?.addEventListener("pointerdown", (event) => {
      if (event.button !== 0)
        return;
      dragStart = { x: event.clientX, y: event.clientY, viewX: graphView.x, viewY: graphView.y };
      dragMoved = false;
      graph.setPointerCapture?.(event.pointerId);
    });
    graph?.addEventListener("pointermove", (event) => {
      if (!dragStart)
        return;
      const bounds = graph.getBoundingClientRect();
      const scaleX = 640 / Math.max(1, bounds.width);
      const scaleY = 320 / Math.max(1, bounds.height);
      const deltaX = (event.clientX - dragStart.x) * scaleX / graphView.scale;
      const deltaY = (event.clientY - dragStart.y) * scaleY / graphView.scale;
      dragMoved ||= Math.abs(deltaX) + Math.abs(deltaY) > 2;
      graphView.x = dragStart.viewX + deltaX;
      graphView.y = dragStart.viewY + deltaY;
      root.querySelector(".entanglement-viewport")?.setAttribute(
        "transform",
        `translate(${graphView.x} ${graphView.y}) scale(${graphView.scale})`,
      );
    });
    const finishDrag = () => { dragStart = null; };
    graph?.addEventListener("pointerup", () => {
      finishDrag();
      if (dragMoved)
        setTimeout(() => { dragMoved = false; }, 0);
    });
    graph?.addEventListener("pointercancel", () => {
      finishDrag();
      dragMoved = false;
    });
    graph?.addEventListener("wheel", (event) => {
      event.preventDefault();
      graphView.scale = Math.max(0.65, Math.min(2.8, graphView.scale * (event.deltaY < 0 ? 1.1 : 1 / 1.1)));
      root.querySelector(".entanglement-viewport")?.setAttribute(
        "transform",
        `translate(${graphView.x} ${graphView.y}) scale(${graphView.scale})`,
      );
    }, { passive: false });
  }

  async function toggleMappedBreakpoint(line) {
    const operationIndex = lineToOperation.get(line);
    if (operationIndex === undefined)
      return;
    try {
      await controller.dispatch("toggleBreakpoint", { operationIndex });
    } catch (error) {
      render({ snapshot: currentSnapshot, error: error instanceof Error ? error.message : String(error) });
    }
  }

  function renderInitialError(error) {
    const message = error instanceof Error ? error.message : String(error);
    const notice = /unsupported|conditional|classical/i.test(message)
      ? "This program uses a dynamic instruction or construct that is not supported by the step debugger."
      : "This program could not be compiled into a debugger session.";
    root.innerHTML = `<div class="debugger-error" role="alert">${escapeHtml(message)}</div><div class="debugger-notice">${notice}</div>`;
  }

  function startPolling() {
    if (pollTimer || !controller.session)
      return;
    pollTimer = setInterval(() => {
      void controller.refresh().catch((error) => {
        render({ snapshot: currentSnapshot, error: error instanceof Error ? error.message : String(error) });
      });
    }, 120);
  }

  function stopPolling() {
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  const editorMouseSubscription = editor?.onMouseDown?.((event) => {
    const glyphTarget = window.monaco?.editor?.MouseTargetType?.GUTTER_GLYPH_MARGIN;
    if (glyphTarget === undefined || event.target.type !== glyphTarget)
      return;
    const line = event.target.position?.lineNumber;
    if (!Number.isInteger(line) || !lineToOperation.has(line))
      return;
    event.event.preventDefault();
    void toggleMappedBreakpoint(line);
  });
  editor?.updateOptions?.({ glyphMargin: true });

  async function initialize() {
    if (initializing || disposed)
      return;
    initializing = true;
    try {
      metadata = await api.create(source, languageId);
      if (disposed)
        return;
      lineToOperation.clear();
      for (const mapping of metadata.sourceMappings) {
        if (!lineToOperation.has(mapping.line))
          lineToOperation.set(mapping.line, mapping.operationIndex);
      }
      controller.session = metadata;
      controller.snapshot = metadata.snapshot;
      controller.publish();
    } catch (error) {
      renderInitialError(error);
    } finally {
      initializing = false;
    }
  }

  void initialize();

  return {
    controller,
    async reload(nextModel) {
      source = nextModel?.getValue() ?? "";
      languageId = nextModel?.getLanguageId() ?? "";
      metadata = null;
      currentSnapshot = null;
      currentBreakpoints = [];
      lineToOperation.clear();
      controller.clear();
      decorationIds = editor?.deltaDecorations?.(decorationIds, []) ?? [];
      editorDecorationKey = null;
      selectedQubits.clear();
      selectedQubits.add(0);
      graphView.scale = 1;
      graphView.x = 0;
      graphView.y = 0;
      entanglementCache.signature = null;
      entanglementCache.analysis = null;
      entanglementCache.error = null;
      syncCircuit();
      initializing = false;
      await initialize();
    },
    dispose() {
      disposed = true;
      stopPolling();
      editorMouseSubscription?.dispose();
      decorationIds = editor?.deltaDecorations?.(decorationIds, []) ?? [];
      editorDecorationKey = null;
      circuitSvg = null;
      circuitDecorationKey = null;
      entanglementCache.signature = null;
      entanglementCache.analysis = null;
      entanglementCache.error = null;
      syncCircuit();
      controller.clear();
    },
    syncViews() {
      syncEditor();
      syncCircuit();
    },
  };
}

let integrationStarted = false;
let monacoWaitTimer = null;
let monacoWaitAttempts = 0;

function initializeUiIntegration() {
  if (!document.body || !window.silq?.debugger || integrationStarted)
    return;
  if (!window.monaco?.editor) {
    if (!monacoWaitTimer) {
      monacoWaitTimer = setInterval(() => {
        monacoWaitAttempts++;
        if (window.monaco?.editor) {
          clearInterval(monacoWaitTimer);
          monacoWaitTimer = null;
          initializeUiIntegration();
        } else if (monacoWaitAttempts >= 300) {
          clearInterval(monacoWaitTimer);
          monacoWaitTimer = null;
          console.error("Quantum debugger UI could not connect because Monaco did not initialize.");
        }
      }, 100);
    }
    return;
  }
  integrationStarted = true;
  let activeDashboard = null;
  let mounted = null;
  let activeModel = null;
  let activeSignature = null;
  let modelSubscriptions = [];
  let changeTimer = null;

  const currentEditor = () => window.monaco.editor.getEditors?.()[0] ?? null;
  const currentModel = () => currentEditor()?.getModel?.() ?? null;
  const signatureFor = (model) => model ? `${model.uri?.toString?.() ?? ""}\n${model.getLanguageId()}\n${model.getValue()}` : "";
  const clearMounted = () => {
    if (mounted) {
      mounted.dispose();
      mounted = null;
    }
    activeDashboard = null;
  };
  const connectModel = (model) => {
    modelSubscriptions.forEach((subscription) => subscription.dispose());
    modelSubscriptions = [];
    activeModel = model;
    activeSignature = signatureFor(model);
    const refreshFromModel = () => {
      clearTimeout(changeTimer);
      changeTimer = setTimeout(() => {
        const current = currentModel();
        if (current !== activeModel)
          connectModel(current);
        const nextSignature = signatureFor(current);
        if (nextSignature !== activeSignature) {
          activeSignature = nextSignature;
          if (mounted)
            void mounted.reload(current);
        }
      }, 250);
    };
    if (model?.onDidChangeContent) {
      modelSubscriptions.push(model.onDidChangeContent(refreshFromModel));
    }
    if (model?.onDidChangeLanguage)
      modelSubscriptions.push(model.onDidChangeLanguage(refreshFromModel));
  };
  const syncDashboard = () => {
    const editor = currentEditor();
    const model = editor?.getModel?.() ?? null;
    if (model !== activeModel)
      connectModel(model);
    const dashboard = document.querySelector(".debugger-dashboard");
    if (!dashboard) {
      if (activeDashboard)
        clearMounted();
      return;
    }
    if (dashboard === activeDashboard && dashboard.querySelector(".qstudio-debugger-root")) {
      mounted?.syncViews();
      return;
    }
    clearMounted();
    activeDashboard = dashboard;
    if (!model) {
      dashboard.textContent = "Open a source file to start debugging.";
      return;
    }
    mounted = mountDebuggerPanel({
      container: dashboard,
      api: window.silq.debugger,
      editor,
      model,
    });
  };
  const observer = new MutationObserver(syncDashboard);
  observer.observe(document.body, { childList: true, subtree: true });
  const editor = currentEditor();
  editor?.onDidChangeModel?.(() => {
    connectModel(currentModel());
    syncDashboard();
  });
  connectModel(currentModel());
  syncDashboard();
  setInterval(syncDashboard, 300);
}

if (typeof window !== "undefined" && typeof document !== "undefined") {
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", initializeUiIntegration, { once: true });
  else
    initializeUiIntegration();
}
