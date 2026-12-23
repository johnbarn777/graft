// Developer mode: try a feature on a fresh copy of the host's app with sample
// data, run the steps given in order, and report what happened. `graft try`
// (bin/graft.js) prints the report; conformance runners check it as JSON.

import { zoneProblem } from "./builtins.js";
import { watched } from "./cause.js";
import { hostError } from "./saved.js";

const FLAGS = new Set(["run", "call", "emit", "before", "tick", "grant", "approve", "deny", "json", "zone", "give-back", "request", "host", "help"]);
const ACTION_NAME = /^[a-z][a-z0-9-]*$/;
const MAX_ROUNDS = 5;

export const USAGE = `graft try <feature.js> [steps] [options]

Steps run in the order given, all on the same sample data:
  "Command" ['{json}']         run a command (right after the file)
  --run "Command" ['{json}']   run a command; repeat it to run several
  --call <capability> ['{json}']
                               call one of the app's capabilities as the sample user, to look at
                               or set up the sample data (no grant or approval needed)
  --emit <event> ['{json}']    send one of the app's events to the feature
  --before <action> ['{json}'] ask the feature's before hook
  --tick 2027-01-01[T21],...   move the clock to 09:00 (or the hour given) of each day, in the
                               sample user's time zone, and fire the scheduled events that are due
  --<step> ['{json}']          a step the app adds, such as --sync: run graft try with no file to list them

Options:
  --grant <scope,scope>        what the user grants. Default "*": every scope, never network
                               domains or secrets; add them: --grant "*,net:<domain>,secret:<name>"
  --approve                    say yes to calls waiting for the user's approval, as they would,
                               then run the command again with the same input (up to 5 times)
  --deny                       say no instead, then run the command again once
  --give-back ["why"]          print the proposal for the app's maintainers
  --request <url>              the request it answers, for the proposal
  --zone Europe/London         the sample user's time zone, to try others and days their clocks change
  --json                       print the report as JSON
  --host <file>                the app's graft.dev.js, if it isn't here or in a folder above

Every run starts from a fresh copy of the sample data, so ids differ between runs. In a step's JSON,
"$step1.id" is the id in what step 1 returned, and "$step1.0.id" the first item's, if that's a list:
  --call notes.list --run "Archive" '{"id":"$step1.0.id"}'
Exit code 1 if anything failed: install, a step, or the app's own check of its sample data.

graft try                      list the app's own steps and its sample data
graft new <feature.js>         write GRAFT.md's feature template to a new file, ready to try
graft guide                    print the app's GRAFT.md
graft mcp                      serve guide, try, migrate and request_install to an agent over MCP (stdio)
graft serve                    serve the real app to its signed-in users' agents over MCP (HTTP): the same,
                               and running what they installed. It needs graft.serve.js, which exports the
                               app's surface with authenticate; --port 8484, --listen 127.0.0.1
graft contract                 print the app's contract as JSON: save one for each version you release,
                               graft contract > contracts/1.0.0.json, next to the app's graft.dev.js
graft migrate <feature.js>     print what an agent needs to move a feature to the app's version now:
                               what changed since the contract it was written for (--from 1.0.0,
                               or the one its install request names), and how it was tried

Add --extensions to any of these to work on Graft's own surface on the app, for extensions:
its guide, its template, and --install and --app-run steps that show what reaches them.`;

