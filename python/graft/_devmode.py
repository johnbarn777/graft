"""Developer mode: try a feature on a fresh copy of the host's app with sample data, run the steps given in
order, and report what happened. `python -m graft try` prints the report; conformance runners check it as JSON.
The same rules, report and text as src/devmode.js."""

from __future__ import annotations

import json
import re
import traceback
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from ._builtins import maybe_await, zone_problem
from ._cause import watch
from ._errors import HostError
from ._surface import GraftError

FLAGS = ["run", "call", "emit", "before", "tick", "grant", "approve", "deny", "json", "zone", "give-back", "request", "host", "help"]
_ACTION_NAME = re.compile(r"[a-z][a-z0-9-]*")
_TICK = re.compile(r"(\d{4})-(\d{2})-(\d{2})(?:T(\d{1,2})(?::(\d{2}))?)?")
MAX_ROUNDS = 5
OWN_ZONE = "the app's own time zone"

USAGE = """graft try <feature.js> [steps] [options]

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
its guide, its template, and --install and --app-run steps that show what reaches them."""


def where_of(error: BaseException) -> str:
    """Where in the app's own code an error comes from, as " (file:line)", or "" when that isn't known or said already."""
    library = (str(Path(__file__).parent), str(Path(json.__file__).parent.parent), "<")
    for _ in range(5):
        if error is None:
            break
        places = [(f.filename, f.lineno) for f in traceback.extract_tb(error.__traceback__)]
        if isinstance(error, SyntaxError) and error.filename:
            places.append((error.filename, error.lineno))
        for file, line in reversed(places):
            if not file.startswith(library) and "site-packages" not in file:
                return "" if file in str(error) else f" ({file}:{line})"
        error = error.__cause__ or error.__context__
    return ""


_REF = re.compile(r"\$step([0-9]+)((?:\.[^.\[\]\s][^.\[\]]*|\[[0-9]+\])*)")
# What people write for the same thing elsewhere, and hardly as plain text.
_NEARLY = re.compile(r"(?:\{\{|\$\{)\s*\$?steps?\W?\d+\S*\s*\}\}?|\$steps?[.\[]?\d+[.\[\]]\S*[a-z_]\S*", re.I | re.ASCII)


def _plain(text: str) -> str:
    """The text a string stands for: "$$step1" is "$step1", and other text keeps every $."""
    return text[1:] if text.startswith("$$") and _REF.fullmatch("$" + text.lstrip("$")) else text


def _each_text(value, change):
    """Replace each string in a step's JSON with what `change` makes of it."""
    if isinstance(value, str):
        return change(value)
    if isinstance(value, list):
        return [_each_text(v, change) for v in value]
    if isinstance(value, dict):
        return {k: _each_text(v, change) for k, v in value.items()}
    return value


def _check_refs(n: int):
    """Refuse a reference that can't work, before anything runs."""
    def check(text):
        ref, said = _REF.fullmatch(text), json.dumps(text[:80], ensure_ascii=False)
        if not ref and _NEARLY.fullmatch(text):
            raise GraftError(f"Step {n} has {said}, which isn't how to use an earlier step's result. Write \"$step1.id\" for "
                             "the id in what step 1 returned, or \"$step1.0.id\" if that's a list")
        if ref and not 1 <= int(ref[1]) < n:
            raise GraftError(f"Step {n} has {said}, but only a step before it has a result to use"
                             + (", and it's the first" if n == 1 else ": $step1" + (f" to $step{n - 1}" if n > 2 else ""))
                             + ". If you mean that text itself, start it with $$")
        return text
    return check


def _value_of(done: list):
    """What a reference stands for, given each earlier step as the report shows it."""
    def find(text):
        ref = _REF.fullmatch(text)
        if not ref:
            return _plain(text)
        step = done[int(ref[1]) - 1]
        if "error" in step:
            raise GraftError(f"Step {ref[1]} failed, so {text} stands for nothing")
        value = next(step[k] for k in ("result", "deliveries", "sections") if k in step)
        path = f"$step{ref[1]}"
        for key in filter(None, re.split(r"[.\[\]]+", ref[2])):
            if isinstance(value, list):
                if not re.fullmatch("[0-9]+", key) or int(key) >= len(value):
                    raise GraftError(f"{text}: {path} is a list of {len(value)}, which has no {_compact(key)}. Pick an item "
                                     f"by its number, from 0: {path}.0")
                value = value[int(key)]
            elif isinstance(value, dict) and key in value:
                value = value[key]
            else:
                what = f"{{ {', '.join(list(value)[:20])} }}" if isinstance(value, dict) else _compact(value)[:80]
                raise GraftError(f"{text}: {path} is {what}, which has no {_compact(key)}")
            path += f".{key}"
        return value
    return find


