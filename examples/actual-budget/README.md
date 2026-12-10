# Graft on Actual Budget

Developer mode for [Actual Budget](https://github.com/actualbudget/actual), built
only on its official API, with no fork. See [RESULTS.md](RESULTS.md) for what an
agent built here and how it held up.

| File | What it is |
| --- | --- |
| [GRAFT.md](GRAFT.md) | The contract. The only thing a feature author (or their agent) needs. |
| [surface.js](surface.js) | The surface: 11 capabilities and one event over Actual's API. |
| [try.js](try.js) | Developer mode: run a feature against a fresh sample budget. |
| [features/](features) | Six features an agent built from GRAFT.md for real Actual requests. |
| [verify.js](verify.js) | Independent checks of those features. |
| [proposals/](proposals) | A feature given back to maintainers, with real usage. |

```bash
npm install
```

```bash
node try.js features/5651-tip-merge.js --sync
```

```bash
node try.js features/9362-defer-prepaid.js "Defer transaction" '{"payee":"State Farm","months":12,"holdingAccount":"Visa"}' --give-back
```
