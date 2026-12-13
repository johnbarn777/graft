# Graft on Actual Budget

Developer mode for [Actual Budget](https://github.com/actualbudget/actual), built
only on its official API, with no fork. See [RESULTS.md](RESULTS.md) for what an
agent built here and how it held up.

| File | What it is |
| --- | --- |
| [GRAFT.md](GRAFT.md) | The contract. The only thing a feature author (or their agent) needs. |
| [surface.js](surface.js) | The surface: 11 capabilities and one event over Actual's API. |
| [graft.dev.js](graft.dev.js) | Developer mode for `graft try`: a fresh sample budget per run, a `--sync` step, balances and simulated ntfy notifications after each run. |
| [host.js](host.js) | Opens Actual headless on a throwaway copy of the sample budget; simulates bank sync and ntfy.sh. |
| [features/](features) | Six features an agent built from GRAFT.md for real Actual requests. |
| [verify.js](verify.js) | Independent checks of those features. |
| [proposals/](proposals) | A feature given back to maintainers, with real usage. |

```bash
npm install
```

```bash
npx graft try
```

```bash
npx graft try features/5651-tip-merge-v2.js --sync --run "Merge tipped charges" --approve
```

```bash
npx graft try features/9362-defer-prepaid.js "Defer transaction" '{"payee":"State Farm","months":12,"holdingAccount":"Visa"}' --give-back
```

```bash
npx graft try features/9362-defer-prepaid-v3.js --add-account '{"name":"Prepaid Expenses"}' --call budget.month '{"month":"2027-06"}' --run "Defer a payment" '{"payee":"State Farm","date":"2026-10-03","months":12}' --call budget.month '{"month":"2027-06"}'
```

```bash
npx graft guide > GRAFT.md
```

Until phase 7 these runs went through an Actual-only `try.js`; RESULTS.md
still names it where it records what agents used then.