/** Where in the app's own code an error comes from, as " (file:line)", or "" when that isn't known or said already. */
export function whereOf(error) {
  const own = new URL(".", import.meta.url).href;
  for (let e = error, depth = 0; e?.stack && depth < 5; e = e.cause, depth++) {
    const places = String(e.stack).split("\n").map((line, i) => (i === 0 ? /^(file:\/\/.+):(\d+)$/ : /^\s+at (?:.*\()?(file:\/\/.+?|\/.+?|[A-Za-z]:\\.+?):(\d+)(?::\d+)?\)?$/).exec(line)).filter(Boolean);
    const place = places.find(([, file]) => !file.includes("/node_modules/") && !file.startsWith(own));
    if (!place) continue;
    const file = place[1].startsWith("file://") ? decodeURIComponent(new URL(place[1]).pathname) : place[1];
    return error.message.includes(file) ? "" : ` (${file}:${place[2]})`;
  }
  // Node says where a file doesn't parse only when nobody catches the error.
  return error instanceof SyntaxError && !/module/.test(error.message) ? ". That file or one it imports isn't valid JavaScript: node --check <file> shows the line" : "";
}

const REF = /^\$step(\d+)((?:\.[^.[\]\s][^.[\]]*|\[\d+\])*)$/;
/** What people write for the same thing elsewhere, and hardly as plain text. */
const NEARLY = /^(?:\{\{|\$\{)\s*\$?steps?\W?\d+\S*\s*\}\}?$|^\$steps?[.[]?\d+[.[\]]\S*[a-z_]\S*$/i;
/** "$$step1" is the plain text "$step1". Other text keeps every $. */
const plain = (text) => (text.startsWith("$$") && REF.test(text.replace(/^\$+/, "$")) ? text.slice(1) : text);

/** Replace each string in a step's JSON with what `change` makes of it. */
const eachText = (value, change) =>
  typeof value === "string" ? change(value) : Array.isArray(value) ? value.map((v) => eachText(v, change))
    : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, eachText(v, change)])) : value;

/** Refuse a reference that can't work, before anything runs. */
const checkRefs = (n) => (text) => {
  const ref = REF.exec(text);
  const said = JSON.stringify(text.slice(0, 80));
  if (!ref && NEARLY.test(text)) throw new Error(`Step ${n} has ${said}, which isn't how to use an earlier step's result. Write "$step1.id" for the id in what step 1 returned, or "$step1.0.id" if that's a list`);
  if (ref && !(+ref[1] >= 1 && +ref[1] < n)) throw new Error(`Step ${n} has ${said}, but only a step before it has a result to use${n === 1 ? ", and it's the first" : `: $step1${n > 2 ? ` to $step${n - 1}` : ""}`}. If you mean that text itself, start it with $$`);
  return text;
};

/** What a reference stands for, given each earlier step as the report shows it. */
const valueOf = (done) => (text) => {
  const ref = REF.exec(text);
  if (!ref) return plain(text);
  const step = done[ref[1] - 1];
  if (step.error !== undefined) throw new Error(`Step ${ref[1]} failed, so ${text} stands for nothing`);
  let value = step.result !== undefined ? step.result : step.deliveries ?? step.sections;
  let path = `$step${ref[1]}`;
  for (const key of ref[2].split(/[.[\]]+/).filter(Boolean)) {
    const list = Array.isArray(value);
    const has = list ? /^\d+$/.test(key) && +key < value.length : value && typeof value === "object" && Object.hasOwn(value, key);
    if (!has) {
      const what = list ? `a list of ${value.length}` : value && typeof value === "object" ? `{ ${Object.keys(value).slice(0, 20).join(", ")} }` : JSON.stringify(value).slice(0, 80);
      throw new Error(`${text}: ${path} is ${what}, which has no ${JSON.stringify(key)}${list ? `. Pick an item by its number, from 0: ${path}.0` : ""}`);
    }
    value = value[key];
    path += `.${key}`;
  }
  return value;
};

