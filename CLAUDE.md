# Graft

An embeddable library that lets companies open "surfaces" on their apps so users
and their coding agents can safely build features on them.

**Start with `docs/DESIGN.md`:**
- where things stand;
- the code map;
- the invariants and the decisions behind them;
- the build phases, with the next one ready to start;
- working agreements and pitfalls.

Read `docs/VISION.md` and `docs/ARCHITECTURE.md` before changing the public
API, and `docs/SPEC.md` before changing behavior.

## Principles (these decide close calls)

- **Agent-centric, always.** Most features will be written by agents. GRAFT.md
  must be enough on its own, every error must name the fix, and every step of
  the loop (write, try, give back) must be drivable by an agent.
- **Ease of use is the product.** Every API addition must make the ten-line
  example no longer. Prefer a sensible default over a new option.
- **Three nouns: Surface, Feature, Grant.** Adding a fourth needs a strong case.
- **Errors say what to do next**, in plain words, naming the fix.
- **The sandbox boundary is sacred.** Only JSON strings cross it. Never pass a
  host object or function into QuickJS. Every capability call is checked
  (needs, scope, input shape) and audited.

## Commands

- `npm test`: the node:test suite in `test/`, including every conformance case.
- `npm run conformance`: a readable conformance report. The case format is in
  `conformance/README.md`.
- `npm run demo:panel`: the notes example with `<graft-panel>`, in a browser.
  After changing `src/graft-panel.js`, copy it to `python/graft/`.
- `npm run demo`: the end-to-end notes example. It regenerates
  `examples/notes/GRAFT.md`.
- `node examples/actual-budget/verify.js`: independent checks of the
  agent-built Actual features.
- `python/.venv/bin/python -m unittest discover -s python/tests`: the Python
  SDK's tests: the conformance suite, Node parity, and the broken-SDK harness.
  Set up once with `python3 -m venv python/.venv` and
  `python/.venv/bin/pip install wasmtime`.

## Before you finish a change

- Run `npm test` and the Python tests, and keep the spec and the generated
  GRAFT.md files in step with the code. Behavior changes land in both SDKs.
- For behavior or security changes, add a conformance case and check that it
  fails when the reference SDK is broken in that way.
- Commit locally. Don't push, publish, create remote repos or contact
  maintainers unless the owner asks.

Plain ESM JavaScript with JSDoc, no build step. Node >= 20. The Python SDK in
`python/` needs Python >= 3.11 and wasmtime, nothing else.
