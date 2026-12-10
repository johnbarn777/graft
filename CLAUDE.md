# Graft

An embeddable library that lets companies open "surfaces" on their apps so users
and their coding agents can safely build features on them. Read
`docs/VISION.md` and `docs/ARCHITECTURE.md` before changing the public API.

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

- `npm test`: node:test suite in `test/`.
- `npm run demo`: end-to-end notes example; regenerates `examples/notes/GRAFT.md`.

Plain ESM JavaScript with JSDoc, no build step. Node >= 20.
