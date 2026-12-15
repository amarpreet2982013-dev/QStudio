import test from "node:test";
import assert from "node:assert/strict";

import {
  amplitudesFromSnapshot,
  analyzePureState,
  partialTransposeNegativity,
  reducedDensityMatrix,
  vonNeumannEntropy,
} from "../dist/renderer/entanglement-math.mjs";
import { DebuggerService } from "../dist/simulator/DebuggerService.js";
import { mountDebuggerPanel } from "../dist/renderer/debugger-integration.mjs";

class TestElement {
  className = "";
  children = [];
  innerHTML = "";

  replaceChildren(...children) {
    this.children = children;
  }

  querySelectorAll() {
    return [];
  }

  querySelector() {
    return null;
  }
}

function stateVector(qubits, occupied) {
  return Array.from({ length: 1 << qubits }, (_, index) => ({
    index,
    real: occupied[index]?.real ?? 0,
    imag: occupied[index]?.imag ?? 0,
  }));
}

function close(actual, expected, tolerance = 1e-9) {
  assert.ok(Math.abs(actual - expected) <= tolerance, `expected ${actual} to equal ${expected}`);
}

test("|00> has pure reductions and no pairwise entanglement", () => {
  const amplitudes = stateVector(2, { 0: { real: 1 } });
  const density = reducedDensityMatrix(amplitudes, 2, [0]);
  close(density[0][0].real, 1);
  close(density[1][1].real, 0);
  close(vonNeumannEntropy(density), 0);

  const analysis = analyzePureState(amplitudes, 2);
  assert.deepEqual(analysis.nodeEntropies, [0, 0]);
  close(analysis.pairwiseNegativities[0].negativity, 0);
});

test("Bell state has one ebit across either single-qubit bipartition", () => {
  const amplitude = 1 / Math.sqrt(2);
  const amplitudes = stateVector(2, {
    0: { real: amplitude },
    3: { real: amplitude },
  });
  const analysis = analyzePureState(amplitudes, 2);
  close(analysis.nodeEntropies[0], 1);
  close(analysis.nodeEntropies[1], 1);
  close(analysis.pairwiseNegativities[0].negativity, 0.5);
  close(vonNeumannEntropy(reducedDensityMatrix(amplitudes, 2, [0, 1])), 0);
});

test("GHZ has multipartite entanglement but separable, correlated two-qubit reductions", () => {
  const amplitude = 1 / Math.sqrt(2);
  const amplitudes = stateVector(3, {
    0: { real: amplitude },
    7: { real: amplitude },
  });
  const analysis = analyzePureState(amplitudes, 3);
  analysis.nodeEntropies.forEach((entropy) => close(entropy, 1));
  analysis.pairwiseNegativities.forEach(({ negativity }) => close(negativity, 0));

  const pairDensity = reducedDensityMatrix(amplitudes, 3, [0, 1]);
  close(pairDensity[0][0].real, 0.5);
  close(pairDensity[3][3].real, 0.5);
  close(pairDensity[0][3].real, 0);
  // The |00>, |11> pair has perfect ZZ correlation, but its partial transpose is positive.
  const zzCorrelation = pairDensity.reduce((sum, row, basis) =>
    sum + row[basis].real * ((basis & 1) === ((basis >> 1) & 1) ? 1 : -1), 0);
  close(zzCorrelation, 1);
  close(partialTransposeNegativity(pairDensity), 0);
});

test("a multi-qubit product state has zero subsystem entropy and pair negativity", () => {
  const amplitude = 0.5;
  const amplitudes = stateVector(3, {
    2: { real: amplitude },
    3: { real: amplitude },
    6: { real: amplitude },
    7: { real: amplitude },
  });
  const analysis = analyzePureState(amplitudes, 3);
  analysis.nodeEntropies.forEach((entropy) => close(entropy, 0));
  analysis.pairwiseNegativities.forEach(({ negativity }) => close(negativity, 0));
  close(vonNeumannEntropy(reducedDensityMatrix(amplitudes, 3, [0, 2])), 0);
});

