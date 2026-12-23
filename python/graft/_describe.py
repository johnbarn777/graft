"""Render a surface's contract as GRAFT.md: the whole API, for people and coding agents.

The text matches the Node SDK's, so a feature author sees the same guide
whichever language the host is written in.
"""

from __future__ import annotations

import json
import re

from ._schema_text import SCHEMA_NOTE, is_schema, render_below, render_cell, summary_of
from ._shape import render_shape


def _num(n) -> str:
    """A number as JavaScript's String(n) writes it: 5, not 5.0."""
    return str(int(n)) if float(n).is_integer() else repr(float(n))


def current(items: list):
    """The first one a new feature should use: one that isn't deprecated, if there is any."""
    return next((x for x in items if not x.get("deprecated")), items[0] if items else None)


def _note(x: dict) -> str:
    return f" **Deprecated:** {_cell(x['deprecated'])}" if x.get("deprecated") else ""


def _cell(text: str) -> str:
    """Text for one cell of a table: on one line, with its `|` escaped."""
    return re.sub(r"\\?\|", lambda _: r"\|", re.sub(r"\s*\n\s*", " ", text.strip()))


def render_guide(contract: dict, extend: dict | None = None) -> str:
    extending = extend["name"] if extend else None
    app_capabilities = extend["capabilities"] if extend else []
    app_network = extend.get("network") or [] if extend else []
    app_secrets = extend.get("secrets") or [] if extend else []
    name, about, version, spec = contract["name"], contract["about"], contract["version"], contract["spec"]
    capabilities, events, builtins, network = (
        contract["capabilities"], contract["events"], contract["builtins"], contract["network"])
    secrets = contract.get("secrets") or []
    hooks = contract.get("before") or []
    limits = contract.get("limits")
    limits_rule = (
        f"Each command or event handler may run {_num(limits['ms'] / 1000)} s, use {_num(limits['memoryMB'])} MB and make "
        f"{_num(limits['calls'])} calls ({name} may set other limits for a feature)."
        if limits else "Each command or event handler has a time and memory limit."
    )
    hooks_note = (
        "\n## Before hooks\n\n"
        f"These run before {name} does something, and can stop it or change it. Add a handler to `on` under the "
        "name below; the user must grant its scope (no `needs` entry). Return nothing to let it go ahead, `{ veto: \"why\" }` to stop "
        "it (features after yours don't run; only the first 500 characters of \"why\" are kept, so put the fix "
        "first), or `{ change: { ... } }` with new values for the fields under "
        '"Can change". A value you give replaces the old one whole: to change one item in a list, return the full '
        f'list. {name} checks a change like any input: other fields, unknown fields or wrong types make it '
        "ignore your answer, and so does a handler that fails. Handlers run one at a time, in install order, and "
        f"each sees the changes made before it. Keep them quick: {name} is waiting.\n\n"
        "| Handler | What is about to happen | Can change | Scope |\n| --- | --- | --- | --- |\n"
        + "\n".join(f"| `before.{h['name']}` | {_cell(h['means'])}{_note(h)} | "
                    f"{render_shape(h['changes']) if h['changes'] else 'nothing (veto only)'} | `{h['scope']}` |"
                    for h in hooks) + "\n"
        if hooks else ""
    )
    host_try = [e for e in events if not e["name"].startswith("every.")]
    time_try = [e for e in events if e["name"].startswith("every.")]
    try_cmd = "graft try --extensions" if extending else "graft try"
    home = extending or name
    intro = (
        f"{extending} has a developer mode, and `graft try --extensions` tries extensions in it: it installs yours on "
        f"Graft's surface over a fresh copy of {extending} with sample data, as {extending}'s owner, runs the steps you "
        "give it, and shows what happened. Nothing there touches anyone's real data. Try every change before you hand "
        "the extension over." if extending else
        f"{name} has a developer mode: `graft try` installs your feature on a fresh copy of {name} with sample data, "
        "runs the steps you give it, and shows what happened. Nothing there touches anyone's real data. Try every "
        "change before you hand the feature over.")
    lists = (f"the steps you can use ({extending}'s own, such as a sync, and two for extensions) and an overview of "
             f"{extending}'s sample data" if extending else
             f"{name}'s own steps (such as a sync) and an overview of its sample data")
    try_note = (
        "\n## Trying a feature\n\n"
        f"{intro}\n\n"
        f"- `{'graft new --extensions' if extending else 'graft new'} my-feature.js` writes the template above to a "
        "new file, ready to try.\n"
        f"- `{try_cmd}` lists {lists}.\n"
        f"- `{try_cmd} my-feature.js` installs it and lists its commands and events.\n"
        f"- `{try_cmd} my-feature.js \"Do the thing\" '{{\"note\":\"hi\"}}'` runs a command with JSON input. A command "
        "named this way must come right after the file; anywhere else, use `--run`.\n"
        "- `--run \"Command\" ['{...}']` runs another command. Steps run in the order given, all on the same sample "
        "data, so one run can set up, act and check.\n"
        + (f"- `--install '{{\"file\":\"other.js\"}}'` installs a feature in {extending} for its sample user (the user its audit entries "
           "name), so your "
           "`before.feature.install` handler runs: the step shows whether it was installed or refused, and each "
           "check's answer. Pass the code as `\"source\"` instead of a file, and `\"grant\"` (default `[\"*\"]`) or "
           "`\"origin\"` as the person installing it would.\n"
           "- `--app-run '{\"command\":\"Do the thing\",\"input\":{}}'` runs a command of a feature `--install` "
           "installed, as the sample user. Its calls go to `audit.written`, and each step shows what reached your "
           "extension.\n" if extending else "")
        + (f"- `--call {capabilities[0]['name']} ['{{...}}']` calls one of {name}'s capabilities as the sample user "
           f"would in {name} itself, with no grant or approval. "
           "Use it to look at the sample data, or set it up.\n" if capabilities else "")
        + (f"- `--emit <event> ['{{...}}']` sends one of {name}'s events.\n" if host_try else "")
        + (f"- `--before <hook> ['{{...}}']` asks your before hook, as in `--before {hooks[0]['name']}`.\n" if hooks else "")
        + (f"- `--tick 2027-01-02T21` moves the clock, {extending}'s and Graft's, to 09:00 (or the hour given) of "
           "that day, and the steps after it run then: use it to check what your extension does a day later. "
           "`time.now` gives it in UTC and in the sample user's time zone.\n" if extending else
           "- `--tick 2027-01-01,2027-01-02T21` moves the clock to 09:00 (or the hour given) of each day, in the "
           "sample user's time zone, and fires the scheduled events that are due. "
           "`--zone Europe/London` gives them another zone, to try days its clocks change.\n" if time_try else "")
        + ("- `--approve` says yes, as the user would, to calls waiting for approval, then runs the command again "
           "with the same input; `--deny` says no.\n" if any(c.get("approval") for c in capabilities) else "")
        + "\nThe output shows each step's result, the sample data after the run, your feature's log and every call it "
        "made, and ends with `OK` or `FAILED`. The exit code is 1 if anything failed, even a step whose error you meant "
        "to test: read the error to check it. Every run starts fresh, so ids "
        "differ between runs: in a step's JSON, write `\"$step1.id\"` for the `id` in what step 1 returned, or "
        "`\"$step1.0.id\"` if that's a list. The sample user grants every scope "
        "(`\"*\"`), which never includes network domains or secrets: add them, as in "
        "`--grant \"*,net:<domain>,secret:<name>\"`. `--json` prints the same report as JSON, and "
        f"`--give-back \"why\"` prints your feature as a proposal for {name}'s maintainers. Run `graft` as `npx graft` "
        "in a Node app and `python -m graft` in a Python one, in the folder with "
        f"{home}'s `graft.dev.js` or `graft.dev.py`.\n"
        if contract.get("devMode") else ""
    )
    app_note = (
        f"\n## Capabilities in {extending}\n\n"
        + f"Features installed in {extending} call these. `before.feature.install` names the ones a feature needs, "
        "each with its scope and effect, and each audit entry names the one called. A feature you install with "
        f"`--install` lists the ones it calls in `needs`, like any {extending} feature.\n\n"
        + (f"Features in {extending} may use these network domains, granted as `net:<domain>`: {', '.join(app_network)}."
           if app_network else f"Features in {extending} can't use the network.")
        + (f" Secrets {extending} adds for them: " + ", ".join(f"`{s['name']}` (to {s['domain']})" for s in app_secrets)
           + "." if app_secrets else "")
        + f" {extending} refuses a feature that asks for others before your check sees it."
        + "\n\n| Capability | Does | Scope | Effect | Input |\n| --- | --- | --- | --- | --- |\n"
        + "\n".join(f"| `{c['name']}` | {_cell(c['does'])}{_note(c)} | `{c['scope']}` | {c['effect']} | {render_cell(c['input'])} |"
                    for c in app_capabilities) + "\n" + render_below(app_capabilities)
        if app_capabilities else ""
    )
    example = current(capabilities)
    if example:
        example_call = f"await graft.{example['name']}({'{ /* … */ }' if summary_of(example['input']) else ''})"
    else:
        example_call = "null"
    example_scopes = [example["scope"]] if example else []
    host_events = [e for e in events if not e["name"].startswith("every.")]
    time_events = [e for e in events if e["name"].startswith("every.")]
    has_net = any(b["name"] == "net.fetch" for b in builtins)

    def row(b):
        return f"| `graft.{b['name']}` | {_cell(b['does'])} | {render_shape(b['input'])} |"

    net_decl = (
        f'\n// Domains you call with graft.net.fetch. The user must grant each one as "net:<domain>".\n'
        f'export const network = ["{network[0]}"];\n' if has_net else ""
    ) + (
        f"\n// Keys the user stored with {name}, which it adds to your requests. You never see them.\n"
        f'// The user must grant each one as "secret:<name>". Remove this line if you use none.\n'
        f'export const secrets = ["{secrets[0]["name"]}"];\n' if secrets else ""
    )
    example_event = current(host_events)
    deprecated_rule = (
        "\n- Don't use anything marked **Deprecated** below: it still works, but goes away in a later version. "
        "Use what its note says." if any(x.get("deprecated") for x in [*capabilities, *events, *hooks]) else "")
    first_event = (
        f'\n  "{example_event["name"]}": async (payload) => {{\n    console.log("got", payload);\n  }},\n'
        if host_events else ""
    )
    network_rule = (
        "For the network, use `graft.net.fetch` with domains you declare in `network`."
        if has_net else "There is no network access on this surface."
    )
    approval_mark = " **Needs the user's approval each time.**"
    cap_rows = "\n".join(
        f"| `graft.{c['name']}` | {_cell(c['does'])}{_note(c)}{approval_mark if c.get('approval') else ''}"
        f" | {render_cell(c['input'])} | `{c['scope']}` |" for c in capabilities
    ) or "| — | This surface has no capabilities yet. | | |"
    schema_note = SCHEMA_NOTE if any(is_schema(c["input"]) for c in capabilities) else ""
    approved = ", ".join(f"`graft.{c['name']}`" for c in capabilities if c.get("approval"))
    several = sum(1 for c in capabilities if c.get("approval")) > 1
    approval_note = (
        f"\n**Approval:** {approved} {'need' if several else 'needs'} the user's yes for each call. A call doesn't "
        'wait for it: the first one throws an error containing "waiting for approval", and nothing happens. '
        "The user is shown the call and its input. Let that error end your command; if "
        "you catch it to undo an earlier step, throw it again. Once they approve, running the same command with the "
        "same input makes the same call go through, once. A call from an "
        "event handler asks too, but the handler isn't run again, so its yes is used only when a command "
        'makes the same call. If they say no, the call throws an error containing "said no": don\'t make that '
        "call again.\n"
        if approved else ""
    )
    net_note = (
        f"\n**Network:** {name} allows {', '.join(f'`{d}`' for d in network)}. Only HTTPS on the default port. "
        "Cookies are never sent, responses are capped at 1 MB, and redirects are returned rather than followed. "
        'Network access is never granted by "*": the user grants each domain.\n' if has_net else ""
    ) + (
        f"\n**Secrets:** keys the user stores with {name}. List the ones you use in `secrets`, and pass "
        f'`secret: "<name>"` to `graft.net.fetch`: {name} adds the key to that request, in the header below, and '
        "only for the secret's own domain. Don't set that header yourself. Your feature never sees the key: if a "
        "response repeats it, it reads `[secret]`. If the user hasn't stored it yet, `graft.net.fetch` throws an error that says so, and nothing is sent. "
        'The user grants each secret as `"secret:<name>"`, never by "*".\n\n'
        "| Secret | What it is | Sent only to | Header |\n| --- | --- | --- | --- |\n"
        + "\n".join(f"| `{s['name']}` | {_cell(s['does'])} | `{s['domain']}` | `{s['header']}` |" for s in secrets) + "\n"
        if secrets else ""
    )
    if host_events:
        event_table = "| Event | What it means |\n| --- | --- |\n" + "\n".join(
            f"| `{e['name']}` | {_cell(e['means'])}{_note(e)} |" for e in host_events)
    else:
        event_table = "This surface has no app events yet."
    schedule_note = (
        "\n**Scheduled events** run without anyone using the app. A period missed while the app was down fires "
        "once, not once per missed period: compare `previous` with the current period to catch up. Delivery is at "
        "most once: a handler that fails is not retried, so keep track of finished work in `graft.storage`.\n\n"
        "| Event | When |\n| --- | --- |\n" + "\n".join(f"| `{e['name']}` | {_cell(e['means'])} |" for e in time_events) + "\n"
        if time_events else ""
    )
    scopes_hint = f", for example: `{json.dumps(example_scopes, separators=(',', ':'))}`" if example_scopes else ""
    net_hint = (', plus `"net:<domain>"` for each network domain' if has_net else "") + (
        ' and `"secret:<name>"` for each secret' if secrets else "")
    needs_list = f'"{example["name"]}"' if example else ""

    return f"""# Building features for {name}

{about + chr(10) + chr(10) if about else ""}This file is the complete contract for writing features on {name} (surface version {version}, {spec}).
If you are a coding agent: everything you need is here. Do not guess at APIs not listed below.

## A feature is one JavaScript file

```js
export const name = "My feature";

// Every {name} capability you call must be listed here. Built-ins (time, storage{", net" if has_net else ""}) need no listing.
export const needs = [{needs_list}];
{net_decl}
// Commands appear in {name}'s UI. Declare each one's input with the capability input types:
// {name} shows a form for it, and refuses input that doesn't fit before run is called.
export const commands = {{
  "Do the thing": {{
    does: "One sentence the user sees next to the command.",
    input: {{ note: "string?" }},
    run: async (input) => {{
      const result = {example_call};
      return result;
    }},
  }},
}};

// Event handlers run when something happens in {name}.
export const on = {{{first_event}}};
```

## Rules

- Call {name} only through the global `graft` object: `graft.<capability>(input)`, or `graft.call("<capability>", input)`.
- Every {name} capability you call must be in `needs`, and its scope must be granted at install.
- Capabilities are async: always `await` them. Inputs and results are plain JSON.
- A command is `{{ does, input, run }}`, or just an async function, which takes any input. Declare `input` whenever the command takes one: unknown, missing or mistyped fields are refused, and the error names the field.
- When a command has nothing to do (it already ran, or there's nothing to undo), return a message saying so. Throw only when the user has to change something, and say what.
- What a command returns is shown to the user. Return a short text, or a list of flat objects, which reads as a table.
- There is no `fetch`, `require`, `import`, file system, or timers. {network_rule}
- For the current date and hour, use `graft.time.now()`: the sandbox's own clock may not be in the user's time zone.
- There is no `Intl`, and `toLocaleString` doesn't localize: format numbers and dates yourself.
- To remember things between runs (settings, learned data), use `graft.storage`, not {name}'s own data. Keys are 1–200 characters: letters, digits, `.`, `_`, `:` and `-`.
- `console.log` writes to the feature's log.
- {limits_rule}
- Your feature acts as the user who installed it, and sees only what they can see.
- When several features handle the same event, they run one at a time, in install order. A feature isn't told of changes it made itself, or caused.{deprecated_rule}

## Capabilities

| Call | What it does | Input | Scope |
| --- | --- | --- | --- |
{cap_rows}

Input types: `string`, `number`, `boolean`, `object`, `array`, `any`. A `?` marks an optional field. Unknown fields are rejected.{schema_note}
{render_below(capabilities, "graft.")}{approval_note}
## Built-ins

Available to every feature, with no `needs` entry.

| Call | What it does | Input |
| --- | --- | --- |
{chr(10).join(row(b) for b in builtins)}
{net_note}
## Events

{event_table}
{schedule_note}{hooks_note}{app_note}{try_note}
## Installing

The person installing your feature grants the scopes it needs{scopes_hint}{net_hint}.
Ask only for what you use.
"""