async def open_dev_mode(host) -> dict:
    """Open the host's developer mode: a fresh surface over sample data. Raises an error naming the fix."""
    name = getattr(host, "name", None) or "This surface"
    if not callable(getattr(host, "dev_mode", None)):
        raise GraftError(f"{name} has no developer mode. Add dev_mode to surface(...): a function that returns "
                         '{"surface": ..., "user": ...}, a new surface over sample data and the sample user')
    seen = {"made": [], "used": []}
    token = watch.set(seen)
    try:
        session = await maybe_await(host.dev_mode())
    except Exception as error:
        raise HostError(f"{name}'s dev_mode failed: {error}{where_of(error)}") from error
    finally:
        watch.reset(token)
    if (not isinstance(session, dict) or not callable(getattr(session.get("surface"), "install", None))
            or not isinstance(session.get("user"), str) or not session["user"]):
        raise GraftError(f'{name}\'s dev_mode should return {{"surface": ..., "user": ...}}: a new surface over '
                         "sample data, and the sample user's id")
    s = session["surface"]
    # Either it made a surface and restored it, as only the real one is, or it used one that was there before.
    if any(other is not s and other is not s.extensions for other in seen["used"]):
        if callable(session.get("close")):
            await maybe_await(session["close"]())
        s.close()
        raise GraftError(f"{name}'s dev_mode used a surface other than the one it returns, so the app's own code may "
                         "have reached the real app. Have the app use the new surface before adding sample data: make "
                         "it, call use_surface(surface) or what your app has for that, then add the data")
    actions = session.get("actions") or {}
    for key, action in actions.items():
        if not isinstance(key, str) or not _ACTION_NAME.fullmatch(key) or key in FLAGS:
            raise GraftError(f'{name}\'s dev_mode step "{key}" should be a lowercase word that graft try doesn\'t use '
                             f"(not {', '.join(FLAGS)})")
        if not isinstance(action, dict) or not callable(action.get("run")) or not isinstance(action.get("does"), str):
            raise GraftError(f'{name}\'s dev_mode step "{key}" should be {{"does": ..., "run": fn(input)}}')
    return {**session, "actions": actions}


def new_feature(host, file: str) -> dict:
    """The feature template from the host's GRAFT.md, named after the file, and the graft try arguments that run it
    as it is: its example command, granting the network domain and secret the template declares."""
    base = re.sub(r"[-_.\s]+", " ", re.sub(r"\.[^.]*$", "", re.split(r"[\\/]", str(file))[-1])).strip()
    name = base[0].upper() + base[1:] if base else "My feature"
    template = re.search(r"```js\n(.*?)```", host.describe(), re.S).group(1)
    source = template.replace('export const name = "My feature";',
                              f"export const name = {json.dumps(name, ensure_ascii=False)};")
    contract = host.contract
    extra = ([f"net:{contract['network'][0]}"] if contract["network"] else []) + (
        [f"secret:{contract['secrets'][0]['name']}"] if contract["secrets"] else [])
    args = ["Do the thing", *(["--grant", ",".join(["*", *extra])] if extra else [])]

    def quote(a):
        return a if re.fullmatch(r"[\w./:-]+", a, re.ASCII) else f'"{a}"'

    return {"name": name, "source": source, "args": args, "next": "graft try " + ("--extensions " if getattr(host, "_extending", None) else "")
            + " ".join(quote(a) for a in [file, *args])}


