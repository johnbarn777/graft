// <graft-panel src="/graft">: the screens for a person's Graft features, over panel()'s API on the app's server.
// One file with no imports, so a page can load it as it is, and a bundler as graft-sdk/panel.
//
// Everything that a feature or an agent wrote is put in as text, never as HTML, and always inside `theirs`: a shaded
// box that nothing else uses. So it can't pass for the app's words or these, whatever it says.

/** Every text of the panel. To translate it, replace them before it is shown: Object.assign(text, { run: "Los" }). */
export const text = {
  waiting: "Waiting for you",
  features: "Features",
  commands: "Commands",
  install: "Install from code",
  keys: "Keys",
  activity: "Activity",
  legend: "Shaded text may be a feature's or an agent's own words. {app} didn't write or check it.",
  unnamed: "no name",
  failed: "This didn't work. Check your connection and try again.",
  signIn: "Sign in to {app} to see your features.",
  retry: "Try again",
  close: "Close",
  cancel: "Cancel",
  wantsInstall: "An agent asks to install {name}",
  why: "Its reason",
  noWhy: "The agent gave no reason.",
  may: "It may",
  noAccess: "No access to your data",
  mayNothing: "It asks for no access to your data.",
  listens: "It runs by itself when",
  adds: "It adds the commands",
  more: "and {n} more",
  tried: "Tried on sample data with",
  untried: "The agent hasn't shown a run that works on sample data.",
  replaces: "It replaces the version you have, and keeps its saved data.",
  readCode: "Read the code",
  allowInstall: "Install",
  refuse: "Don't install",
  tooMany: "It asks for too many things to show, so it can't be installed here.",
  installed: "Installed {name}.",
  refused: "{name} wasn't installed. The agent can see that you said no.",
  wantsRun: "{name} asks for your yes",
  hasYes: "{name} has your yes",
  itWill: "It will do this once",
  standsFor: "That is",
  withThis: "With exactly this",
  tooLong: "Its input is {n} characters, too long to show here, so you can only say no.",
  until: "Asked {at}. Without an answer it lapses {until}.",
  allow: "Allow once",
  deny: "Don't allow",
  allowed: "You allowed this once. It hasn't run yet.",
  againWith: "This runs all of the command {name} once more, with exactly this:",
  again: "Run {name} again now",
  againElsewhere: "It goes ahead the next time {name} does the same thing.",
  takeBack: "Take it back",
  denied: "{name} was not allowed to do this.",
  needsYes: "It stopped to ask for your yes.",
  answer: "Go to the question",
  lastRun: "Last run {at}",
  neverRun: "No run on record",
  whatMay: "What it may do",
  uninstall: "Uninstall",
  sureUninstall: "Uninstall {name}? Its commands stop working at once, and what it saved for itself is deleted.",
  uninstalled: "Uninstalled {name}, and deleted what it had saved for itself. What it did in {app} stays.",
  notRunning: "Not running",
  keptHelp: "Ask whoever made it for a version that works with {app} now, or uninstall it.",
  noKey: "This key isn't stored yet, so what needs it fails.",
  noFeatures: "No features yet. A coding agent can build one for you.",
  connect: "Connect your agent to this MCP server, with the key {app} gives you for agents:",
  orPaste: "Or paste a feature's code under “{install}”.",
  noCommands: "No commands yet. They appear here once you install a feature that has some.",
  moreCommands: "{n} more commands aren't shown.",
  run: "Run",
  fillIn: "Run…",
  optional: "optional",
  yes: "Yes",
  no: "No",
  json: "JSON",
  notJson: "Write this as JSON, like {like}",
  result: "{name} finished",
  runFailed: "{name} didn't finish",
  nothing: "It returned nothing.",
  cut: "This is the start: {shown} of {n} characters.",
  cutRows: "This is the start: {shown} of {n} items.",
  code: "The feature's code",
  codeHelp: "Paste one JavaScript file. Nothing runs or is installed until you have seen what it asks for.",
  check: "Check it",
  badCode: "This can't be installed",
  review: "{name} asks for this",
  key: "New value for {name}",
  keyFor: "Sent only to {domain}. Features can use it, but never see it.",
  stored: "Stored",
  notStored: "Not stored",
  save: "Save",
  remove: "Remove",
  sureRemove: "Remove your {name} key? Features that use it stop working.",
  savedKey: "Saved your {name} key.",
  removedKey: "Removed your {name} key.",
  noActivity: "Nothing yet. Everything a feature does with your data is listed here.",
  didInstall: "Installed",
  didRefuse: "Install refused",
  didUninstall: "Uninstalled",
  didForget: "Everything deleted",
  ok: "Done",
  notOk: "Failed",
  waits: "Waits for your yes",
  internal: "{app} had a problem of its own.",
  read: "Reads",
  write: "Changes data",
  destructive: "Can't be undone",
  net: "Sends data out",
  secret: "Uses your key",
  hook: "Can stop or change it",
  asksFirst: "Asks you each time",
  added: "New",
};

