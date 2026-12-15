const MAX_QUBITS = 12;
const MAX_REDUCED_QUBITS = 6;
const ENTANGLEMENT_EPSILON = 1e-10;

function assertQubitCount(qubits) {
  if (!Number.isInteger(qubits) || qubits < 1 || qubits > MAX_QUBITS) {
    throw new Error(`Entanglement analysis supports 1–${MAX_QUBITS} qubits.`);
  }
}

function normalizeAmplitudes(amplitudes, qubits) {
  assertQubitCount(qubits);
  const dimension = 1 << qubits;
  if (!Array.isArray(amplitudes) || amplitudes.length !== dimension) {
    throw new Error(`Expected ${dimension} state amplitudes.`);
  }

  const vector = Array.from({ length: dimension }, () => ({ real: 0, imag: 0 }));
  const seen = new Uint8Array(dimension);
  for (const amplitude of amplitudes) {
    const basisIsValid = typeof amplitude?.basis === "string" &&
      amplitude.basis.length === qubits &&
      /^[01]+$/.test(amplitude.basis);
    const index = Number.isInteger(amplitude?.index)
      ? amplitude.index
      : basisIsValid
        ? Number.parseInt(amplitude.basis, 2)
        : -1;
    if (!Number.isInteger(index) || index < 0 || index >= dimension || seen[index] ||
        !Number.isFinite(amplitude.real) || !Number.isFinite(amplitude.imag)) {
      throw new Error("State amplitudes must have valid basis indices and finite components.");
    }
    seen[index] = 1;
    vector[index] = { real: amplitude.real, imag: amplitude.imag };
  }

  const norm = vector.reduce((sum, amplitude) => sum + amplitude.real ** 2 + amplitude.imag ** 2, 0);
  if (Math.abs(norm - 1) > 1e-8) {
    throw new Error(`State vector must be normalized (squared norm was ${norm}).`);
  }
  return vector;
}

function normalizeSubsystem(qubits, subsystem) {
  if (!Array.isArray(subsystem) ||
      subsystem.length === 0 ||
      subsystem.length > MAX_REDUCED_QUBITS ||
      new Set(subsystem).size !== subsystem.length ||
      subsystem.some((qubit) => !Number.isInteger(qubit) || qubit < 0 || qubit >= qubits)) {
    throw new Error(`Subsystem must contain 1–${MAX_REDUCED_QUBITS} distinct valid qubits.`);
  }
  return [...subsystem].sort((a, b) => a - b);
}

function complexMultiply(left, right, conjugateRight = false) {
  return {
    real: left.real * right.real + (conjugateRight ? left.imag * right.imag : -left.imag * right.imag),
    imag: (conjugateRight ? left.imag * right.real - left.real * right.imag : left.real * right.imag + left.imag * right.real),
  };
}

export function reducedDensityMatrix(amplitudes, qubits, subsystem) {
  const selected = normalizeSubsystem(qubits, subsystem);
  const vector = normalizeAmplitudes(amplitudes, qubits);
  const dimension = 1 << selected.length;
  const selectedMask = selected.reduce((mask, qubit) => mask | (1 << qubit), 0);
  const environments = new Map();

  for (let basis = 0; basis < vector.length; basis++) {
    const environment = basis & ~selectedMask;
    let local = 0;
    selected.forEach((qubit, bit) => {
      if (basis & (1 << qubit))
        local |= 1 << bit;
    });
    let amplitudesForEnvironment = environments.get(environment);
    if (!amplitudesForEnvironment) {
      amplitudesForEnvironment = Array.from({ length: dimension }, () => ({ real: 0, imag: 0 }));
      environments.set(environment, amplitudesForEnvironment);
    }
    amplitudesForEnvironment[local] = vector[basis];
  }

  const matrix = Array.from({ length: dimension }, () =>
    Array.from({ length: dimension }, () => ({ real: 0, imag: 0 })));
  for (const environment of environments.values()) {
    for (let row = 0; row < dimension; row++) {
      const rowAmplitude = environment[row];
      if (rowAmplitude.real === 0 && rowAmplitude.imag === 0)
        continue;
      for (let column = 0; column < dimension; column++) {
        const columnAmplitude = environment[column];
        if (columnAmplitude.real === 0 && columnAmplitude.imag === 0)
          continue;
        const product = complexMultiply(rowAmplitude, columnAmplitude, true);
        matrix[row][column].real += product.real;
        matrix[row][column].imag += product.imag;
      }
    }
  }
  return matrix;
}

function realSymmetricEigenvalues(matrix) {
  const size = matrix.length;
  const work = matrix.map((row) => [...row]);
  const maxIterations = Math.max(32, size * size * 24);
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    let p = 0;
    let q = 1;
    let largest = 0;
    for (let row = 0; row < size; row++) {
      for (let column = row + 1; column < size; column++) {
        const value = Math.abs(work[row][column]);
        if (value > largest) {
          largest = value;
          p = row;
          q = column;
        }
      }
    }
    if (largest < 1e-13)
      break;

    const app = work[p][p];
    const aqq = work[q][q];
    const apq = work[p][q];
    const tau = (aqq - app) / (2 * apq);
    const tangent = tau === 0
      ? 1
      : Math.sign(tau) / (Math.abs(tau) + Math.sqrt(1 + tau ** 2));
    const cosine = 1 / Math.sqrt(1 + tangent ** 2);
    const sine = tangent * cosine;

    for (let index = 0; index < size; index++) {
      if (index === p || index === q)
        continue;
      const aip = work[index][p];
      const aiq = work[index][q];
      work[index][p] = work[p][index] = cosine * aip - sine * aiq;
      work[index][q] = work[q][index] = sine * aip + cosine * aiq;
    }
    work[p][p] = app - tangent * apq;
    work[q][q] = aqq + tangent * apq;
    work[p][q] = work[q][p] = 0;
  }
  return work.map((row, index) => row[index]).sort((a, b) => a - b);
}

