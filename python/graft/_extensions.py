"""Graft's own surface on an app: extensions are ordinary features installed on it. Graft asks them before a
feature is installed on the app (before.feature.install) and sends them the app's audit entries
(audit.written). The app's surface does both through the same before() and emit() any host uses."""

from __future__ import annotations

# Options a host may set for Graft's own surface, besides "user". The rest of its definition is Graft's.
EXTENSION_OPTIONS = ("can_grant", "audit", "limits", "network", "secrets", "secret_store", "store", "fetch", "now",
                     "time_zone", "approve", "schedule")

# At most this many audit entries go to extensions in one delivery.
AUDIT_BATCH = 100

# Audit entries as the spec names their fields, for features.
_SPEC_NAMES = {"feature_id": "featureId", "feature_hash": "featureHash"}


def spec_entry(entry: dict) -> dict:
    """An audit entry with the spec's field names, as extensions see it."""
    return {_SPEC_NAMES.get(k, k): v for k, v in entry.items()}


def graft_definition(app) -> dict:
    """The definition of Graft's own surface on `app`."""
    def list_features(value, who):
        return [{"id": f.id, "name": f.name, "hash": f.hash, "origin": f.origin, "grant": sorted(f.grant),
                 "installedAt": f.stats["installed_at"]} for f in app.features(value["user"])]

    return {
        "name": "Graft",
        "about": f"Graft's own surface on {app.name}. Extensions are features installed here: they can check each "
                 f"feature before it's installed on {app.name}, and receive {app.name}'s audit log.",
        "version": "0.3.0",
        "capabilities": {
            "features.list": {
                "does": f"Lists the features installed on {app.name} for a user, oldest first: [{{ id, name, hash, "
                        "origin, grant, installedAt }], grant being the scopes the user granted.",
                "scope": "features:read",
                "effect": "read",
                "input": {"user": "string"},
                "run": list_features,
            },
        },
        "events": {
            "audit.written": f"Features called capabilities on {app.name}. Payload: {{ entries, dropped }}: the audit "
                             "entries, oldest first, each { at, user, feature, featureId, featureHash, capability, ok, "
                             "ms, error?, detail?, approval? }, and how many were dropped since the last delivery "
                             f"because over 1,000 were waiting. Up to {AUDIT_BATCH} entries at a time, one delivery "
                             "at a time.",
        },
        "before": {
            "feature.install": {
                "means": f"A feature is about to be installed on {app.name}. Payload: {{ user, name, hash, origin, "
                         "needs: [{ capability, scope, effect }], scopes, grant, network, secrets, commands, events, "
                         "source }: scopes are the ones it uses, grant the ones the user is granting. Veto it with a "
                         "reason the person installing it reads, naming what to change; say nothing to let it through.",
                "scope": "features:check",
            },
        },
    }


def install_payload(app, *, user, name, hash, origin, shape, granted, source) -> dict:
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
        "grant": sorted(granted),
        "network": list(shape["network"]),
        "secrets": list(shape["secrets"]),
        "commands": [c["name"] for c in shape["commands"]],
        "events": list(shape["on"]),
        "source": source,
    }
