"""Surface versions: what a feature uses of a contract, whether it still fits a newer one, and the brief `graft
migrate` writes for an agent when it doesn't. Works on contracts as JSON, so a saved one will do. The same rules and
the same text as src/versions.js."""

from __future__ import annotations

import hashlib
import json
import re

from ._builtins import is_covered
from ._sandbox import Sandbox
from ._schema_text import render_input, summary_of
from ._shape import render_shape

_SEMVER = re.compile(r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?", re.ASCII)


def version_problem(version) -> str | None:
    """A sentence saying what's wrong with a surface version, or None."""
    if isinstance(version, str) and _SEMVER.fullmatch(version):
        return None
    shown = json.dumps(version, ensure_ascii=False, separators=(",", ":"), default=str)
    return f'version should be three numbers, like "1.4.0" (semver), not {shown}'


def breaking_part(version: str) -> str:
    """The part of a version that changes when something breaks: "2" for 2.1.0, and "0.3" for 0.3.2, as in semver."""
    major, minor = _SEMVER.fullmatch(version).group(1, 2)
    return f"0.{minor}" if major == "0" else major


def _order(version: str) -> tuple:
    return (*(int(n) for n in _SEMVER.fullmatch(version).group(1, 2, 3)), "-" not in version)


def _by_name(items) -> dict:
    return {x["name"]: x for x in items or []}


def _hooks_of(on) -> list[str]:
    return [e[7:] for e in on if e.startswith("before.")]


def uses_of(contract: dict, shape: dict) -> dict:
    """What a feature uses of a contract, as its install keeps it: each need's scope and input fields, each hook's
    scope and changes."""
    caps, hooks = _by_name(contract["capabilities"]), _by_name(contract["before"])

    def pick(names, source, fields):
        return {n: {f: source[n][f] for f in fields} for n in names if n in source}

    capabilities = pick(shape["needs"], caps, ("scope", "input"))
    for used in capabilities.values():
        used["input"] = summary_of(used["input"])
    return {"capabilities": capabilities,
            "before": pick(_hooks_of(shape["on"]), hooks, ("scope", "changes"))}


def _types_of(spec: str) -> list[str]:
    return spec.removesuffix("?").split("|")


def _in_words(types: list[str]) -> str:
    return " or ".join(t if t == "null" else "nothing" if not t else f"{'an' if t[0] in 'aio' else 'a'} {t}"
                       for t in types)


def _takes(types: list[str], t: str) -> bool:
    return "any" in types or t in types or (t == "integer" and "number" in types)


def _narrowed(was, now, answers=False) -> list[str]:
    """What an object that fit the shape `was` may break in the shape `now`, in words. `answers` fields are all
    optional."""
    was, now = was or {}, now or {}
    found = []
    for key, spec in was.items():
        after = now.get(key)
        if after is None:
            if key == "*":
                found.append("it takes no other fields now")
            elif "*" not in now:
                found.append(f'"{key}" is gone')
        elif not all(_takes(_types_of(after), t) for t in _types_of(spec)):
            found.append(f'"{key}" was {_in_words(_types_of(spec))} and is now {_in_words(_types_of(after))}')
        elif not answers and spec.endswith("?") and not after.endswith("?"):
            found.append(f'"{key}" is now required')
    if not answers:
        found += [f'"{key}" is new and required' for key, spec in now.items() if key not in was and not spec.endswith("?")]
    return found


def unfit(shape: dict, uses: dict, contract: dict, granted=None) -> list[str]:
    """What a feature uses that `contract` no longer offers the way it did, in words; empty when it still fits. `uses`
    is what its install recorded; `granted` the scopes it has, or None to report every scope change."""
    caps, hooks = _by_name(contract["capabilities"]), _by_name(contract["before"])
    events, secrets = _by_name(contract["events"]), _by_name(contract.get("secrets"))
    found: list[str] = []

    def scopes(label, was, now):
        if was and was["scope"] != now["scope"] and now["scope"] not in (granted or ()):
            found.append(f'{label} now needs the "{now["scope"]}" scope instead of "{was["scope"]}"')

    for need in shape["needs"]:
        now, was = caps.get(need), (uses.get("capabilities") or {}).get(need)
        if not now:
            found.append(f'"{need}" is gone')
            continue
        if was:
            found += [f'"{need}" takes different input: {p}' for p in _narrowed(was["input"], summary_of(now["input"]))]
        scopes(f'"{need}"', was, now)
    found += [f'the event "{e}" is gone' for e in shape["on"] if not e.startswith("before.") and e not in events]
    for name in _hooks_of(shape["on"]):
        now, was = hooks.get(name), (uses.get("before") or {}).get(name)
        if not now:
            found.append(f'the before hook "{name}" is gone')
            continue
        if was:
            found += [f'the before hook "{name}" lets you change less: {p}'
                      for p in _narrowed(was["changes"], now["changes"], True)]
        scopes(f'the before hook "{name}"', was, now)
    found += [f"network access to {d} isn't allowed any more" for d in shape["network"]
              if not is_covered(d, contract["network"])]
    found += [f'the secret "{s}" is gone' for s in shape["secrets"] if s not in secrets]
    return found


_HOW_TO_SAVE = ("Save one for each version you release, before you change the surface: "
                "graft contract > contracts/<version>.json")


def _contracts_of(host, saved) -> list[dict]:
    """The contracts of this surface a host saved, oldest first. Raises on one that isn't a contract."""
    own = [c for c in saved if isinstance(c, dict) and c.get("name") == host.name]
    for c in own:
        problem = version_problem(c.get("version"))
        if problem:
            raise ValueError(f"A saved contract of {host.name} can't be read: its {problem}. Save it again with "
                             "graft contract")
    return sorted(own, key=lambda c: _order(c["version"]))


def _contract_for(host, saved, asked, request) -> tuple[dict, str]:
    """The contract a feature was written for: the version asked for, or its install request's, or the newest that
    broke."""
    all = _contracts_of(host, saved)
    listed = ", ".join(c["version"] for c in all)
    if not all:
        raise ValueError(f"There's no saved contract of {host.name} to compare with. {_HOW_TO_SAVE}")
    wanted = asked if asked is not None else (request or {}).get("surfaceVersion")
    if wanted == host.version:
        start = "Its install request says it was written for" if asked is None else "That is"
        raise ValueError(f"{start} {host.name} {host.version}, the version now, so there's nothing to migrate")
    if wanted is not None:
        found = next((c for c in all if c["version"] == wanted), None)
        if found is None:
            named = ", the version its install request names" if asked is None else ""
            raise ValueError(f"There's no saved contract of {host.name} {wanted}{named}. Saved: {listed}. Pass one of "
                             f"those as --from. {_HOW_TO_SAVE}")
        return found, "the version its install request names" if asked is None else "the version you gave"
    older = [c for c in all if _order(c["version"]) < _order(host.version)]
    broke = [c for c in older if breaking_part(c["version"]) != breaking_part(host.version)]
    if not older:
        raise ValueError(f"The saved contracts of {host.name} ({listed}) have none older than {host.version}, so "
                         f"there's nothing to migrate from. {_HOW_TO_SAVE}")
    return (broke or older)[-1], (f"the newest saved version {'before a breaking change' if broke else 'before this one'}"
                                  "; pass --from if it was written for another")


def _quote(arg: str) -> str:
    if re.fullmatch(r"[\w./:*,-]+", arg, re.ASCII):
        return arg
    return json.dumps(arg, ensure_ascii=False) if "'" in arg else f"'{arg}'"


def _hash_of(source: str) -> str:
    return f"sha256:{hashlib.sha256(source.encode('utf-8')).hexdigest()}"


def tried_line(file: str, args) -> str:
    """The graft try line a request was tried with."""
    return " ".join(["graft try", *(_quote(a) for a in [file, *args])])


def _describe_cap(c: dict) -> str:
    takes = render_input(c["input"])
    takes = "nothing" if takes == "—" else takes
    approval = ", needs the user's approval each time" if c.get("approval") else ""
    return f"{c['does']} Takes {takes}; scope `{c['scope']}`, effect {c['effect']}{approval}."


def _describe_hook(h: dict) -> str:
    return f"{h['means']} Can change {render_shape(h['changes']) if h['changes'] else 'nothing'}; scope `{h['scope']}`."


def _same(a, b) -> bool:
    return json.dumps(a) == json.dumps(b)


def _names(note: str, name: str) -> bool:
    """Does a deprecation note name `name`, as a whole: "Use graft.time.now." names time.now, not time.now.utc."""
    return bool(re.search(rf"(?<!\w){re.escape(name)}(?!\w|\.\w)", note, re.ASCII))


def _changes(shape: dict, was: dict, now: dict) -> tuple[list, list, list]:
    """What changed between two contracts, split into what the feature uses, what's new, and the rest."""
    kinds = [
        ("capabilities", lambda n: f"`{n}`", _describe_cap, ("does", "input", "scope", "effect", "approval"),
         lambda n: n in shape["needs"]),
        ("events", lambda n: f"the event `{n}`", lambda e: e["means"], ("means",), lambda n: n in shape["on"]),
        ("before", lambda n: f"the before hook `{n}`", _describe_hook, ("means", "changes", "scope"),
         lambda n: f"before.{n}" in shape["on"]),
    ]
    used, added, rest = [], [], []
    for kind, label, describe, fields, uses in kinds:
        old, after = _by_name(was[kind]), _by_name(now[kind])

        def noted(start, note, name):
            """A deprecation note, and what it names, unless that's in "New" already."""
            if not note:
                return []
            return [start + note,
                    *(f"`{x['name']}` is: {describe(x)}" for x in now[kind]
                      if x["name"] != name and x["name"] in old and _names(note, x["name"])),
                    *(f"`graft.{x['name']}` is: {x['does']}" for x in now["builtins"]
                      if kind == "capabilities" and _names(note, x["name"]))]

        for name, a in old.items():
            b = after.get(name)
            into = used if uses(name) else rest
            note = (b or {}).get("deprecated") or a.get("deprecated")
            if b is None:
                into.append((label(name), "is gone",
                             [f"It was: {describe(a)}", *noted(f"{was['version']} said: ", note, name)]))
            elif not _same([a.get(f) for f in fields], [b.get(f) for f in fields]):
                into.append((label(name), "changed", [f"It was: {describe(a)}", f"It is now: {describe(b)}",
                                                      *noted("Deprecated: ", note, name)]))
            elif b.get("deprecated") and not a.get("deprecated"):
                into.append((label(name), "is deprecated: it still works", noted("Deprecated: ", b["deprecated"], name)))
        added += [(label(name), describe(b)) for name, b in after.items() if name not in old]
    for domain in shape["network"]:
        if not is_covered(domain, now["network"]):
            used.append((f"`{domain}`", "isn't allowed any more",
                         [f"Network domains allowed now: {', '.join(now['network']) or 'none'}"]))
    secrets = _by_name(now.get("secrets"))
    for secret in shape["secrets"]:
        if secret not in secrets:
            used.append((f"the secret `{secret}`", "is gone", [f"Secrets now: {', '.join(secrets) or 'none'}"]))
    return used, added, rest


def _capital(label: str) -> str:
    return label[0].upper() + label[1:]


async def migration_brief(host, source: str, *, contracts, requests=(), asked: str | None = None,
                          file: str | None = None, with_code: bool = True) -> dict:
    """The brief an agent needs to move a feature to the host's current surface version: what it uses that changed,
    what's new, how it was tried, what to do and its code. Installs nothing. Raises naming the fix.

    `contracts` are the contracts the host saved, as JSON; `requests` saved install requests; `asked` the version it
    was written for, if given. `with_code=False` leaves the code out, for an agent that just sent it."""
    if not isinstance(source, str) or not source.strip():
        raise ValueError("graft migrate needs the feature's code")
    hash = _hash_of(source)
    request = next((r for h in (hash, _hash_of(source.rstrip()), _hash_of(source.rstrip() + "\n")) for r in requests
                    if isinstance(r, dict) and r.get("hash") == h), None)
    was, why = _contract_for(host, contracts, asked, request)
    now = host.contract
    names = list(dict.fromkeys(c["name"] for c in [*was["capabilities"], *now["capabilities"], *was["builtins"],
                                                   *now["builtins"]]))

    async def refuse(capability, raw, refusal):
        raise ValueError("not while the feature loads")

    try:
        sandbox = await Sandbox.create(source=source, filename="feature.js", capability_names=names, limits=host.limits,
                                       on_call=refuse, on_log=lambda level, text, at: None)
        try:
            shape = sandbox.describe()
        finally:
            sandbox.dispose()
    except Exception as error:
        raise ValueError(f"The feature didn't load, so there's nothing to migrate: {error}") from None
    name = shape.get("name") or "Untitled feature"
    problems = unfit(shape, uses_of(was, shape), now)
    used, added, rest = _changes(shape, was, now)
    request = request or {}
    tried = request.get("tried") or None
    fence = "`" * max([3, *(len(run) + 1 for run in re.findall(r"`+", source))])
    version = now["version"]
    if problems:
        verdict = f"{version} changed what it uses, so it can't run as it is: {'; '.join(problems)}."
    elif used:
        verdict = f"It still fits {version}, but something it uses changed. Check that it still does the right thing."
    else:
        verdict = f"Nothing it uses changed in {version}, so its code can stay as it is."
    commands = ", ".join(json.dumps(c["name"], ensure_ascii=False)
                         + (f" (takes {render_shape(c['input'])})" if c.get("input") is not None else "")
                         for c in shape["commands"])
    out = [
        f'# Migrate "{name}" to {host.name} {version}',
        "",
        f'"{name}" was written for {host.name} {was["version"]} ({why}). {verdict}',
        "",
        "## What it uses that changed",
        "",
        *([line for label, what, lines in used for line in (f"- {_capital(label)} {what}.", *(f"  - {x}" for x in lines))]
          or ["Nothing."]),
        "",
        f"## New in {version}",
        "",
        *([f"- {_capital(label)}: {what}" for label, what in added] or ["Nothing."]),
        *(["", "Also changed, but not used by this feature: " + "; ".join(f"{x[0]} {x[1]}" for x in rest) + "."]
          if rest else []),
        "",
        "## What to do",
        "",
        f"1. Read {host.name}'s GRAFT.md for {version} (`graft guide`, or the `guide` tool): it is the whole API now.",
        f"2. Change only what {version} needs; if its calls already fit, the code can stay the same, and installing it "
        "again is enough. Keep `export const name`, the commands' names and input, and the keys "
        "and values it keeps in `graft.storage`, so the person's saved data and habits carry over.",
        "3. Watch for units, defaults and meaning: a field can keep its name and type and still mean something else, or "
        "do something else when you leave it out. Compare the descriptions above, sentence by sentence.",
        f"4. Try it with `graft try`{', first with the steps it was tried with before' if tried else ''}. Run every "
        "command and event it has, and check the sample data after each.",
        "5. Ask a person to install it: `request_install`, or hand them the file. They install it under the same name "
        "as before, so its saved data carries over. This brief installs nothing.",
        "",
        "## How it was tried before",
        "",
        *(["It passed with these steps, on the old version. Change their input only where the new version needs it:",
           "", "```bash", tried_line(file or request.get("file") or "my-feature.js", tried), "```"]
          if tried else ["No steps were saved with it."]),
        "",
        f"It has these commands: {commands or 'none'}. It listens for: {', '.join(shape['on']) or 'nothing'}.",
        "",
        "## Its code",
        "",
        *([hash, "", f"{fence}js", source.rstrip(), fence] if with_code else [f"The code you sent, {hash}."]),
    ]
    return {"name": name, "hash": hash, "from": was["version"], "to": version, "fits": not problems,
            "problems": problems, "changed": [f"{x[0]} {x[1]}" for x in used], "tried": tried,
            "markdown": "\n".join(out) + "\n"}