test("debugger stepping and checkpoint restoration reproduce the analyzed state", async () => {
  const service = new DebuggerService(async () => ({
    qubits: 2,
    operations: [
      { opcode: "h", targets: [0], controls: [] },
      { opcode: "cx", targets: [0, 1], controls: [] },
    ],
  }));
  const created = await service.create(91, "bell");
  assert.deepEqual(analyzePureState(created.snapshot.state.amplitudes, 2).nodeEntropies, [0, 0]);

  const afterH = await service.action(91, created.sessionId, "stepForward");
  afterH.snapshot.state.amplitudes.forEach((amplitude) => {
    close(amplitude.probability, amplitude.index < 2 ? 0.5 : 0);
  });
  analyzePureState(afterH.snapshot.state.amplitudes, 2).nodeEntropies.forEach((entropy) => close(entropy, 0));

  const afterCx = await service.action(91, created.sessionId, "stepForward");
  analyzePureState(afterCx.snapshot.state.amplitudes, 2).nodeEntropies.forEach((entropy) => close(entropy, 1));

  const restored = await service.action(91, created.sessionId, "stepBack");
  assert.equal(restored.snapshot.programCounter, 1);
  analyzePureState(restored.snapshot.state.amplitudes, 2).nodeEntropies.forEach((entropy) => close(entropy, 0));

  const replayed = await service.action(91, created.sessionId, "stepForward");
  replayed.snapshot.state.amplitudes.forEach((amplitude, index) => {
    close(amplitude.real, afterCx.snapshot.state.amplitudes[index].real);
    close(amplitude.imag, afterCx.snapshot.state.amplitudes[index].imag);
  });
  analyzePureState(replayed.snapshot.state.amplitudes, 2).nodeEntropies.forEach((entropy) => close(entropy, 1));
});

test("debugger panel redraws the entanglement graph on forward and backward steps", async () => {
  const originalDocument = globalThis.document;
  const originalWindow = globalThis.window;
  globalThis.document = {
    createElement: () => new TestElement(),
    querySelector: () => null,
    querySelectorAll: () => [],
  };
  globalThis.window = {};

  const service = new DebuggerService(async () => ({
    qubits: 2,
    operations: [
      { opcode: "h", targets: [0], controls: [] },
      { opcode: "cx", targets: [0, 1], controls: [] },
    ],
  }));
  try {
    const api = {
      create: (source, languageId) => service.create(92, source, languageId),
      action: (sessionId, action, payload) => service.action(92, sessionId, action, payload),
    };
    const container = new TestElement();
    const mounted = mountDebuggerPanel({
      container,
      api,
      model: { getValue: () => "bell", getLanguageId: () => "openqasm3" },
    });
    await new Promise((resolve) => setImmediate(resolve));
    assert.match(container.children[0].innerHTML, /Exact pure state/);
    assert.match(container.children[0].innerHTML, /no pairwise entanglement detected/);

    await mounted.controller.dispatch("stepForward");
    assert.match(container.children[0].innerHTML, /Step 1 \/ 2/);
    assert.doesNotMatch(container.children[0].innerHTML, /class="entanglement-edge/);

    await mounted.controller.dispatch("stepForward");
    assert.match(container.children[0].innerHTML, /class="entanglement-edge/);
    assert.match(container.children[0].innerHTML, /1\.000000 bits/);
    assert.match(container.children[0].innerHTML, /negativity 0\.500000/);

    await mounted.controller.dispatch("stepBack");
    assert.match(container.children[0].innerHTML, /Step 1 \/ 2/);
    assert.doesNotMatch(container.children[0].innerHTML, /class="entanglement-edge/);
    mounted.dispose();
  } finally {
    globalThis.document = originalDocument;
    globalThis.window = originalWindow;
    service.delete(92);
  }
});

test("density matrix and state-vector validation reject unsupported input", () => {
  assert.throws(() => reducedDensityMatrix([], 2, [0]), /Expected 4 state amplitudes/);
  assert.throws(
    () => reducedDensityMatrix(stateVector(2, { 0: { real: 0.5 } }), 2, [0]),
    /must be normalized/,
  );
  assert.throws(() => reducedDensityMatrix(stateVector(2, { 0: { real: 1 } }), 2, [0, 0]), /distinct valid qubits/);
  assert.equal(amplitudesFromSnapshot({
    stateVectorAvailable: false,
    amplitudes: stateVector(2, { 0: { real: 1 } }),
  }, 2), null);
});