function hermitianEigenvalues(matrix) {
  const dimension = matrix.length;
  const realified = Array.from({ length: 2 * dimension }, () => Array(2 * dimension).fill(0));
  for (let row = 0; row < dimension; row++) {
    for (let column = 0; column < dimension; column++) {
      const value = matrix[row][column];
      realified[row][column] = value.real;
      realified[row][column + dimension] = -value.imag;
      realified[row + dimension][column] = value.imag;
      realified[row + dimension][column + dimension] = value.real;
    }
  }
  const duplicated = realSymmetricEigenvalues(realified);
  return Array.from({ length: dimension }, (_, index) =>
    (duplicated[index * 2] + duplicated[index * 2 + 1]) / 2);
}

function validateDensityMatrix(matrix) {
  if (!Array.isArray(matrix) ||
      matrix.length === 0 ||
      matrix.some((row) => !Array.isArray(row) || row.length !== matrix.length)) {
    throw new Error("Density matrix must be a non-empty square matrix.");
  }
  let traceReal = 0;
  let traceImag = 0;
  for (let row = 0; row < matrix.length; row++) {
    for (let column = 0; column < matrix.length; column++) {
      const value = matrix[row][column];
      const conjugate = matrix[column]?.[row];
      if (!Number.isFinite(value?.real) ||
          !Number.isFinite(value?.imag) ||
          !Number.isFinite(conjugate?.real) ||
          !Number.isFinite(conjugate?.imag) ||
          Math.abs(value.real - conjugate.real) > 1e-9 ||
          Math.abs(value.imag + conjugate.imag) > 1e-9) {
        throw new Error("Density matrix must be finite and Hermitian.");
      }
    }
    traceReal += matrix[row][row].real;
    traceImag += matrix[row][row].imag;
  }
  if (Math.abs(traceReal - 1) > 1e-8 || Math.abs(traceImag) > 1e-9) {
    throw new Error("Density matrix must have unit trace.");
  }
  return matrix;
}

export function vonNeumannEntropy(densityMatrix) {
  const eigenvalues = hermitianEigenvalues(validateDensityMatrix(densityMatrix));
  if (eigenvalues.some((eigenvalue) => eigenvalue < -1e-9)) {
    throw new Error("Density matrix must be positive semidefinite.");
  }
  const entropy = -eigenvalues.reduce((sum, eigenvalue) => {
    const probability = Math.max(0, eigenvalue);
    return probability > 1e-14 ? sum + probability * Math.log2(probability) : sum;
  }, 0);
  return Math.abs(entropy) < 1e-14 ? 0 : entropy;
}

export function partialTransposeNegativity(twoQubitDensityMatrix) {
  if (!Array.isArray(twoQubitDensityMatrix) || twoQubitDensityMatrix.length !== 4) {
    throw new Error("Pairwise negativity requires a 4×4 two-qubit density matrix.");
  }
  validateDensityMatrix(twoQubitDensityMatrix);
  if (hermitianEigenvalues(twoQubitDensityMatrix).some((eigenvalue) => eigenvalue < -1e-9)) {
    throw new Error("Pairwise negativity requires a positive semidefinite density matrix.");
  }
  const transposed = Array.from({ length: 4 }, () =>
    Array.from({ length: 4 }, () => ({ real: 0, imag: 0 })));
  for (let row = 0; row < 4; row++) {
    for (let column = 0; column < 4; column++) {
      const firstRow = row & 1;
      const secondRow = row >> 1;
      const firstColumn = column & 1;
      const secondColumn = column >> 1;
      transposed[firstColumn + 2 * secondRow][firstRow + 2 * secondColumn] =
        twoQubitDensityMatrix[row][column];
    }
  }
  const eigenvalues = hermitianEigenvalues(transposed);
  return eigenvalues.reduce((sum, eigenvalue) => sum + Math.max(0, -eigenvalue), 0);
}

export function analyzePureState(amplitudes, qubits) {
  const vector = normalizeAmplitudes(amplitudes, qubits);
  const indexedAmplitudes = vector.map((amplitude, index) => ({ ...amplitude, index }));
  const nodeEntropies = Array.from({ length: qubits }, (_, qubit) =>
    vonNeumannEntropy(reducedDensityMatrix(indexedAmplitudes, qubits, [qubit])));
  const pairwiseNegativities = [];
  for (let first = 0; first < qubits; first++) {
    for (let second = first + 1; second < qubits; second++) {
      const densityMatrix = reducedDensityMatrix(indexedAmplitudes, qubits, [first, second]);
      pairwiseNegativities.push({
        first,
        second,
        negativity: partialTransposeNegativity(densityMatrix),
      });
    }
  }
  return { nodeEntropies, pairwiseNegativities };
}

export function amplitudesFromSnapshot(state, qubits) {
  if (!state?.stateVectorAvailable)
    return null;
  if (!Array.isArray(state.amplitudes) || state.amplitudes.length !== (1 << qubits)) {
    throw new Error("The state vector is marked available but does not contain a complete amplitude array.");
  }
  return normalizeAmplitudes(state.amplitudes, qubits).map((amplitude, index) => ({
    ...amplitude,
    index,
  }));
}

export function entanglementEpsilon() {
  return ENTANGLEMENT_EPSILON;
}