/** Open the host's developer mode: a fresh surface over sample data. Throws an error naming the fix. */
export async function openDevMode(host) {
  if (typeof host?.devMode !== "function") {
    throw new Error(`${host?.name ?? "This surface"} has no developer mode. Add devMode to surface({ ... }): a function that returns { surface, user }, a new surface over sample data and the sample user`);
  }
  const watch = { made: new Set(), used: new Set() };
  const session = await watched(watch, async () => host.devMode()).catch((error) => {
    throw hostError(`${host.name}'s devMode failed: ${error.message}${whereOf(error)}`, error);
  });
  if (!session || typeof session !== "object" || typeof session.surface?.install !== "function" || typeof session.user !== "string" || !session.user) {
    throw new Error(`${host.name}'s devMode should return { surface, user }: a new surface over sample data, and the sample user's id`);
  }
  const { surface: s, actions = {} } = session;
  // Either it made a surface and restored it, as only the real one is, or it used one that was there before.
  if ([...watch.used].some((other) => other !== s && other !== s.extensions)) {
    await session.close?.();
    s.close?.();
    throw new Error(`${host.name}'s devMode used a surface other than the one it returns, so the app's own code may have reached the real app. Have the app use the new surface before adding sample data: make it, call useSurface(surface) or what your app has for that, then add the data`);
  }
  for (const [name, action] of Object.entries(actions)) {
    if (!ACTION_NAME.test(name) || FLAGS.has(name)) throw new Error(`${host.name}'s devMode step "${name}" should be a lowercase word that graft try doesn't use (not ${[...FLAGS].join(", ")})`);
    if (typeof action?.run !== "function" || typeof action.does !== "string") throw new Error(`${host.name}'s devMode step "${name}" should be { does, run(input) }`);
  }
  return { ...session, actions };
}

/**
 * The feature template from the host's GRAFT.md, named after the file, and the graft try arguments that run it
 * as it is: its example command, granting the network domain and secret the template declares.
 */
export function newFeature(host, file) {
  const base = String(file).split(/[\\/]/).pop().replace(/\.[^.]*$/, "").replace(/[-_.\s]+/g, " ").trim();
  const name = base ? base[0].toUpperCase() + base.slice(1) : "My feature";
  const template = /```js\n([\s\S]*?)```/.exec(host.describe())[1];
  const source = template.replace('export const name = "My feature";', `export const name = ${JSON.stringify(name)};`);
  const { network, secrets } = host.contract;
  const extra = [...(network.length ? [`net:${network[0]}`] : []), ...(secrets.length ? [`secret:${secrets[0].name}`] : [])];
  const args = ["Do the thing", ...(extra.length ? ["--grant", ["*", ...extra].join(",")] : [])];
  const quote = (a) => (/^[\w./:-]+$/.test(a) ? a : `"${a}"`);
  return { name, source, args, next: `graft try ${host._extending ? "--extensions " : ""}${[file, ...args].map(quote).join(" ")}` };
}