def parse_try_args(args, actions=None) -> dict:
    """Read graft try's arguments (after the feature file). Raises an error naming the fix."""
    actions = actions or {}
    options = {"steps": [], "grant": ["*"], "approve": False, "deny": False, "json": False, "zone": None, "give_back": None,
               "request": None}
    rest = list(args)

    def take_input(label):
        if not rest or not rest[0].startswith("{"):
            return {}
        text = rest.pop(0)
        try:
            value = json.loads(text)
            if isinstance(value, dict):
                return value
        except ValueError:
            pass
        raise GraftError(f"The input after {label} isn't a JSON object: {text[:80]}. Quote it whole, like "
                         "'{\"note\":\"hi\"}'")

    def value(flag, what):
        if not rest or rest[0].startswith("--"):
            raise GraftError(f"{flag} needs {what}")
        return rest.pop(0)

    steps = options["steps"]
    if rest and not rest[0].startswith("--"):
        command = rest.pop(0)
        steps.append({"step": "run", "command": command, "input": take_input(f'"{command}"')})
    while rest:
        arg = rest.pop(0)
        flag = arg[2:] if arg.startswith("--") else None
        if flag == "run":
            command = value("--run", 'a command name, like --run "Do the thing"')
            steps.append({"step": "run", "command": command, "input": take_input(f'--run "{command}"')})
        elif flag == "call":
            capability = value("--call", "a capability's name, like --call notes.list")
            steps.append({"step": "call", "capability": capability, "input": take_input(f"--call {capability}")})
        elif flag == "emit":
            event = value("--emit", "an event name, like --emit note.saved")
            steps.append({"step": "emit", "event": event, "payload": take_input(f"--emit {event}")})
        elif flag == "before":
            action = value("--before", "a before hook's name, like --before note.delete")
            steps.append({"step": "before", "action": action, "payload": take_input(f"--before {action}")})
        elif flag == "tick":
            for when in value("--tick", "days, like --tick 2027-01-01 or --tick 2027-01-01T21,2027-01-02").split(","):
                m = _TICK.fullmatch(when.strip())
                if (not m or not 1 <= int(m[2]) <= 12 or not 1 <= int(m[3]) <= 31 or int(m[4] or 9) > 23
                        or int(m[5] or 0) > 59):
                    raise GraftError("--tick takes days like 2027-01-01, or with an hour like 2027-01-01T21, "
                                     f'separated by commas; "{when}" isn\'t one')
                steps.append({"step": "tick", "day": f"{m[1]}-{m[2]}-{m[3]}",
                              "time": f"{int(m[4] or 9):02d}:{m[5] or '00'}"})
        elif flag == "grant":
            options["grant"] = [s.strip() for s in value("--grant", 'scopes, like --grant "*,net:example.com"')
                                .split(",") if s.strip()]
        elif flag in ("approve", "deny", "json"):
            options[flag] = True
        elif flag == "zone":
            options["zone"] = value("--zone", "a time zone, like --zone Europe/London")
            if problem := zone_problem(options["zone"]):
                raise GraftError(f"--zone: {problem}")
        elif flag == "give-back":
            options["give_back"] = rest.pop(0) if rest and not rest[0].startswith("--") else ""
        elif flag == "request":
            options["request"] = value("--request", "the request's URL")
        elif flag is not None and flag in actions:
            steps.append({"step": flag, "input": take_input(f"--{flag}")})
        elif flag is not None:
            own = "".join(f", --{a}" for a in actions)
            raise GraftError(f"Unknown option {arg}. Steps: --run, --call, --emit, --before, --tick{own}; options: --grant, "
                             "--approve, --deny, --zone, --give-back, --request, --json")
        else:
            raise GraftError(f'Unexpected "{arg}". To run a command, put --run before it: --run "{arg}"')
    if options["approve"] and options["deny"]:
        raise GraftError("Pass --approve or --deny, not both")
    for n, step in enumerate(steps, 1):
        _each_text(step.get("input", step.get("payload")), _check_refs(n))
    return options


def instant_in(day: str, time: str, zone: str | None) -> datetime:
    """The instant it is `time` ("HH:MM") on `day` ("YYYY-MM-DD") in `zone`, or in the app's own zone."""
    y, m, d = (int(x) for x in day.split("-"))
    h, mi = (int(x) for x in time.split(":"))
    if zone:
        return datetime(y, m, d, h, mi, tzinfo=ZoneInfo(zone))
    return datetime(y, m, d, h, mi).astimezone()


