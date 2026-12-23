"""Graft's own surface on an app: extensions are ordinary features installed on it. Graft asks them before a
feature is installed on the app (before.feature.install) and sends them the app's audit entries
(audit.written). The app's surface does both through the same before() and emit() any host uses."""

from __future__ import annotations

import json

# Options a host may set for Graft's own surface, besides "user". The rest of its definition is Graft's.
EXTENSION_OPTIONS = ("can_grant", "audit", "limits", "network", "secrets", "secret_store", "store", "fetch", "now",
                     "time_zone", "approve", "schedule")

# At most this many audit entries go to extensions in one delivery.
AUDIT_BATCH = 100

# Audit entries as the spec names their fields, for features.
_SPEC_NAMES = {"feature_id": "featureId", "feature_hash": "featureHash", "surface_version": "surfaceVersion"}


def spec_entry(entry: dict) -> dict:
    """An audit entry with the spec's field names, as extensions see it."""
    return {_SPEC_NAMES.get(k, k): v for k, v in entry.items()}


def graft_definition(app) -> dict:
    """The definition of Graft's own surface on `app`."""
    async def list_features(value, who):
        await app.sync(value["user"])
        return [{"id": f.id, "name": f.name, "hash": f.hash, "origin": f.origin,
                 "surfaceVersion": f.surface_version, "grant": sorted(f.grant),
                 "installedAt": f.stats["installed_at"]} for f in app.features(value["user"])]

    return {
        "name": "Graft",
        "about": f"Graft's own surface on {app.name}. Extensions are features installed here: they can check each "
                 f"feature before it's installed on {app.name}, and receive {app.name}'s audit log. An extension runs "
                 "as the user who installed it here, whatever triggered it: its storage is that user's in commands, "
                 "events and checks alike.",
        "version": "0.3.1",
        "capabilities": {
            "features.list": {
                "does": f"Lists the features installed on {app.name} for a user, oldest first: [{{ id, name, hash, "
                        f"origin, surfaceVersion, grant, installedAt }}], surfaceVersion being the version of {app.name}'s "
                        "surface it was installed for, grant the scopes the user granted.",
                "label": f"See which features each person has installed on {app.name}",
                "scope": "features:read",
                "effect": "read",
                "input": {"user": "string"},
                "run": list_features,
            },
        },
        "events": {
            "audit.written": {
                "label": f"A feature does anything on {app.name}, or is installed or uninstalled. It is told who, which "
                         "feature and what was called",
                "means":       f"Features called capabilities on {app.name}, or were installed, refused or uninstalled, "
                             "or a user was forgotten. Payload: { entries, dropped }: the audit "
                             "entries, oldest first, each { at, user, feature, featureId, featureHash, surfaceVersion, "
                             "capability, ok, ms, deprecated?, error?, internal?, detail?, approval? }, and how many were dropped since the last delivery "
                             f"because over 1,000 were waiting. surfaceVersion is the version of {app.name}'s surface the "
                             "feature was installed for; deprecated is true when the call goes away in a later version. Installs are entries too, with capability "
                             "\"graft.install\" or \"graft.uninstall\" and also { outcome: \"installed\" | \"refused\" | "
                             "\"uninstalled\", origin, grant, checks? }: featureId null when refused, error the refusal, "
                             "checks each check's answer { feature, ok, veto?, error? }. \"graft.forget\", with outcome \"forgotten\" "
                             "and no feature, says that everything kept for user was deleted: delete what you keep about them too. "
                             f"Up to {AUDIT_BATCH} entries at a time, one delivery "
                             "at a time, so one command's calls may arrive over several deliveries."},
        },
        "before": {
            "feature.install": {
                "means": f"A feature is about to be installed on {app.name}. Payload: {{ user, name, hash, origin, "
                         "needs: [{ capability, scope, effect }], scopes, grant, network, secrets, commands, events, "
                         "source }: scopes are the ones it uses; grant the ones the user is granting, sorted, "
                         "starting with \"*\" if they grant everything (every scope it stands for is listed too, never "
                         "network domains or secrets); origin where the person installing it says the code came from, "
                         "as they gave it (Graft doesn't check it), or null; effect read, write or destructive. Veto it "
                         "with a reason the person installing it reads, naming what to change; say nothing to let it "
                         "through.",
                "label": f"Read the code of every feature before anyone installs it on {app.name}, and refuse it",
                "scope": "features:check",
            },
        },
        **({"dev_mode": lambda: _extensions_dev_mode(app)} if callable(getattr(app, "dev_mode", None)) else {}),
    }


def _sections(value) -> dict:
    if isinstance(value, dict):
        return dict(value)
    return {} if value is None else {"Result": value}