/** Read graft try's arguments (after the feature file). Throws an error naming the fix. */
export function parseTryArgs(args, actions = {}) {
  const options = { steps: [], grant: ["*"], approve: false, deny: false, json: false, zone: null, giveBack: null, request: null };
  const rest = [...args];
  const input = (label) => {
    if (!rest.length || !rest[0].startsWith("{")) return {};
    const text = rest.shift();
    try {
      const value = JSON.parse(text);
      if (value && typeof value === "object" && !Array.isArray(value)) return value;
    } catch {}
    throw new Error(`The input after ${label} isn't a JSON object: ${text.slice(0, 80)}. Quote it whole, like '{"note":"hi"}'`);
  };
  const value = (flag, what) => {
    if (!rest.length || rest[0].startsWith("--")) throw new Error(`${flag} needs ${what}`);
    return rest.shift();
  };
  if (rest.length && !rest[0].startsWith("--")) {
    const command = rest.shift();
    options.steps.push({ step: "run", command, input: input(`"${command}"`) });
  }
  while (rest.length) {
    const arg = rest.shift();
    const flag = arg.startsWith("--") ? arg.slice(2) : null;
    if (flag === "run") {
      const command = value("--run", "a command name, like --run \"Do the thing\"");
      options.steps.push({ step: "run", command, input: input(`--run "${command}"`) });
    } else if (flag === "call") {
      const capability = value("--call", "a capability's name, like --call notes.list");
      options.steps.push({ step: "call", capability, input: input(`--call ${capability}`) });
    } else if (flag === "emit") {
      const event = value("--emit", "an event name, like --emit note.saved");
      options.steps.push({ step: "emit", event, payload: input(`--emit ${event}`) });
    } else if (flag === "before") {
      const action = value("--before", "a before hook's name, like --before note.delete");
      options.steps.push({ step: "before", action, payload: input(`--before ${action}`) });
    } else if (flag === "tick") {
      for (const when of value("--tick", "days, like --tick 2027-01-01 or --tick 2027-01-01T21,2027-01-02").split(",")) {
        const m = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{1,2})(?::(\d{2}))?)?$/.exec(when.trim());
        if (!m || +m[2] < 1 || +m[2] > 12 || +m[3] < 1 || +m[3] > 31 || +(m[4] ?? 9) > 23 || +(m[5] ?? 0) > 59) {
          throw new Error(`--tick takes days like 2027-01-01, or with an hour like 2027-01-01T21, separated by commas; "${when}" isn't one`);
        }
        options.steps.push({ step: "tick", day: `${m[1]}-${m[2]}-${m[3]}`, time: `${String(+(m[4] ?? 9)).padStart(2, "0")}:${m[5] ?? "00"}` });
      }
    } else if (flag === "grant") {
      options.grant = value("--grant", 'scopes, like --grant "*,net:example.com"').split(",").map((s) => s.trim()).filter(Boolean);
    } else if (flag === "approve" || flag === "deny" || flag === "json") {
      options[flag] = true;
    } else if (flag === "zone") {
      options.zone = value("--zone", "a time zone, like --zone Europe/London");
      const problem = zoneProblem(options.zone);
      if (problem) throw new Error(`--zone: ${problem}`);
    } else if (flag === "give-back") {
      options.giveBack = rest.length && !rest[0].startsWith("--") ? rest.shift() : "";
    } else if (flag === "request") {
      options.request = value("--request", "the request's URL");
    } else if (flag !== null && Object.hasOwn(actions, flag)) {
      options.steps.push({ step: flag, input: input(`--${flag}`) });
    } else if (flag !== null) {
      const own = Object.keys(actions).map((a) => `--${a}`);
      throw new Error(`Unknown option ${arg}. Steps: --run, --call, --emit, --before, --tick${own.length ? ", " + own.join(", ") : ""}; options: --grant, --approve, --deny, --zone, --give-back, --request, --json`);
    } else {
      throw new Error(`Unexpected "${arg}". To run a command, put --run before it: --run "${arg}"`);
    }
  }
  if (options.approve && options.deny) throw new Error("Pass --approve or --deny, not both");
  options.steps.forEach((step, i) => eachText(step.input ?? step.payload ?? null, checkRefs(i + 1)));
  return options;
}

/** The instant it is `time` ("HH:MM") on `day` ("YYYY-MM-DD") in `zone`, or in the app's own zone. */
export function instantIn(day, time, zone) {
  const [y, m, d] = day.split("-").map(Number);
  const [h, min] = time.split(":").map(Number);
  if (!zone) return new Date(y, m - 1, d, h, min);
  const wanted = Date.UTC(y, m - 1, d, h, min);
  const offsetAt = (t) => {
    const p = Object.fromEntries(new Intl.DateTimeFormat("en-US", { timeZone: zone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" })
      .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
    return Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute) - t;
  };
  let t = wanted - offsetAt(wanted);
  t = wanted - offsetAt(t);
  return new Date(t);
}

const delivered = ({ feature, event, ok, result, error }) => ({
  feature, ...(event !== undefined && { event }), ok, ...(ok ? { result: result ?? null } : { error }),
});
const asked = ({ feature, ok, error, veto, changed }) => ({
  feature, ok, ...(error !== undefined && { error }), ...(veto !== undefined && { veto }), ...(changed && { changed: true }),
});

/** A host step's answer: titled sections to show, and ok: false if the host found a problem. */
function sectionsOf(value) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const { ok, ...sections } = value;
    return { ok: ok !== false, sections };
  }
  return { ok: true, sections: value === undefined ? {} : { Result: value } };
}

