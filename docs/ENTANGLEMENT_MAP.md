# Quantum Entanglement Map

The debugger's Entanglement Map analyzes the current state-vector snapshot. It
does not estimate entanglement from counts, Bloch vectors, or observed
correlations. The map updates with debugger snapshots, including forward and
backward stepping, reset, and timeline navigation.

## Mathematical methods

- For a selected subsystem \(A\), the map computes
  \(\rho_A = \mathrm{Tr}_{\bar A}(|\psi\rangle\langle\psi|)\) from the complex
  state amplitudes and reports \(S(\rho_A) =
  -\mathrm{Tr}(\rho_A\log_2\rho_A)\). This is an entanglement entropy only
  because the analyzed global state is pure.
- Pair edges use the two-qubit negativity
  \(N(\rho)=(\|\rho^{T_A}\|_1-1)/2\), computed from the negative eigenvalues of
  the pair's partial transpose. An edge is shown only when this measure is
  positive above floating-point tolerance.
- A node is marked entangled when its single-qubit entropy with the rest of the
  pure register is positive; otherwise it is marked separable from the
  complement. This node classification does not imply pairwise entanglement.
  Multipartite states such as GHZ can have entangled nodes and no pairwise
  edges. Correlations alone never produce an edge.

The eigensolver uses a real symmetric Jacobi diagonalization of the standard
realification of a Hermitian matrix. State-vector arithmetic is double
precision; results are exact for the simulator's represented pure state up to
floating-point error, not symbolic or hardware-exact.

## Supported state information

- The native debugger's exact state-vector snapshots are supported, including
  one current trajectory after a dynamic measurement/reset step. Such snapshots
  are labeled as exact for that trajectory, **not** as an ensemble or arbitrary
  mixed-state result.
- When a full normalized state vector is unavailable (for example, empirical
  multi-shot trajectory output), the map marks state information unknown and
  suppresses entropy and pairwise claims.
- Arbitrary mixed-state entanglement measures are not implemented. Pure-state
  entropy must not be interpreted as a mixed-state entanglement measure.
- Reduced density matrices are limited to selected subsystems of six qubits or
  fewer. The simulator currently supports at most twelve qubits. Pairwise
  graph analysis evaluates every two-qubit reduction and is quadratic in the
  number of qubits.

The subsystem selector supports multiple qubits, with a six-qubit cap. The
graph supports selecting nodes, drag-to-pan, wheel zoom, zoom buttons, and
reset-view. Density-matrix basis labels use ascending qubit order, with the
lowest selected qubit as the least-significant bit (the rightmost basis bit).

## Validation

`tests/entanglement_map.test.mjs` independently checks product-state density
matrices, Bell-state entropy and negativity, GHZ multipartite entanglement and
correlated-but-separable pair reductions, and debugger checkpoint restoration.
Run `npm run test:node` for these tests and the existing node test suite.
