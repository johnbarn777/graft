// Actual's developer mode, for graft try. Each run gets a fresh copy of the sample budget in a throwaway
// folder, the sample user "me" (time zone Pacific/Pago_Pago), a stored sample ntfy token, and a simulated
// ntfy.sh: notifications are recorded with ntfy's answer, never sent.
import { actualSurface } from "./surface.js";
import { openActual, USER } from "./host.js";

async function devMode() {
  const app = await openActual();
  const { graft } = app;
  return {
    surface: graft,
    user: USER,
    actions: {
      sync: {
        does: "Run a bank sync of new card transactions: before.transactions.import, then transactions.imported",
        run: async () => {
          const { before, changes, vetoed, ignoredChange, imported, deliveries } = await app.bankSync();
          return {
            ...(before.length && { "Before import": before }),
            ...(changes?.length && { "Changed before import (by imported_id)": changes }),
            ...(vetoed && { "Import vetoed": vetoed }),
            ...(ignoredChange && { "Changes to the import were ignored": ignoredChange }),
            "Bank sync imported": imported,
            "Event deliveries": deliveries.map(({ feature, ok, result, error }) => ({ feature, ok, ...(ok ? { result: result ?? null } : { error }) })),
            ok: !ignoredChange && before.every((d) => d.ok) && deliveries.every((d) => d.ok),
          };
        },
      },
    },
    show: async () => {
      const accounts = (await graft.capabilities["accounts.list"].run({}, { user: USER })).map(({ name, offBudget, balance }) => ({ name, offBudget, balance }));
      return {
        Accounts: accounts,
        ...(app.sent.length && {
          "Notifications to ntfy.sh (simulated)": app.sent.map(({ url, headers, body, authorized, status }) => ({
            url, status: status < 400 ? `${status}, delivered` : `${status}, refused`,
            headers: { ...headers, ...(headers.authorization && { authorization: authorized ? "Bearer <your ntfy token, added by Actual>" : "(not your token)" }) }, body,
          })),
        }),
        ok: app.sent.every((n) => n.status < 400),
      };
    },
    close: app.close,
  };
}

export default actualSurface({ devMode });