def _delivered(d: dict) -> dict:
    out = {"feature": d["feature"]}
    if "event" in d:
        out["event"] = d["event"]
    out["ok"] = d["ok"]
    if d["ok"]:
        out["result"] = d.get("result")
    else:
        out["error"] = d.get("error")
    return out


def _asked(d: dict) -> dict:
    out = {"feature": d["feature"], "ok": d["ok"]}
    for key in ("error", "veto"):
        if key in d:
            out[key] = d[key]
    if d.get("changed"):
        out["changed"] = True
    return out


def _sections_of(value) -> tuple[bool, dict]:
    """A host step's answer: titled sections to show, and ok False if the host found a problem."""
    if isinstance(value, dict):
        return value.get("ok") is not False, {k: v for k, v in value.items() if k != "ok"}
    return True, {} if value is None else {"Result": value}


async def try_feature(host, source: str | None, args=(), *, most_steps=None, clip_step=None) -> dict:
    """Try a feature in the host's developer mode. Returns the report; raises (naming the fix) only when the
    arguments are wrong or the host has no working developer mode. With no source, lists the host's steps and
    sample data. For MCP, `most_steps` is the most steps taken, and `clip_step` cuts each step down as soon as it's
    done."""
    session = await open_dev_mode(host)
    try:
        options = parse_try_args(args, session["actions"])
        if most_steps is not None and len(options["steps"]) > most_steps:
            raise GraftError(f"try takes up to {most_steps} steps at a time, and this had {len(options['steps'])}. "
                             "Split them across several calls")
        s, user = session["surface"], session["user"]

        async def sample():
            return _sections_of(await maybe_await(session["show"]())) if callable(session.get("show")) else None

        if source is None:
            if options["steps"]:
                raise GraftError('Steps need a feature: put its file first, as in graft try my-feature.js '
                                 '--run "Do the thing"')
            shown = await sample()
            report = {"ok": shown[0] if shown else True, "app": host.name, "user": user,
                      "steps": [{"step": f"--{k}", "does": a["does"]} for k, a in session["actions"].items()]}
            if shown:
                report["sample"] = shown[1]
            return report
        if options["zone"]:
            s.time_zone = lambda _: options["zone"]
        report = {"ok": True, "user": user, "feature": None, "steps": []}
        try:
            feature = await s.install(source, user=user, grant=options["grant"])
        except Exception as error:
            return {**report, "ok": False, "install": {"error": str(error)}}
        report["feature"] = {
            "name": feature.name, "needs": list(feature.needs),
            "commands": [{"command": c["command"], "does": c["does"], "input": c["input"]}
                         for c in s.commands(user) if c["id"] == feature.id],
            "events": list(feature.on),
        }
        first_call = len(s.audit_log)

        async def waiting():
            return [a for a in await s.approvals(user) if a["status"] == "waiting"]

        steps = report["steps"]
        results: list = []
        used = {int(n) for n in re.findall(r'"\$step([0-9]+)', json.dumps(options["steps"]))}
        for step in options["steps"]:
            kind = step["step"]
            before = len(steps)
            unknown = None
            try:
                step = {k: _each_text(v, _value_of(results)) if k in ("input", "payload") else v for k, v in step.items()}
            except GraftError as error:
                unknown = str(error)
            if unknown is not None:
                steps.append({**step, "step": f"--{kind}" if kind in session["actions"] else kind, "ok": False, "error": unknown})
                report["ok"] = False
            elif kind == "run":
                for round in range(MAX_ROUNDS + 1):
                    done = {"step": "run", "command": step["command"], "input": step["input"]}
                    try:
                        result = await feature.run(step["command"], step["input"])
                        steps.append({**done, "ok": True, "result": result})
                        break
                    except Exception as error:
                        steps.append({**done, "ok": False, "error": str(error)})
                    answer = "approve" if options["approve"] else "deny" if options["deny"] and round == 0 else None
                    calls = await waiting()
                    if not answer or not calls or round == MAX_ROUNDS:
                        report["ok"] = False
                        break
                    answered = [await getattr(s, answer)(a["id"]) for a in calls]
                    steps.append({"step": answer,
                                  "answered": [{"capability": a["capability"], "input": a["input"]} for a in answered]})
            elif kind == "call":
                done = {"step": "call", "capability": step["capability"], "input": step["input"]}
                try:
                    result = await s._call_as(user, step["capability"], step["input"])
                    steps.append({**done, "ok": True, "result": result})
                except Exception as error:
                    steps.append({**done, "ok": False, "error": f"{error}"})
            elif kind == "emit":
                done = {"step": "emit", "event": step["event"], "payload": step["payload"]}
                try:
                    if step["event"].startswith("every."):
                        raise GraftError(f"{step['event']} is a scheduled event: use --tick with a day to fire it")
                    if step["event"] not in s.events:
                        raise GraftError(f'{s.name} has no event "{step["event"]}". Its events: '
                                         f'{", ".join(s.events) or "none"}')
                    deliveries = [_delivered(d) for d in await s.emit(step["event"], step["payload"], user=user)]
                    steps.append({**done, "ok": all(d["ok"] for d in deliveries), "deliveries": deliveries})
                except Exception as error:
                    steps.append({**done, "ok": False, "error": str(error)})
            elif kind == "before":
                done = {"step": "before", "action": step["action"], "payload": step["payload"]}
                try:
                    r = await s.before(step["action"], step["payload"], user=user)
                    deliveries = [_asked(d) for d in r["deliveries"]]
                    vetoed = r["vetoed"] and {"feature": r["vetoed"]["feature"], "reason": r["vetoed"]["reason"]}
                    steps.append({**done, "ok": all(d["ok"] for d in deliveries),
                                  "result": {"payload": r["payload"], "vetoed": vetoed, "deliveries": deliveries}})
                except Exception as error:
                    steps.append({**done, "ok": False, "error": str(error)})
            elif kind == "tick":
                zone = await s._zone_of(user)
                at = instant_in(step["day"], step["time"], zone)
                s.now = lambda at=at: at
                deliveries = [_delivered(d) for d in await s.tick()]
                steps.append({"step": "tick", "day": step["day"], "time": step["time"], "zone": zone,
                              "ok": all(d["ok"] for d in deliveries), "deliveries": deliveries})
            else:
                done = {"step": f"--{kind}", "input": step["input"]}
                try:
                    ok, sections = _sections_of(await maybe_await(session["actions"][kind]["run"](step["input"])))
                    steps.append({**done, "ok": ok, "sections": sections})
                except Exception as error:
                    steps.append({**done, "ok": False, "error": str(error)})
            if kind != "run" and not steps[-1]["ok"]:
                report["ok"] = False
            results.append(steps[-1] if len(results) + 1 in used else None)
            if clip_step:
                steps[before:] = [clip_step(s) for s in steps[before:]]

        report["waiting"] = [{"capability": a["capability"], "input": a["input"]} for a in await waiting()]
        shown = await sample()
        if shown:
            report["sample"] = shown[1]
            if not shown[0]:
                report["ok"] = False
        report["log"] = [f"{entry['level']}: {entry['text']}" for entry in feature.logs]
        report["calls"] = [{"capability": e["capability"], "ok": e["ok"], "ms": e["ms"],
                            **({"deprecated": s.capabilities[e["capability"]]["deprecated"]} if e.get("deprecated") else {}),
                            **({"error": e["error"]} if e.get("error") else {})} for e in s.audit_log[first_call:]]
        if options["give_back"] is not None:
            report["giveBack"] = feature.give_back(why=options["give_back"] or None, request=options["request"])
        return report
    finally:
        if callable(session.get("close")):
            await maybe_await(session["close"]())
        close = getattr(session["surface"], "close", None)
        if callable(close):
            close()