async def _extensions_dev_mode(app) -> dict:
    """Developer mode for Graft's own surface: the app's developer mode, with the extension tried on the sample
    copy's own Graft surface, as its extensions user. Two more steps install a feature in the app (so checks run)
    and run its commands (so audit entries flow), and every step shows what reached the extensions."""
    from ._builtins import maybe_await
    from ._devmode import open_dev_mode
    from ._surface import GraftError

    session = await open_dev_mode(app)
    dev = session["surface"]
    if dev.extensions is None:
        if callable(session.get("close")):
            await maybe_await(session["close"]())
        raise GraftError(f"{app.name}'s dev_mode returns a surface without extensions, so there's nowhere to try one. "
                         f"Give the surface it returns the same extensions={{\"user\": ...}} as {app.name}'s")
    user = session["user"]
    sent: list[dict] = []
    state = {"check": None}

    def listen(kind, value):
        if kind == "audit.written":
            sent.extend(value)
        else:
            state["check"] = value
    dev._on_extensions = listen
    # One clock: --tick moves Graft's, and the app's audit entries follow it.
    dev.now = lambda: dev.extensions.now()

    def deliveries():
        shown = [{"feature": d["feature"], "entries": d["entries"], "ok": d["ok"],
                  **({"result": d.get("result")} if d["ok"] else {"error": d.get("error")})} for d in sent]
        sent.clear()
        return shown

    def step(run):
        async def wrapped(value):
            sent.clear()
            try:
                sections = _sections(await maybe_await(run(value)))
            except Exception as error:
                await dev.flush()
                if not sent:
                    raise
                sections = {"Failed": str(error), "ok": False}
            await dev.flush()
            shown = deliveries()
            if shown:
                sections["Sent to extensions (audit.written)"] = shown
                if any(not d["ok"] for d in shown):
                    sections["ok"] = False
            return sections
        return wrapped

    def checked():
        found = [{"feature": d["feature"], "ok": d["ok"], **({"error": d["error"]} if "error" in d else {}),
                  **({"veto": d["veto"]} if "veto" in d else {})} for d in (state["check"] or {}).get("deliveries", [])]
        return {"Checked by (before.feature.install)": found or "no extension checks installs",
                **({"ok": False} if any(not d["ok"] for d in found) else {})}

    async def install(value):
        value = dict(value or {})
        file, source = value.pop("file", None), value.pop("source", None)
        grant, origin, name = value.pop("grant", ["*"]), value.pop("origin", None), value.pop("name", None)
        if value:
            raise GraftError(f"--install takes file or source, grant, origin and name, not {', '.join(value)}")
        if (file is None) == (source is None):
            raise GraftError('--install needs the feature as "file" (a path) or "source" (its code), one of them')
        if not isinstance(grant, list) or not all(isinstance(g, str) for g in grant):
            raise GraftError('--install\'s grant is a list of scopes, like ["*"]')
        if source is None:
            try:
                with open(str(file), encoding="utf-8") as handle:
                    source = handle.read()
            except OSError:
                raise GraftError(f"Can't read {file}. Give a path from the folder you run graft in, or pass the "
                                 'code as "source"') from None
        state["check"] = None
        try:
            f = await dev.install(source, user=user, grant=grant, origin=origin, name=name)
        except Exception:
            vetoed = (state["check"] or {}).get("vetoed")
            if not vetoed:
                raise
            return {"Refused": {"by": vetoed["feature"], "reason": vetoed["reason"]}, **checked()}
        return {"Installed": {"name": f.name, "id": f.id, "hash": f.hash, "commands": list(f.commands)}, **checked()}

    async def app_run(value):
        value = dict(value or {})
        command, given = value.pop("command", None), value.pop("input", {})
        if value:
            raise GraftError(f"--app-run takes command and input, not {', '.join(value)}")
        every = dev.commands(user)
        found = next((c for c in every if c["command"] == command), None)
        if found is None:
            listed = ", ".join(json.dumps(c["command"], ensure_ascii=False) for c in every) or "none"
            raise GraftError(f'No feature installed in {app.name} for "{user}" has the command '
                             f"{json.dumps(command, ensure_ascii=False)}. Install one with --install first. "
                             f"Commands: {listed}")
        result = await maybe_await(found["run"](given))
        return {f"{found['feature']}: {command}": result}

    actions = {
        "install": {
            "does": f'Install a feature in {app.name} for the sample user "{user}", so extensions check it first: '
                    '--install \'{"file":"other.js"}\' (or "source" with the code; "grant", default ["*"]; "origin"; '
                    '"name")',
            "run": step(install),
        },
        "app-run": {
            "does": "Run a command of a feature installed with --install, as the sample user: "
                    '--app-run \'{"command":"Do the thing","input":{}}\'. Its calls go to audit.written',
            "run": step(app_run),
        },
    }
    for key, action in session["actions"].items():
        if key in actions:
            raise GraftError(f'{app.name}\'s dev_mode step "{key}" clashes with graft try --extensions\'s own --{key}; '
                             "rename it")
        actions[key] = {"does": action["does"], "run": step(action["run"])}

    result = {"surface": dev.extensions, "user": dev.extensions_user, "actions": actions}
    if callable(session.get("show")):
        async def show():
            return _sections(await maybe_await(session["show"]()))
        result["show"] = show

    async def close():
        dev.close()
        if callable(session.get("close")):
            await maybe_await(session["close"]())
    result["close"] = close
    return result


def install_payload(app, *, user, name, hash, origin, shape, granted, everything=False, source) -> dict:
    """What before.feature.install's handlers see."""
    needs = []
    for n in shape["needs"]:
        cap = app.capabilities[n]
        needs.append({"capability": n, "scope": cap.get("scope") or n, "effect": cap.get("effect") or "write"})
    scopes = list(dict.fromkeys([
        *(n["scope"] for n in needs),
        *(app.hooks[e[7:]]["scope"] for e in shape["on"] if e.startswith("before.")),
        *(f"net:{d}" for d in shape["network"]),
        *(f"secret:{s}" for s in shape["secrets"]),
    ]))
    return {
        "user": user,
        "name": name,
        "hash": hash,
        "origin": origin,
        "needs": needs,
        "scopes": scopes,
        "grant": sorted([*(["*"] if everything else []), *granted]),
        "network": list(shape["network"]),
        "secrets": list(shape["secrets"]),
        "commands": [c["name"] for c in shape["commands"]],
        "events": list(shape["on"]),
        "source": source,
    }