const SECTIONS = ["waiting", "features", "commands", "install", "keys", "activity"];
/** What a feature may do, worst first; the ones a person should think about stand out. */
const LEVELS = ["destructive", "net", "secret", "write", "hook", "read"];
const RISKY = LEVELS.slice(0, 3);
const COLUMNS = 12;

/** An element, with its attributes and children. Strings become text: nothing here ever parses HTML. */
function h(tag, attributes, ...children) {
  const el = document.createElement(tag);
  for (const [name, value] of Object.entries(attributes ?? {})) {
    if (name.startsWith("on")) el.addEventListener(name.slice(2), value);
    else if (value === true) el.setAttribute(name, "");
    else if (value !== false && value !== null && value !== undefined) el.setAttribute(name, value);
  }
  return fill(el, ...children);
}

/** Put these in an element, in place of what's in it. What's null, undefined or false is left out. */
function fill(el, ...children) {
  el.replaceChildren(...children.flat(Infinity).filter((c) => c !== null && c !== undefined && c !== false));
  return el;
}

/** One of the texts, with what goes in its {places}: strings or elements. */
const say = (key, places = {}) => text[key].split(/\{(\w+)\}/).map((part, i) => (i % 2 ? places[part] ?? "" : part));
const theirs = (words) => h("bdi", { class: "theirs", part: "theirs" }, words || text.unnamed);
const number = (n) => n.toLocaleString(document.documentElement.lang || undefined);
function when(at) {
  const date = new Date(at);
  return Number.isNaN(date.getTime()) ? "" : h("time", { datetime: date.toISOString() }, date.toLocaleString(document.documentElement.lang || undefined, { dateStyle: "medium", timeStyle: "short" }));
}