def _json(value, indent=2) -> str:
    return json.dumps(value, indent=indent, ensure_ascii=False)


def _compact(value) -> str:
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def render_report(report: dict) -> str:
    """The report as text: one section per step, then what's waiting, the sample data, the log and the calls."""
    out: list[str] = []

    def section(title, body):
        out.append(f"\n## {title}\n{body if isinstance(body, str) else _json(body)}")

    def sections(all_):
        return "\n".join(f"### {t}\n{v if isinstance(v, str) else _json(v)}" for t, v in all_.items())

    if "feature" not in report and "install" not in report:
        out.append(f"# {report['app']}: developer mode")
        out.append(f'Sample user: "{report["user"]}". Every run starts from a fresh copy of the sample data.')
        out.append(f"\nSteps {report['app']} adds:\n" + "\n".join(f"  {s['step'].ljust(14)} {s['does']}"
                                                              for s in report["steps"])
                   if report["steps"] else f"\n{report['app']} adds no steps of its own.")
        out.append(f"\n{USAGE}")
        if "sample" in report:
            section("Sample data", sections(report["sample"]))
        return "\n".join(out) + "\n"
    if "install" in report:
        section("Install failed", report["install"]["error"])
        out.append("\nFAILED: the feature didn't install.")
        return "\n".join(out).lstrip() + "\n"
    f = report["feature"]
    out.append(f'Installed "{f["name"]}" for the sample user "{report["user"]}" '
               f'(needs: {", ".join(f["needs"]) or "nothing"})')
    out.append("Commands: " + (", ".join(_compact(c["command"]) + (f" takes {_compact(c['input'])}" if c["input"] else "")
                                         for c in f["commands"]) or "none"))
    out.append(f"Events: {', '.join(f['events']) or 'none'}")
    failed = []
    steps = report["steps"]
    number = 0
    for i, s in enumerate(steps):
        # Numbered as the steps were given, which is what $step1 counts: an answer and the run after it belong to the
        # same one.
        if "answered" not in s and (i == 0 or "answered" not in steps[i - 1]):
            number += 1
        n = f"{number}."
        kind = s["step"]
        what = (f'Run "{s["command"]}"' if kind == "run" else f"Call {s['capability']}" if kind == "call" else f"Emit {s['event']}" if kind == "emit"
                else f"Before {s['action']}" if kind == "before"
                else f"Tick to {s['day']} {s['time']} ({s['zone'] or OWN_ZONE})"
                if kind == "tick" else kind)
        if kind in ("approve", "deny"):
            section(f"{n} {'Approved' if kind == 'approve' else 'Refused'}, as the user would (--{kind}); running it "
                    "again", s["answered"])
            continue
        if not s["ok"] and not (kind == "run" and i + 1 < len(steps) and "answered" in steps[i + 1]):
            failed.append(f"step {number} ({what})")
        if "error" in s:
            section(f"{n} {what}: failed", s["error"])
        elif kind in ("run", "call"):
            section(f"{n} {what}", s["result"])
        elif kind == "before":
            section(f"{n} {what}{'' if s['ok'] else ': a handler failed'}", s["result"])
        elif "deliveries" in s:
            section(f"{n} {what}{'' if s['ok'] else ': a handler failed'}", s["deliveries"])
        else:
            section(f"{n} {what}{'' if s['ok'] else ': failed'}", sections(s["sections"]) or "(nothing to show)")
    if report["waiting"]:
        asked = any(s["step"] in ("approve", "deny") for s in steps)
        ran_command = any(s["step"] == "run" for s in steps)
        section("Waiting for the user's approval", report["waiting"])
        out.append(("Only a command that makes the same call again uses an answer." if asked
                    else "Add --approve (or --deny) to answer as the user and run the command again.") if ran_command
                   else "An event handler isn't run again: run a command that makes the same call, with --approve "
                        "or --deny, to see the answer used.")
    if "sample" in report:
        section("Sample data after the run", sections(report["sample"]))
    if report["log"]:
        section("Feature log", "\n".join(report["log"]))
    if report["calls"]:
        section("Capability calls", "\n".join(
            f"{'ok  ' if e['ok'] else 'FAIL'} {e['capability']}{' ×' + str(e['times']) if e.get('times') else ''} ({e['ms']}ms)" + (f" — {e['error']}" if e.get("error") else "")
            + (f" — deprecated: {e['deprecated']}" if e.get("deprecated") else "")
            for e in report["calls"]))
    if "giveBack" in report:
        section("Give back", report["giveBack"])
    if not report["ok"] and not failed:
        failed.append("the app's check of its sample data")
    out.append("\nOK: every step worked." if report["ok"] else f"\nFAILED: {', '.join(failed)}.")
    return "\n".join(out) + "\n"
