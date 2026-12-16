// Actual's developer mode, for graft try. Each run gets a fresh copy of the sample budget in a throwaway
// folder, the sample user "me" (time zone Pacific/Pago_Pago), a stored sample ntfy token, and a simulated
// ntfy.sh: notifications are recorded with ntfy's answer, never sent.
import * as actual from "@actual-app/api";
import { actualSurface } from "./surface.js";
import { openActual, USER } from "./host.js";

async function devMode() {
  const app = await openActual();
  const { graft } = app;
  return {
    surface: graft,
    user: USER,
    actions: {
      "add-account": {
        does: 'Add an account, as the user would in Actual: --add-account \'{"name":"Prepaid Expenses","offBudget":false,"balance":0}\' (balance in cents)',
        run: async ({ name, offBudget = false, balance = 0, ...rest } = {}) => {
          const extra = Object.keys(rest);
          if (extra.length) throw new Error(`--add-account takes name, offBudget and balance, not ${extra.join(", ")}`);
          if (typeof name !== "string" || !name.trim()) throw new Error('--add-account needs a name, as in --add-account \'{"name":"Prepaid Expenses"}\'');
          if (typeof offBudget !== "boolean" || !Number.isInteger(balance)) throw new Error("offBudget is true or false, and balance a whole number of cents");
          if ((await actual.getAccounts()).some((a) => a.name === name)) throw new Error(`There's already an account named "${name}"`);
          await actual.createAccount({ name, offbudget: offBudget }, balance);
          return { "Account added": { name, offBudget, balance } };
        },
      },
      "add-transaction": {
        does: 'Add a transaction by account name, as the user would in Actual: --add-transaction \'{"account":"Car Loan","date":"2026-11-20","amount":45000,"payee":"Capital One"}\' (amount in cents; category, by name, only on on-budget accounts; notes)',
        run: async ({ account, date, amount, payee, category, notes, ...rest } = {}) => {
          const extra = Object.keys(rest);
          if (extra.length) throw new Error(`--add-transaction takes account, date, amount, payee, category and notes, not ${extra.join(", ")}`);
          const accounts = await actual.getAccounts();
          const found = accounts.find((a) => a.name === account);
          if (!found) throw new Error(`--add-transaction needs the name of an account in account. The accounts: ${accounts.map((a) => a.name).join(", ")}`);
          if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('--add-transaction needs date as "YYYY-MM-DD"');
          if (!Number.isInteger(amount)) throw new Error("--add-transaction needs amount, a whole number of cents: -4500 is $45.00 spent");
          for (const [key, value] of Object.entries({ payee, category, notes })) {
            if (value !== undefined && typeof value !== "string") throw new Error(`--add-transaction's ${key} should be a string`);
          }
          let categoryId;
          if (category !== undefined) {
            if (found.offbudget) throw new Error(`${account} is off-budget, so its transactions have no category. Leave category out`);
            const categories = await actual.getCategories();
            categoryId = categories.find((c) => c.name === category)?.id;
            if (!categoryId) throw new Error(`There's no category named "${category}". The categories: ${categories.map((c) => c.name).join(", ")}`);
          }
          await actual.addTransactions(found.id, [{ date, amount, payee_name: payee, category: categoryId, notes, cleared: true }]);
          return { "Transaction added": { account, date, amount, ...(payee && { payee }), ...(category && { category }), ...(notes && { notes }) } };
        },
      },
      datadog: {
        does: 'Make the simulated Datadog log intake refuse every request with 503, or accept again: --datadog \'{"down":true}\'',
        run: async ({ down, ...rest } = {}) => {
          if (Object.keys(rest).length || typeof down !== "boolean") throw new Error('--datadog takes { "down": true } or { "down": false }');
          app.logs.down = down;
          return { Datadog: down ? "down: it answers 503 until --datadog '{\"down\":false}'" : "up: it accepts logs again" };
        },
      },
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
        ...(app.logs.length && {
          "Logs sent to Datadog (simulated)": app.logs.map(({ url, keyed, body, status }) => ({
            url, status: status < 400 ? `${status}, accepted` : `${status}, refused`,
            key: keyed ? "DD-API-KEY: the owner's key, added by Actual" : "(no key, or not the owner's)",
            logs: (() => { try { return JSON.parse(body); } catch { return body; } })(),
          })),
        }),
        ok: app.sent.every((n) => n.status < 400),
      };
    },
    close: app.close,
  };
}

export default actualSurface({ devMode });