/** Text exactly as it is, with what the eye can't see spelled out: hidden and reordering characters, and long runs of spaces. */
const UNSEEN = /((?:[\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]|(?=[^\n\r\t])\p{Cc})+| {40,})/u;
const exact = (words) =>
  words.split(UNSEEN).map((part, i) => (i % 2 ? h("mark", {}, part[0] === " " ? `${part.length} × U+0020` : [...part].map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, "0")}`).join(" ")) : part));

const isObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const flat = (v) => v === null || typeof v !== "object";

/** A box of a feature's own output. It scrolls inside, so it can't push the page away; focusable, so that keys scroll it too. */
const box = (label, ...children) => h("div", { class: "box", part: "result", tabindex: 0, role: "group", "aria-label": label }, children);

/** Show a value a feature returned: text, a table for a list of flat objects, otherwise JSON. `size` says how long it was before it was cut, in characters, or for a list, `items`. */
function show({ value, text: start, size, items }, label = "") {
  if (start !== undefined) return [box(label, h("pre", { dir: "auto" }, start)), size && h("p", { class: "dim" }, say("cut", { shown: number(start.length), n: number(size) }))];
  const rest = items && h("p", { class: "dim" }, say("cutRows", { shown: number(value.length), n: number(items) }));
  if (value === null || value === undefined || value === "") return h("p", { class: "dim" }, text.nothing);
  const columns = Array.isArray(value) && value.length && value.every((row) => isObject(row) && Object.values(row).every(flat)) ? [...new Set(value.flatMap(Object.keys))] : [];
  if (columns.length && columns.length <= COLUMNS) {
    const cell = (tag, v) => h(tag, tag === "th" ? { scope: "col" } : typeof v === "number" ? { class: "number" } : {}, h("bdi", {}, v === null || v === undefined ? "" : String(v)));
    const rows = value.map((row) => h("tr", {}, columns.map((c) => cell("td", row[c]))));
    return [box(label, h("table", {}, h("thead", {}, h("tr", {}, columns.map((c) => cell("th", c)))), h("tbody", {}, rows))), rest];
  }
  return [box(label, typeof value === "object" ? h("pre", { dir: "auto" }, JSON.stringify(value, null, 2)) : h("pre", { class: "words", dir: "auto" }, String(value))), rest];
}

const levelOf = ({ scope, effect }) => (scope.startsWith("net:") ? "net" : scope.startsWith("secret:") ? "secret" : effect ?? "hook");
const tag = (level, risky = RISKY.includes(level)) => h("span", { class: risky ? "tag risky" : "tag" }, text[level]);

/** What a feature may do, in the app's words, worst first. */
function asksList(asks, secrets) {
  if (!asks.length) return h("p", {}, text.mayNothing);
  const sorted = [...asks].sort((a, b) => LEVELS.indexOf(levelOf(a)) - LEVELS.indexOf(levelOf(b)));
  return h("ul", { class: "asks" }, sorted.map((a) => {
    const missing = a.scope.startsWith("secret:") && secrets.some((s) => `secret:${s.name}` === a.scope && !s.stored);
    return h("li", {}, h("span", { class: "tags" }, tag(levelOf(a)), a.added && tag("added", true)),
      h("span", {}, a.means, " ", h("code", {}, a.scope), a.approval && [" ", h("span", { class: "dim" }, `${text.asksFirst}.`)], missing && h("span", { class: "problem" }, " ", text.noKey)));
  }));
}

/** What a person reads before they install something: the same for an agent's request and for pasted code. */
const review = (r, secrets) => [
  h("h4", {}, text.may), asksList(r.asks, secrets),
  r.events.length > 0 && [h("h4", {}, text.listens), h("ul", {}, r.events.map((means) => h("li", {}, means)))],
  r.commands.length > 0 && [h("h4", {}, text.adds), h("p", { class: "names" }, r.commands.map((c) => [theirs(c), " "]), r.more > 0 && say("more", { n: number(r.more) }))],
  r.replaces && h("p", {}, text.replaces),
];

const LIKE = { object: '{ "a": 1 }', array: '[1, 2]', any: '"text"' };

/** A form field for one of a command's inputs: the element, and `read()` for its value (undefined: left out). */
function field(name, type) {
  const optional = type.endsWith("?");
  const kind = optional ? type.slice(0, -1) : type;
  const id = `f${field.next = (field.next ?? 0) + 1}`;
  const label = h("label", { for: id }, h("bdi", {}, name), (optional || LIKE[kind]) && h("span", { class: "dim" }, ` ${[LIKE[kind] && text.json, optional && text.optional].filter(Boolean).join(", ")}`));
  let input;
  let read = () => (input.value === "" && optional ? undefined : input.value);
  if (kind === "boolean" && !optional) {
    input = h("input", { id, type: "checkbox" });
    return { el: h("div", { class: "field check" }, input, label), read: () => input.checked };
  } else if (kind === "boolean") {
    input = h("select", { id }, h("option", { value: "" }, "–"), h("option", { value: "true" }, text.yes), h("option", { value: "false" }, text.no));
    read = () => (input.value ? input.value === "true" : undefined);
  } else if (kind === "number") {
    input = h("input", { id, type: "number", step: "any", required: !optional });
    read = () => (input.value === "" ? undefined : Number(input.value));
  } else if (LIKE[kind]) {
    input = h("textarea", { id, rows: 2, required: !optional, spellcheck: "false", class: "mono", oninput: () => input.setCustomValidity("") });
    read = () => {
      if (input.value.trim() === "") return undefined;
      try {
        return JSON.parse(input.value);
      } catch {
        input.setCustomValidity(say("notJson", { like: LIKE[kind] }).join(""));
        input.reportValidity();
        throw null;
      }
    };
  } else {
    // Return runs it, as in a one-line field; with Shift it starts a new line.
    input = h("textarea", { id, rows: 1, required: !optional, onkeydown: (event) => event.key === "Enter" && !event.shiftKey && !event.isComposing && (event.preventDefault(), input.form.requestSubmit()) });
  }
  return { el: h("div", { class: "field" }, label, input), read };
}

const CSS = `
:host { display: block; container-type: inline-size; line-height: 1.5; overflow-wrap: anywhere;
  --_accent: var(--graft-accent, #1f5fd0); --_on-accent: var(--graft-on-accent, #fff); --_danger: var(--graft-danger, #cf2318); --_radius: var(--graft-radius, 6px); }
:host([hidden]), [hidden] { display: none !important; }
* { box-sizing: border-box; }
section + section { margin-top: 2.5em; }
h2, h3, h4, p, ul, ol { margin: 0; padding: 0; }
h2 { font-size: 1.2em; font-weight: 650; line-height: 1.3; margin-bottom: .6em; }
h3 { font-size: 1em; font-weight: 600; }
h4 { font-size: .875em; font-weight: 600; margin: 1.1em 0 .3em; }
h4:first-child { margin-top: 0; }
[tabindex="-1"]:focus { outline: none; }
p { max-width: 70ch; }
.dim, code, .legend { color: color-mix(in srgb, currentColor 74%, transparent); }
.dim, .legend { font-size: .875em; }
.legend { margin-bottom: 1.5em; }
code, pre, .mono { font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; font-size: .85em; }
.theirs { display: inline-block; max-width: 100%; overflow: hidden; vertical-align: bottom; padding: 0 .4em; border-radius: calc(var(--_radius) / 2); background: color-mix(in srgb, currentColor 9%, transparent); }
.list { list-style: none; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: var(--_radius); }
.list > li { padding: .9em 1em; }
.list > li + li { border-top: 1px solid color-mix(in srgb, currentColor 14%, transparent); }
.waiting .list { border-color: var(--_accent); }
.row { display: flex; flex-wrap: wrap; gap: .4em 1em; align-items: center; justify-content: space-between; }
.row > :first-child { flex: 1 1 16em; min-width: 0; }
.buttons { display: flex; flex-wrap: wrap; gap: .6em; align-items: center; margin-top: 1em; }
.row .buttons { margin-top: 0; }
.top { flex-wrap: nowrap; } .top > :first-child { flex: 1 1 0; } .top h4 { margin: 0; }
button { font: inherit; font-weight: 550; min-height: 2.4em; padding: .3em .95em; max-width: 100%; border-radius: var(--_radius); border: 1px solid color-mix(in srgb, currentColor 50%, transparent); background: transparent; color: inherit; cursor: pointer; transition: background-color .15s; }
button:hover { background: color-mix(in srgb, currentColor 9%, transparent); }
button.main { background: var(--_accent); border-color: var(--_accent); color: var(--_on-accent); }
button.main:hover { background: color-mix(in srgb, var(--_accent) 86%, #000); }
button.danger { color: color-mix(in srgb, var(--_danger) 80%, currentColor); border-color: currentColor; }
button[aria-disabled] { opacity: .6; cursor: progress; }
:focus-visible { outline: 2px solid color-mix(in srgb, var(--_accent) 75%, currentColor); outline-offset: 2px; }
.asks { list-style: none; display: grid; gap: .5em; }
.asks li { display: grid; grid-template-columns: 9.5em 1fr; gap: .1em 1em; }
ul:not(.asks, .list) { padding-left: 1.2em; }
.tags { display: flex; flex-wrap: wrap; gap: .3em; align-items: start; }
.tag { font-size: .8em; font-weight: 550; line-height: 1.5; padding: .05em .5em; border-radius: 4px; border: 1px solid color-mix(in srgb, currentColor 30%, transparent); white-space: nowrap; }
.risky, .problem { color: color-mix(in srgb, var(--_danger) 80%, currentColor); }
.risky { border-color: currentColor; font-weight: 650; }
.names { display: flex; flex-wrap: wrap; gap: .3em; }
summary { cursor: pointer; padding: .3em 0; }
details[open] > summary { margin-bottom: .3em; }
.small > summary { font-size: .875em; width: fit-content; }
.box { max-height: 26em; overflow: auto; margin-top: .4em; padding: .7em .9em; border-radius: var(--_radius); background: color-mix(in srgb, currentColor 9%, transparent); }
.whole { max-height: none; } .low { max-height: 9em; margin: 0; padding: .35em .6em; }
pre { margin: 0; white-space: pre-wrap; unicode-bidi: isolate; } .words { font: inherit; }
mark { background: none; color: color-mix(in srgb, var(--_danger) 80%, currentColor); border: 1px solid; border-radius: 3px; padding: 0 .25em; margin: 0 .1em; white-space: nowrap; }
table { border-collapse: collapse; font-size: .925em; }
th, td { text-align: start; vertical-align: top; padding: .3em 1.2em .3em 0; overflow-wrap: normal; max-width: 32em; }
th { font-weight: 600; } td { border-top: 1px solid color-mix(in srgb, currentColor 16%, transparent); }
.number { text-align: end; font-variant-numeric: tabular-nums; }
form { display: grid; gap: .8em; }
.gap, .keys form, .row + form { margin-top: 1em; }
.field { display: grid; gap: .25em; max-width: 34em; }
.check { display: flex; gap: .5em; align-items: center; }
label { font-size: .925em; font-weight: 550; }
input, textarea, select { font: inherit; width: 100%; padding: .4em .6em; color: inherit; background: transparent; border: 1px solid color-mix(in srgb, currentColor 55%, transparent); border-radius: var(--_radius); }
textarea { resize: vertical; field-sizing: content; min-height: 2.4em; max-height: 24em; }
.mono { font-size: .85em; } textarea.code { min-height: 9em; } .wide-field { max-width: none; }
input[type=checkbox] { width: 1.15em; height: 1.15em; accent-color: var(--_accent); }
option { color: CanvasText; background: Canvas; }
.note { margin-bottom: 1em; padding: .8em 1em; border: 1px solid color-mix(in srgb, currentColor 20%, transparent); border-radius: var(--_radius); }
.out:not(:empty) { margin-top: 1em; }
.log { list-style: none; } .log li { display: grid; grid-template-columns: 12em minmax(0, 1fr) auto; gap: .1em 1em; padding: .5em 0; font-size: .925em; }
.log li + li { border-top: 1px solid color-mix(in srgb, currentColor 14%, transparent); }
.log .wide { grid-column: 2 / -1; }
.sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@container (max-width: 34em) {
  .asks li, .log li { grid-template-columns: 1fr; } .log .wide { grid-column: auto; }
  .list > li { padding: .8em; }
}
@media (pointer: coarse) { button, input:not([type=checkbox]), select, summary { min-height: 44px; } }
@media (prefers-reduced-motion: reduce) { * { transition: none !important; } }
`;

/** On a server there are no elements: importing this file there does nothing, and the page shows the panel once it's in the browser. */
export class GraftPanel extends (globalThis.HTMLElement ?? class {}) {
  static observedAttributes = ["src", "show"];

  /** How it asks the server. Replace it if your app signs requests in with a header. */
  fetch = this.fetch ?? ((...request) => globalThis.fetch(...request));
  #root = null;
  #live;
  #top;
  #sections = new Map();
  #state = null;
  #asked = 0;

  connectedCallback() {
    if (!this.#root) {
      this.#root = this.attachShadow({ mode: "open" });
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(CSS);
      this.#root.adoptedStyleSheets = [sheet];
      this.#live = h("div", { class: "sr", role: "status" });
      this.#top = h("div");
      this.#root.append(this.#live, this.#top);
    }
    document.addEventListener("graft-change", this.#elsewhere);
    window.addEventListener("focus", this.#look);
    this.refresh();
  }

  disconnectedCallback() {
    document.removeEventListener("graft-change", this.#elsewhere);
    window.removeEventListener("focus", this.#look);
  }

  attributeChangedCallback() {
    if (this.#root) this.refresh();
  }

  #look = () => this.refresh();
  /** Another panel on this page changed something. */
  #elsewhere = (event) => event.target !== this && this.refresh();

  /** Read everything again, as after your app changed something itself. */
  refresh() {
    return this.#read(true);
  }

  /** `quietly`: leave a section alone while the person types in it. */
  async #read(quietly) {
    const asked = ++this.#asked;
    try {
      const state = await this.#ask("state");
      if (asked !== this.#asked) return;
      this.#state = state;
      this.#render(quietly);
    } catch (error) {
      if (asked !== this.#asked) return;
      // A passing problem leaves what's there, with what the person typed.
      if (error.status === 401) {
        this.#sections.forEach(({ el }) => el.remove());
        this.#sections.clear();
      }
      fill(this.#top, h("p", {}, error.status === 401 ? say("signIn", { app: this.#state?.app ?? "" }) : error.message), h("div", { class: "buttons" }, this.#button(text.retry, () => this.refresh())));
    }
  }

  /** Ask the server for something, or have it do something. */
  async #ask(what, input) {
    const src = (this.getAttribute("src") || "/graft").replace(/\/+$/, "");
    const response = await this.fetch(`${src}/${what}`, {
      method: input ? "POST" : "GET", headers: { "x-graft": "1", ...(input && { "content-type": "application/json" }) }, ...(input && { body: JSON.stringify(input) }), credentials: "same-origin", cache: "no-store",
    }).catch(() => null);
    const answer = await response?.json().catch(() => null);
    if (response?.ok && answer) return answer;
    throw Object.assign(new Error(answer?.error ?? text.failed), { status: response?.status, theirs: Boolean(answer?.error) });
  }

  /** Do something, tell the page about it, and show what's there now. */
  async #act(what, input) {
    try {
      return await this.#ask(what, input);
    } finally {
      this.dispatchEvent(new CustomEvent("graft-change", { bubbles: true, composed: true, detail: { action: what, id: input.id ?? null } }));
      await this.#read(false);
    }
  }

  /** A button that does one thing at a time. */
  #button(label, act, kind) {
    const button = h("button", { type: "button", class: kind, part: `button ${kind ?? ""}`, onclick: async () => {
      if (button.hasAttribute("aria-disabled")) return;
      button.setAttribute("aria-disabled", "true");
      try {
        await act();
      } finally {
        button.removeAttribute("aria-disabled");
      }
    } }, label);
    return button;
  }

  /** What went wrong. Its words may be a feature's own. */
  #problem(error) {
    return error.theirs ? box(text.notOk, h("pre", { class: "words", dir: "auto" }, error.message)) : h("p", {}, error.message);
  }

  /** Say what came of an action at the top of its section, and move there: what the person clicked is often gone. */
  #tell(section, ...what) {
    const { note } = this.#sections.get(section) ?? {};
    if (!note) return;
    const close = this.#button(text.close, () => {
      note.hidden = true;
      this.#render();
      this.#sections.get(section)?.title.focus();
    });
    const [head, ...rest] = what.flat();
    fill(note, h("div", { class: "row top" }, h("div", {}, head), close), rest);
    note.hidden = note.parentNode.hidden = false;
    note.focus();
  }

  /** Do something from a section, and say there what came of it. */
  async #do(section, what, input, ...done) {
    try {
      await this.#act(what, input);
      this.#tell(section, h("p", {}, done));
    } catch (error) {
      this.#tell(section, h("p", {}, text.notOk), this.#problem(error));
    }
  }

  /** A button that asks once more, in its own place. */
  #sure(label, question, act) {
    const place = h("div", { class: "buttons" });
    const back = () => (place.replaceChildren(first), first.focus());
    const first = this.#button(label, () => {
      const no = this.#button(text.cancel, back); // Where the focus goes: pressing twice by accident does nothing
      place.replaceChildren(h("span", {}, question), this.#button(label, act, "danger"), no);
      no.focus();
    });
    place.append(first);
    place.addEventListener("keydown", (event) => event.key === "Escape" && !first.isConnected && back());
    return place;
  }

  #render(quietly) {
    const state = this.#state;
    if (!state) return;
    const wanted = (this.getAttribute("show") ?? "").split(/[\s,]+/).filter((name) => SECTIONS.includes(name));
    const { features, notRunning, commands, requests, approvals, log, secrets } = state;
    const parts = {
      waiting: [requests.length + approvals.length > 0, [requests, approvals, secrets], this.#waiting],
      features: [true, [features, notRunning, secrets, state.mcp], this.#features],
      commands: [true, [commands, state.moreCommands], this.#commands],
      install: [true, [], this.#install],
      keys: [secrets.length > 0, secrets, this.#keys],
      activity: [true, log, this.#activity],
    };
    for (const name of SECTIONS) {
      const [any, data, draw] = parts[name];
      if (wanted.length && !wanted.includes(name)) {
        this.#sections.get(name)?.el.remove();
        this.#sections.delete(name);
        continue;
      }
      let section = this.#sections.get(name);
      if (!section) {
        const title = h("h2", { id: name, tabindex: -1 }, text[name]);
        const note = h("div", { class: "note", role: "group", "aria-labelledby": name, tabindex: -1, hidden: true });
        const body = h("div");
        section = { title, note, body, el: h("section", { class: name, part: `section ${name}`, "aria-labelledby": name }, title, note, body) };
        this.#sections.set(name, section);
        this.#root.append(section.el);
      }
      section.el.hidden = !any && section.note.hidden;
      const now = JSON.stringify(data);
      const active = this.#root.activeElement;
      const inside = section.body.contains(active);
      // What didn't change keeps what a person typed and the results they are reading.
      if (now === section.shown || (quietly && inside && active.matches("input, textarea, select"))) continue;
      section.shown = now;
      fill(section.body, draw.call(this, state));
      if (inside) section.title.focus();
    }
    fill(this.#top, this.#root.querySelector("section:not([hidden]) .theirs") && h("p", { class: "legend" }, say("legend", { app: state.app })));
    // Sections made later than others still come in order.
    for (const name of SECTIONS) if (this.#sections.has(name) && wanted.length !== 1) this.#place(name);
  }

  /** Put a section where it belongs, without moving it if it's there: that would lose the focus in it. */
  #place(name) {
    const { el } = this.#sections.get(name);
    const next = SECTIONS.slice(SECTIONS.indexOf(name) + 1).map((n) => this.#sections.get(n)?.el).find(Boolean);
    if (next && !(el.compareDocumentPosition(next) & 4)) next.before(el);
  }

  #waiting({ requests, approvals, secrets }) {
    return requests.length + approvals.length > 0 && h("ul", { class: "list" }, requests.map((r) => h("li", {}, this.#request(r, secrets))), approvals.map((a) => h("li", { "data-id": a.id, tabindex: -1 }, this.#approval(a, (...what) => this.#tell("waiting", ...what), () => {
      const card = this.#card(a.id);
      (card.querySelector("button.main") ?? card).focus();
    }))));
  }

  /** A waiting call's place on the page, or if it's gone, its section's title. */
  #card(id) {
    const { body, title } = this.#sections.get("waiting");
    return body.querySelector(`[data-id="${id}"]`) ?? title;
  }

  #request(r, secrets) {
    const code = h("details", { class: "small", ontoggle: async () => {
      if (!code.open || code.children.length > 1) return;
      const found = await this.#ask("code", { id: r.id }).catch((error) => error);
      if (code.children.length === 1) code.append(h("div", {}, found instanceof Error ? this.#problem(found) : this.#code(found)));
    } }, h("summary", {}, text.readCode));
    return [
      h("h3", {}, say("wantsInstall", { name: theirs(r.name) })),
      h("h4", {}, text.why), r.why ? h("div", { class: "box low", tabindex: 0, role: "group", "aria-label": text.why }, h("bdi", {}, r.why)) : h("p", {}, text.noWhy),
      review(r, secrets),
      r.tried ? [h("h4", {}, text.tried), h("p", {}, h("code", { class: "theirs" }, r.tried))] : h("p", { class: "gap" }, text.untried),
      code,
      r.tooMany && h("p", { class: "problem" }, text.tooMany),
      h("div", { class: "buttons" },
        !r.tooMany && this.#button(text.allowInstall, () => this.#do("waiting", "approveInstall", { id: r.id }, say("installed", { name: theirs(r.name) })), "main"),
        this.#button(text.refuse, () => this.#do("waiting", "denyInstall", { id: r.id }, say("refused", { name: theirs(r.name) })))),
    ];
  }

  #code({ value, text: start, size }) {
    return [box(text.readCode, h("pre", { dir: "ltr" }, exact(value ?? start))), size && h("p", { class: "problem" }, say("cut", { shown: number(start.length), n: number(size) }))];
  }

  /** One call that needs a yes. `tell` shows what came of the answer, and `allowed` moves on to running it after a yes. */
  #approval(a, tell, allowed) {
    const answer = (what, ...done) => async () => {
      try {
        await this.#act(what, { id: a.id });
        if (what === "deny") return tell(h("p", {}, done));
        this.#live.textContent = text.allowed;
        allowed();
      } catch (error) {
        tell(this.#problem(error));
      }
    };
    const yes = a.status === "approved";
    return [
      h("h3", {}, say(yes ? "hasYes" : "wantsRun", { name: theirs(a.feature) })),
      h("h4", {}, text.itWill), h("p", {}, a.label, " ", h("code", {}, a.capability)),
      a.explanation && [h("h4", {}, text.standsFor), h("p", {}, theirs(a.explanation))],
      h("h4", {}, text.withThis), a.input === null ? h("p", { class: "problem" }, say("tooLong", { n: number(a.size) })) : h("div", { class: "box whole" }, h("pre", { dir: "ltr" }, exact(a.input))),
      h("p", yes ? {} : { class: "dim" }, yes ? text.allowed : say("until", { at: when(a.at), until: when(a.expiresAt) })),
      yes ? [a.run && [h("p", {}, say("againWith", { name: theirs(a.run.name) })), h("div", { class: "box whole" }, h("pre", { dir: "ltr" }, exact(a.run.text)))], h("div", { class: "buttons" }, this.#again(a, tell), this.#button(text.takeBack, answer("deny", say("denied", { name: theirs(a.feature) }))))]
        : h("div", { class: "buttons" },
          a.input !== null && this.#button(text.allow, answer("approve"), "main"),
          this.#button(text.deny, answer("deny", say("denied", { name: theirs(a.feature) })))),
    ];
  }

  /** After a yes: run the same command again, with its whole input in view, or if it isn't known, say when the call goes ahead. */
  #again(a, tell) {
    if (!a.run) return h("p", { class: "dim" }, say("againElsewhere", { name: theirs(a.feature) }));
    return this.#button(say("again", { name: theirs(a.run.name) }), async () => tell(await this.#run({ id: a.featureId, command: a.run.command, name: a.run.name }, a.run.input)), "main");
  }

  /** Run a command, and return what to show of it. */
  async #run({ id, command, name }, input) {
    let shown;
    try {
      const result = await this.#act("run", { id, command, input });
      shown = [h("h4", {}, say("result", { name: theirs(name) })), show(result, say("result", { name }).join(""))];
    } catch (error) {
      // The question this very run asked, and whether that is what stopped it: another error must not hide behind it.
      const asked = this.#state?.approvals.find((a) => a.status === "waiting" && a.featureId === id && a.run?.command === command && JSON.stringify(a.run.input) === JSON.stringify(input));
      const stopped = asked && error.message.includes(`(${asked.id})`);
      shown = [h("h4", { class: stopped ? null : "problem" }, say(stopped ? "needsYes" : "runFailed", { name: theirs(name) })), !stopped && this.#problem(error)];
      if (asked && this.#sections.has("waiting")) shown.push(h("div", { class: "buttons" }, this.#button(text.answer, () => this.#card(asked.id).focus(), "main")));
      else if (asked) {
        const place = h("div", { tabindex: -1 });
        const tell = (...what) => fill(place, what).focus();
        fill(place, this.#approval(asked, tell, () => tell(this.#approval({ ...asked, status: "approved" }, tell))));
        shown.push(place);
      }
    }
    this.#live.textContent = shown[0].textContent;
    return shown;
  }

  #features({ app, mcp, features, notRunning, secrets }) {
    const gone = (f) => this.#sure(text.uninstall, say("sureUninstall", { name: theirs(f.name) }), () => this.#do("features", "uninstall", { id: f.id }, say("uninstalled", { name: theirs(f.name), app })));
    const none = features.length + notRunning.length === 0;
    return [
      none && [h("p", {}, text.noFeatures, " ", mcp && say("connect", { app })), mcp && h("p", {}, h("code", {}, new URL(mcp, location.href).href)), h("p", {}, say("orPaste", { install: text.install }))],
      features.length > 0 && h("ul", { class: "list" }, features.map((f) => {
        const levels = LEVELS.filter((level) => f.asks.some((a) => levelOf(a) === level));
        return h("li", {},
          h("div", { class: "row" }, h("div", {}, h("h3", {}, theirs(f.name)), h("p", { class: "dim" }, f.lastRunAt ? say("lastRun", { at: when(f.lastRunAt) }) : text.neverRun)), gone(f)),
          h("details", { class: "small" }, h("summary", {}, text.whatMay, " ", levels.length ? levels.map((level) => [tag(level), " "]) : h("span", { class: "dim" }, text.noAccess)), asksList(f.asks, secrets), f.events.length > 0 && [h("h4", {}, text.listens), h("ul", {}, f.events.map((means) => h("li", {}, means)))]));
      })),
      notRunning.length > 0 && [h("h4", {}, text.notRunning), h("ul", { class: "list" }, notRunning.map((k) => h("li", {}, h("div", { class: "row" }, h("h3", {}, theirs(k.name)), gone(k)), this.#problem({ theirs: true, message: k.error }), h("p", { class: "dim" }, say("keptHelp", { app })))))],
    ];
  }

  #commands({ commands, moreCommands }) {
    if (!commands.length) return h("p", {}, text.noCommands);
    const one = (c) => {
      const out = h("div", { class: "out" });
      const fields = Object.entries(c.input ?? {}).map(([name, type]) => [name, field(name, type)]);
      const run = this.#button(text.run, async () => {
        let input;
        try {
          if (!form.reportValidity()) return;
          input = Object.fromEntries(fields.map(([name, f]) => [name, f.read()]).filter(([, v]) => v !== undefined));
        } catch {
          return;
        }
        const shown = await this.#run(c, input);
        const [head, ...rest] = shown;
        fill(out, h("div", { class: "row top" }, h("div", {}, head), this.#button(text.close, () => fill(out) && run.focus())), rest);
      });
      const form = h("form", { hidden: fields.length > 0, onsubmit: (event) => (event.preventDefault(), run.click()) }, fields.map(([, f]) => f.el), h("div", {}, run));
      const about = [h("h3", {}, theirs(c.name)), c.does && h("p", { class: "dim" }, theirs(c.does))];
      if (!fields.length) return h("li", {}, h("div", { class: "row" }, h("div", {}, about), form), out);
      run.className = "main";
      const open = this.#button(text.fillIn, () => {
        form.hidden = !form.hidden;
        open.setAttribute("aria-expanded", String(!form.hidden));
        if (!form.hidden) form.querySelector("input, textarea, select").focus();
      });
      open.setAttribute("aria-expanded", "false");
      return h("li", {}, h("div", { class: "row" }, h("div", {}, about), open), form, out);
    };
    const ids = [...new Set(commands.map((c) => c.id))];
    const of = (id) => commands.filter((c) => c.id === id);
    return [ids.map((id) => [h("h4", {}, theirs(of(id)[0].feature)), h("ul", { class: "list" }, of(id).map(one))]), moreCommands > 0 && h("p", { class: "dim" }, say("moreCommands", { n: number(moreCommands) }))];
  }

  #install() {
    const out = h("div", { class: "out" });
    const area = h("textarea", { id: "code", class: "mono code", rows: 8, spellcheck: "false", autocomplete: "off", required: true, "aria-describedby": "code-help", oninput: () => fill(out) });
    const check = this.#button(text.check, async () => {
      if (!area.reportValidity()) return;
      const source = area.value;
      let found;
      try {
        found = await this.#ask("inspect", { source });
      } catch (error) {
        fill(out, h("h4", { class: "problem" }, text.badCode), this.#problem(error));
        this.#live.textContent = error.message;
        return;
      }
      const title = h("h3", { tabindex: -1 }, say("review", { name: theirs(found.label) }));
      fill(out, h("div", { class: "note" }, title, review(found, this.#state.secrets), h("div", { class: "buttons" },
        this.#button(text.allowInstall, async () => {
          try {
            await this.#act("install", { source, name: found.name, scopes: [...new Set(found.asks.map((a) => a.scope))] });
            area.value = "";
            fill(out);
            this.#tell("install", h("p", {}, say("installed", { name: theirs(found.label) })));
          } catch (error) {
            this.#tell("install", h("p", {}, text.notOk), this.#problem(error));
          }
        }, "main"),
        this.#button(text.cancel, () => fill(out) && area.focus()))));
      title.focus();
    });
    return [h("div", { class: "field wide-field" }, h("label", { for: "code" }, text.code), h("p", { class: "dim", id: "code-help" }, text.codeHelp), area), h("div", { class: "buttons" }, check), out];
  }

  #keys({ secrets }) {
    return h("ul", { class: "list" }, secrets.map((s) => {
      const id = `key-${s.name}`;
      const input = h("input", { id, type: "password", autocomplete: "off", required: true });
      const save = this.#button(text.save, () => input.reportValidity() && this.#do("keys", "setSecret", { name: s.name, value: input.value }, say("savedKey", { name: s.name })));
      return h("li", {},
        h("div", { class: "row" }, h("div", {}, h("h3", {}, s.name, " ", h("span", { class: "tag" }, s.stored ? text.stored : text.notStored)), h("p", {}, s.does), h("p", { class: "dim" }, say("keyFor", { domain: s.domain }))),
          s.stored && this.#sure(text.remove, say("sureRemove", { name: s.name }), () => this.#do("keys", "setSecret", { name: s.name, value: null }, say("removedKey", { name: s.name })))),
        h("form", { onsubmit: (event) => (event.preventDefault(), save.click()) }, h("div", { class: "field" }, h("label", { for: id }, say("key", { name: s.name })), input), h("div", {}, save)));
    }));
  }

  #activity({ app, log }) {
    if (!log.length) return h("p", {}, text.noActivity);
    const did = { installed: "didInstall", refused: "didRefuse", uninstalled: "didUninstall", forgotten: "didForget" };
    return h("ol", { class: "log" }, log.map((e) => h("li", {},
      h("span", { class: "dim" }, when(e.at)),
      h("span", {}, e.outcome !== "forgotten" && theirs(e.feature), " ", did[e.outcome] ? text[did[e.outcome]] : h("code", {}, e.capability), e.detail && h("span", { class: "dim" }, " ", theirs(e.detail))),
      did[e.outcome] ? "" : h("span", { class: e.ok || e.waiting ? "dim" : "problem" }, e.waiting ? text.waits : e.ok ? text.ok : text.notOk),
      !e.waiting && (e.error || e.internal) && h("span", { class: "wide" }, e.internal ? say("internal", { app }) : theirs(e.error)))));
  }
}

if (globalThis.customElements && !customElements.get("graft-panel")) customElements.define("graft-panel", GraftPanel);