/**
 * Try a feature in the host's developer mode. Returns the report; throws (naming the fix) only when the
 * arguments are wrong or the host has no working developer mode. With no source, lists the host's steps
 * and sample data.
 *
 * @param {object} host  A surface with devMode.
 * @param {string | null} source  The feature's code, or null to list.
 * @param {string[]} [args]  graft try's arguments after the file.
 * @param {{ maxSteps?: number, clipStep?: (step: object) => object }} [limits]  For MCP: the most steps taken, and
 *   how each step is cut down as soon as it's done.
 */
export async function tryFeature(host, source, args = [], { maxSteps = Infinity, clipStep = (step) => step } = {}) {
  const session = await openDevMode(host);
  try {
    const options = parseTryArgs(args, session.actions);
    if (options.steps.length > maxSteps) throw new Error(`try takes up to ${maxSteps} steps at a time, and this had ${options.steps.length}. Split them across several calls`);
    const { surface: s, user } = session;
    const sample = async () => (session.show ? sectionsOf(await session.show()) : null);
    if (source == null) {
      if (options.steps.length) throw new Error("Steps need a feature: put its file first, as in graft try my-feature.js --run \"Do the thing\"");
      const shown = await sample();
      return {
        ok: shown?.ok ?? true, app: host.name, user,
        steps: Object.entries(session.actions).map(([name, a]) => ({ step: `--${name}`, does: a.does })),
        ...(shown && { sample: shown.sections }),
      };
    }
    if (options.zone) s.timeZone = () => options.zone;
    const report = { ok: true, user, feature: null, steps: [] };
    let feature;
    try {
      feature = await s.install(source, { user, grant: options.grant });
    } catch (error) {
      return { ...report, ok: false, install: { error: error.message } };
    }
    report.feature = {
      name: feature.name, needs: [...feature.needs],
      commands: s.commands(user).filter((c) => c.id === feature.id).map(({ command, does, input }) => ({ command, does, input })),
      events: [...feature.on],
    };
    const firstCall = s.auditLog.length;
    const waiting = async () => (await s.approvals(user)).filter((a) => a.status === "waiting");
    const fail = () => (report.ok = false);

    const results = [];
    const used = new Set([...JSON.stringify(options.steps).matchAll(/"\$step(\d+)/g)].map((m) => +m[1]));
    for (const given of options.steps) {
      const from = report.steps.length;
      let step = given;
      try {
        for (const part of ["input", "payload"]) if (given[part]) step = { ...given, [part]: eachText(given[part], valueOf(results)) };
      } catch (error) {
        step = null;
        report.steps.push({ ...given, step: Object.hasOwn(session.actions, given.step) ? `--${given.step}` : given.step, ok: false, error: error.message });
        fail();
      }
      if (step) await runStep(step);
      results.push(used.has(results.length + 1) ? report.steps.at(-1) : null);
      for (let i = from; i < report.steps.length; i++) report.steps[i] = clipStep(report.steps[i]);
    }

    async function runStep(step) {
      if (step.step === "run") {
        for (let round = 0; ; round++) {
          const done = { step: "run", command: step.command, input: step.input };
          try {
            report.steps.push({ ...done, ok: true, result: (await feature.run(step.command, step.input)) ?? null });
            break;
          } catch (error) {
            report.steps.push({ ...done, ok: false, error: error.message });
          }
          const answer = options.approve ? "approve" : options.deny && round === 0 ? "deny" : null;
          const calls = await waiting();
          if (!answer || !calls.length || round === MAX_ROUNDS) {
            fail();
            break;
          }
          const answered = [];
          for (const { id } of calls) {
            const { capability, input } = await s[answer](id);
            answered.push({ capability, input });
          }
          report.steps.push({ step: answer, answered });
        }
      } else if (step.step === "call") {
        const done = { step: "call", capability: step.capability, input: step.input };
        try {
          report.steps.push({ ...done, ok: true, result: await s._callAs(user, step.capability, step.input) });
        } catch (error) {
          report.steps.push({ ...done, ok: false, error: error.message });
          fail();
        }
      } else if (step.step === "emit") {
        const done = { step: "emit", event: step.event, payload: step.payload };
        try {
          if (step.event.startsWith("every.")) throw new Error(`${step.event} is a scheduled event: use --tick with a day to fire it`);
          if (!Object.hasOwn(s.events, step.event)) throw new Error(`${s.name} has no event "${step.event}". Its events: ${Object.keys(s.events).join(", ") || "none"}`);
          const deliveries = (await s.emit(step.event, step.payload, { user })).map(delivered);
          report.steps.push({ ...done, ok: deliveries.every((d) => d.ok), deliveries });
        } catch (error) {
          report.steps.push({ ...done, ok: false, error: error.message });
        }
        if (!report.steps.at(-1).ok) fail();
      } else if (step.step === "before") {
        const done = { step: "before", action: step.action, payload: step.payload };
        try {
          const r = await s.before(step.action, step.payload, { user });
          const deliveries = r.deliveries.map(asked);
          report.steps.push({ ...done, ok: deliveries.every((d) => d.ok), result: { payload: r.payload, vetoed: r.vetoed && { feature: r.vetoed.feature, reason: r.vetoed.reason }, deliveries } });
        } catch (error) {
          report.steps.push({ ...done, ok: false, error: error.message });
        }
        if (!report.steps.at(-1).ok) fail();
      } else if (step.step === "tick") {
        const zone = await s._zoneOf(user);
        const at = instantIn(step.day, step.time, zone);
        s.now = () => at;
        const deliveries = (await s.tick()).map(delivered);
        report.steps.push({ step: "tick", day: step.day, time: step.time, zone, ok: deliveries.every((d) => d.ok), deliveries });
        if (!report.steps.at(-1).ok) fail();
      } else {
        const done = { step: `--${step.step}`, input: step.input };
        try {
          const { ok, sections } = sectionsOf(await session.actions[step.step].run(step.input));
          report.steps.push({ ...done, ok, sections });
        } catch (error) {
          report.steps.push({ ...done, ok: false, error: error.message });
        }
        if (!report.steps.at(-1).ok) fail();
      }
    }

    report.waiting = (await waiting()).map(({ capability, input }) => ({ capability, input }));
    const shown = await sample();
    if (shown) {
      report.sample = shown.sections;
      if (!shown.ok) fail();
    }
    report.log = feature.logs.map((l) => `${l.level}: ${l.text}`);
    report.calls = s.auditLog.slice(firstCall).map((e) => ({ capability: e.capability, ok: e.ok, ms: e.ms, ...(e.deprecated && { deprecated: s.capabilities[e.capability].deprecated }), ...(e.error && { error: e.error }) }));
    if (options.giveBack !== null) report.giveBack = feature.giveBack({ why: options.giveBack || undefined, request: options.request ?? undefined });
    return report;
  } finally {
    await session.close?.();
    session.surface.close?.();
  }
}

const json = (v) => JSON.stringify(v, null, 2);

/** The report as text: one section per step, then what's waiting, the sample data, the log and the calls. */
export function renderReport(report) {
  const out = [];
  const section = (title, body) => out.push(`\n## ${title}\n${typeof body === "string" ? body : json(body)}`);
  const sections = (all) => Object.entries(all).map(([title, v]) => `### ${title}\n${typeof v === "string" ? v : json(v)}`).join("\n");
  if (report.feature === undefined && report.install === undefined) {
    out.push(`# ${report.app}: developer mode`, `Sample user: "${report.user}". Every run starts from a fresh copy of the sample data.`);
    out.push(report.steps.length ? `\nSteps ${report.app} adds:\n${report.steps.map((s) => `  ${s.step.padEnd(14)} ${s.does}`).join("\n")}` : `\n${report.app} adds no steps of its own.`);
    out.push(`\n${USAGE}`);
    if (report.sample) section("Sample data", sections(report.sample));
    return out.join("\n") + "\n";
  }
  if (report.install) {
    section("Install failed", report.install.error);
    out.push("\nFAILED: the feature didn't install.");
    return out.join("\n").trimStart() + "\n";
  }
  const f = report.feature;
  out.push(`Installed "${f.name}" for the sample user "${report.user}" (needs: ${f.needs.join(", ") || "nothing"})`);
  out.push(`Commands: ${f.commands.map((c) => JSON.stringify(c.command) + (c.input ? ` takes ${JSON.stringify(c.input)}` : "")).join(", ") || "none"}`);
  out.push(`Events: ${f.events.join(", ") || "none"}`);
  const failed = [];
  let number = 0;
  report.steps.forEach((s, i) => {
    // Numbered as the steps were given, which is what $step1 counts: an answer and the run after it belong to the same one.
    if (!s.answered && !report.steps[i - 1]?.answered) number++;
    const n = `${number}.`;
    const what = s.step === "run" ? `Run "${s.command}"` : s.step === "call" ? `Call ${s.capability}` : s.step === "emit" ? `Emit ${s.event}` : s.step === "before" ? `Before ${s.action}` : s.step === "tick" ? `Tick to ${s.day} ${s.time} (${s.zone ?? "the app's own time zone"})` : s.step;
    if (s.step === "approve" || s.step === "deny") {
      return section(`${n} ${s.step === "approve" ? "Approved" : "Refused"}, as the user would (--${s.step}); running it again`, s.answered);
    }
    if (!s.ok && !(s.step === "run" && report.steps[i + 1]?.answered)) failed.push(`step ${number} (${what})`);
    if (s.error !== undefined) return section(`${n} ${what}: failed`, s.error);
    if (s.step === "run" || s.step === "call") return section(`${n} ${what}`, s.result);
    if (s.step === "before") return section(`${n} ${what}${s.ok ? "" : ": a handler failed"}`, s.result);
    if (s.deliveries) return section(`${n} ${what}${s.ok ? "" : ": a handler failed"}`, s.deliveries);
    section(`${n} ${what}${s.ok ? "" : ": failed"}`, sections(s.sections) || "(nothing to show)");
  });
  if (report.waiting.length) {
    const asked = report.steps.some((s) => s.step === "approve" || s.step === "deny");
    const ranCommand = report.steps.some((s) => s.step === "run");
    section("Waiting for the user's approval", report.waiting);
    out.push(ranCommand
      ? (asked ? "Only a command that makes the same call again uses an answer." : "Add --approve (or --deny) to answer as the user and run the command again.")
      : "An event handler isn't run again: run a command that makes the same call, with --approve or --deny, to see the answer used.");
  }
  if (report.sample) section("Sample data after the run", sections(report.sample));
  if (report.log.length) section("Feature log", report.log.join("\n"));
  if (report.calls.length) section("Capability calls", report.calls.map((e) => `${e.ok ? "ok  " : "FAIL"} ${e.capability}${e.times ? ` ×${e.times}` : ""} (${e.ms}ms)${e.error ? " — " + e.error : ""}${e.deprecated ? ` — deprecated: ${e.deprecated}` : ""}`).join("\n"));
  if (report.giveBack !== undefined) section("Give back", report.giveBack);
  if (!report.ok && !failed.length) failed.push("the app's check of its sample data");
  out.push(report.ok ? "\nOK: every step worked." : `\nFAILED: ${failed.join(", ")}.`);
  return out.join("\n") + "\n";
}
