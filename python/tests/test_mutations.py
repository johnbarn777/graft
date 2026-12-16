"""The conformance suite must catch a broken SDK, not just agree with a working one.

Each mutation copies the Python SDK, breaks one rule by a text replacement, and
runs the case file that guards that rule against the copy. The test fails if
the broken copy still passes. When you add a rule, add its mutation here.
"""

from __future__ import annotations

import asyncio
import importlib.util
import shutil
import sys
import tempfile
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
PACKAGE = HERE.parent / "graft"
sys.path.insert(0, str(HERE.parent))

import conformance_runner  # noqa: E402

# (what breaks, case file, [(module, old text, new text), ...])
MUTATIONS = [
    ("graft try runs on the host's own surface", "devmode",
     [("_devmode.py", 's, user = session["surface"], session["user"]', 's, user = host, session["user"]')]),
    ("graft try reuses one developer mode across tries", "devmode",
     [("_devmode.py", "session = await maybe_await(host.dev_mode())",
       'session = getattr(host, "_kept", None) or await maybe_await(host.dev_mode()); host._kept = session')]),
    ("a failed command doesn't fail graft try", "devmode",
     [("_devmode.py", '                        report["ok"] = False\n                        break', "                        break")]),
    ("graft try ticks in the app's zone, not the user's", "devmode",
     [("_devmode.py", "zone = await s._zone_of(user)", "zone = None")]),
    ("graft try --deny says yes", "devmode",
     [("_devmode.py", 'getattr(s, answer)(a["id"])', 's.approve(a["id"])')]),
    ("graft try's default grant includes network domains", "devmode",
     [("_devmode.py", 'grant=options["grant"])', 'grant=[*options["grant"], *(f"net:{d}" for d in s.network)])')]),
    ("a host step's ok: False is ignored", "devmode",
     [("_devmode.py", 'return value.get("ok") is not False, {', "return True, {")]),
    ("the sample data's ok: False is ignored", "devmode",
     [("_devmode.py", '            if not shown[0]:\n                report["ok"] = False\n', "")]),
    ("graft new's command grants no network", "devmode",
     [("_devmode.py", '([f"net:{contract[\'network\'][0]}"] if contract["network"] else [])', "[]")]),
    ("graft try --call skips the capability's input shape", "devmode",
     [("_surface.py", '''        mistake = check_shape(value, cap.get("input") or {})
        if mistake:
            raise GraftError(f"{capability}: {mistake}")''', "")]),
    ("graft try --call reaches the built-ins", "devmode",
     [("_surface.py", 'cap = self.capabilities.get(capability) if _NAME.fullmatch(capability) else None\n        if cap is None:\n            names',
       'cap = (self.capabilities.get(capability) or (BUILTIN_CAPABILITIES.get(capability) and {"run": lambda v, w: None, "input": BUILTIN_CAPABILITIES[capability]["input"]})) if _NAME.fullmatch(capability) else None\n        if cap is None:\n            names')]),
    ("a failed graft try --call is listed as ok", "devmode",
     [("_devmode.py", 'steps.append({**done, "ok": False, "error": f"{error}"})', 'steps.append({**done, "ok": True, "error": f"{error}"})')]),
    ("graft try --call acts as a feature", "devmode",
     [("_surface.py", "who = Who(user=user, feature=None, feature_id=None)", 'who = Who(user=user, feature="graft try", feature_id=None)')]),
    ("a host step may be named call", "devmode",
     [("_devmode.py", 'FLAGS = ["run", "call", "emit",', 'FLAGS = ["run", "emit",')]),
    ("GRAFT.md never explains --call", "devmode",
     [("_describe.py", "f\"- `--call {capabilities[0]['name']} ['{{...}}']` calls", "f\"- `--call` calls")]),
    ("GRAFT.md never says to return nothing to do", "devmode",
     [("_describe.py", "- When a command has nothing to do", "- When")]),
    ("GRAFT.md always explains graft try", "devmode",
     [("_describe.py", 'if contract.get("devMode") else ""', 'if True else ""')]),
    ("request_install installs on the host's own surface", "mcp",
     [("_mcp.py", 's, user = session["surface"], session["user"]', 's, user = host, session["user"]')]),
    ("a request asks for the grant it was tried with", "mcp",
     [("_mcp.py", '"grant": _scopes_used(contract, feature),', '"grant": list(feature.grant),')]),
    ("a request leaves out before hooks' scopes", "mcp",
     [("_mcp.py", '        *(hooks[e[7:]]["scope"] for e in feature.on if e.startswith("before.")),\n', "")]),
    ("a request leaves out network and secret scopes", "mcp",
     [("_mcp.py", '        *(f"net:{d}" for d in feature.network),\n        *(f"secret:{s}" for s in feature.secrets),\n', "")]),
    ("MCP notifications are acted on", "mcp",
     [("_mcp.py", '        if "id" not in message:\n            return None\n', "")]),
    ("MCP tool errors are JSON-RPC errors", "mcp",
     [("_mcp.py", 'return reply(id, {"content": [{"type": "text", "text": str(error)}], "isError": True})',
       "return fail(id, -32603, str(error))")]),
    ("a failed MCP try isn't a tool error", "mcp",
     [("_mcp.py", '"isError": not report["ok"]}', '"isError": False}')]),
    ("MCP try ignores args", "mcp",
     [("_mcp.py", 'args.get("code"), args.get("args") or [])', 'args.get("code"), [])')]),
    ("unknown MCP tool arguments are accepted", "mcp",
     [("_mcp.py", "        if kind is None:\n            raise", "        if kind is None:\n            continue\n            raise")]),
    ("a request doesn't keep the reason", "mcp",
     [("_mcp.py", '"why": None if not why else _clip(why, 2000),', '"why": None,')]),
    ("the MCP guide gives the contract, not GRAFT.md", "mcp",
     [("_mcp.py", '"text": self.host.describe()}', '"text": json.dumps(self.host.contract)}')]),
    ("a request doesn't show the scopes", "mcp",
     [("_mcp.py", 'return [f"- `{scope}`, so that it:", *calls, *asks]', 'return [f"- {scope}, so that it:", *calls, *asks]')]),
    ("a request doesn't say what each call does to the data", "mcp",
     [("_mcp.py", "f\"  - calls {n} ({caps[n]['effect']}{", "f\"  - calls {n} ({")]),
    ("an unknown MCP tool is a tool error", "mcp",
     [("_mcp.py", "            if name not in TOOLS:\n                return fail(",
       '            if name not in TOOLS:\n                return reply(id, {"isError": True, "content": [{"type": "text", "text": name}]})\n                return fail(')]),
    ("a bad MCP grant type is accepted", "mcp",
     [("_mcp.py", "        if not ok:\n            raise ValueError(f\"{tool}'s", "        if False:\n            raise ValueError(f\"{tool}'s")]),
    ("MCP try doesn't clip big values", "mcp",
     [("_mcp.py", 'report = clip_report(await try_feature(', 'report = (lambda r: r)(await try_feature(')]),
    ("a clipped list keeps none of its items", "mcp",
     [("_mcp.py", 'return [*kept, f"… {len(value)', 'return [f"… {len(value)')]),
    ("a clipped value doesn't say how to ask for less", "mcp",
     [("_mcp.py", 'try shows. Ask for less (a shorter date range, one "\n           "account), or pick out what you need in a command.")', 'try shows.")')]),
    ("an MCP message without jsonrpc 2.0 is accepted", "mcp",
     [("_mcp.py", 'message.get("jsonrpc") != "2.0" or ', "")]),
    ("policy fails open when it throws or times out", "install",
     [("_surface.py", "        except Exception:\n            return False\n\n    async def _call",
       "        except Exception:\n            return True\n\n    async def _call")]),
    ("policy accepts any truthy answer", "install",
     [("_surface.py", "return answer is True", "return bool(answer)")]),
    ('"*" grants network access too', "install",
     [("_surface.py", '[*self.scopes, *(g for g in grant if g != "*")]',
       '[*self.scopes, *(f"net:{d}" for d in self.network), *(g for g in grant if g != "*")]')]),
    ("events go to every user's features", "events",
     [("_surface.py", "if f.user == user and event in f.on]:\n            try:", "if event in f.on]:\n            try:")]),
    ("needs isn't checked on calls", "calls",
     [("_surface.py", "if capability not in feature.needs:", "if False:")]),
    ("revoked scopes keep working", "calls",
     [("_surface.py", "            if not await self._allowed(feature.user, scope):", "            if False:")]),
    ("internal errors leak their detail", "calls",
     [("_surface.py", "shareable = isinstance(error, (Refusal, CapabilityError)) or type(error) is Exception",
       "shareable = True")]),
    ("command inputs aren't checked before a run", "commands",
     [("_surface.py", "problem = shape is not None and command_input_problem(command, value, shape)", "problem = None")]),
    ("install doesn't check declared commands", "commands",
     [("_surface.py", "problem = command_problem(command)", "problem = None")]),
    ("prototype keys can be command input fields", "commands",
     [("_shape.py", "if not _FIELD.fullmatch(key) or key in FORBIDDEN:", "if not _FIELD.fullmatch(key):")]),
    ("hosts don't see a command's input shape", "commands",
     [("_surface.py", '"input": None if f._command_specs[c]["input"] is None else dict(f._command_specs[c]["input"]),', '"input": None,')]),
    ("input shapes aren't checked", "calls",
     [("_surface.py", 'problem = check_shape(value, cap.get("input") or {})', "problem = None")]),
    ("prototype keys are let through", "calls",
     [("_shape.py", "return value, (found[-1] if found else None)", "return value, None")]),
    ("storage is keyed by the feature's own name", "storage",
     [("_surface.py", 'to_json([user, "name", name]) if name else', 'to_json([user, "name", name or shape.get("name")]) if name or shape.get("name") else')]),
    ("storage isn't keyed by user", "storage",
     [("_surface.py", 'to_json([user, "name", name])', 'to_json(["name", name])')]),
    ("the storage quota counts characters, not bytes", "storage",
     [("_builtins.py", 'len(text.encode("utf-8"))', "len(text)")]),
    ("redirects are followed", "network",
     [("_builtins.py", "    follow_redirects: bool = False", "    follow_redirects: bool = True")]),
    ("cookies are sent", "network",
     [("_builtins.py", "    send_cookies: bool = False", "    send_cookies: bool = True")]),
    ("hosts match by substring", "network",
     [("_builtins.py", 'return host.endswith(pattern[1:]) if pattern.startswith("*.") else host == pattern',
       'return pattern.lstrip("*.") in host')]),
    ("credentials in URLs are allowed", "network",
     [("_builtins.py", 'if parts.username is not None or parts.password is not None or "@" in parts.netloc:', "if False:")]),
    ("a domain the feature didn't declare is allowed", "network",
     [("_surface.py", 'pattern = next((p for p in feature.network if host_matches(host, p) and f"net:{p}" in feature.grant), None)',
       "pattern = next((p for p in self.network if host_matches(host, p)), None)")]),
    ("no per-feature request limit", "network",
     [("_builtins.py", "NET_PER_FEATURE = 4", "NET_PER_FEATURE = 64")]),
    ("a header name with a trailing newline slips past the blocklist", "network",
     [("_builtins.py", "if not _TOKEN.fullmatch(name)", "if not _TOKEN.match(name)")]),
    ("a storage key with a trailing newline is accepted", "storage",
     [("_builtins.py", '_KEY.fullmatch(value["key"])', '_KEY.match(value["key"])')]),
    ("Set-Cookie reaches the feature", "network",
     [("_builtins.py", 'if name == "set-cookie":\n            continue', "if False:\n            continue")]),
    ("responses aren't size-capped", "network",
     [("_builtins.py", "FETCH_MAX_BYTES = 1024 * 1024", "FETCH_MAX_BYTES = 64 * 1024 * 1024")]),
    ("a secret is sent to any host the feature may fetch", "secrets",
     [("_surface.py", 'if prepared.host != spec["domain"]:', "if False:")]),
    ('"*" grants secrets too', "secrets",
     [("_surface.py", '[*self.scopes, *(g for g in grant if g != "*")]',
       '[*self.scopes, *(f"secret:{n}" for n in self.secret_specs), *(g for g in grant if g != "*")]')]),
    ('"*" drops the grants listed next to it', "install",
     [("_surface.py", '[*self.scopes, *(g for g in grant if g != "*")]', "self.scopes")]),
    ("responses that repeat the secret reach the feature", "secrets",
     [("_surface.py", "return redact(response, secret) if secret else response", "return response")]),
    ("a revoked secret keeps working", "secrets",
     [("_surface.py", 'if not await self._allowed(feature.user, f"secret:{name}"):', "if False:")]),
    ("a feature can use a secret it didn't declare or wasn't granted", "secrets",
     [("_surface.py", 'if spec is None or name not in feature.secrets or f"secret:{name}" not in feature.grant:',
       "if spec is None:")]),
    ("a feature can set the secret's header itself", "secrets",
     [("_surface.py", "        if theirs:\n", "        if False:\n")]),
    ("secrets are keyed by name, not user", "secrets",
     [("_surface.py", "key = to_json([user, name])", "key = to_json([name])"),
      ("_surface.py", "self._secret_store.get(to_json([user, name]))", "self._secret_store.get(to_json([name]))")]),
    ("a veto doesn't stop the handlers after it", "before",
     [("_surface.py", 'return {"payload": current, "vetoed": {"feature": f.name, "id": f.id, "reason": answer["veto"]},\n'
                      '                            "deliveries": deliveries}', "pass")]),
    ("a change isn't checked against the hook's changes", "before",
     [("_surface.py", 'problem = check_shape(answer["change"], shape)', "problem = None")]),
    ("a revoked hook scope keeps working", "before",
     [("_surface.py", 'if not await self._allowed(f.user, hook["scope"]):', "if False:")]),
    ("install doesn't require a hook's scope", "before",
     [("_surface.py", 'if hook["scope"] not in granted:', "if False:")]),
    ("before hooks go to every user's features", "before",
     [("_surface.py", "if f.user == user and event in f.on]:\n            delivery", "if event in f.on]:\n            delivery")]),
    ("prototype keys pass in a change", "before",
     [("_surface.py", 'bad = forbidden_key(answer["change"])', "bad = None")]),
    ("approval is never asked", "approvals",
     [("_surface.py", "            if _effect_of(cap) in self.approval_effects:\n                self._approval(feature, capability, cap, value, entry)\n", "")]),
    ("an approval is used more than once", "approvals",
     [("_surface.py", '            del self._approvals[found["id"]]\n            return', "            return")]),
    ("a denial lets the call run", "approvals",
     [("_surface.py", 'if found and found["status"] == "denied":', 'if found and found["status"] == "denied" and False:')]),
    ("the input isn't part of the match", "approvals",
     [("_surface.py", "key = to_json([feature.id, capability, json.dumps(", "key = to_json([feature.id, capability, 0 and json.dumps(")]),
    ("approvals never expire", "approvals",
     [("_surface.py", 'if a["_expires"] <= now]', "if False]")]),
    ("no bound on waiting calls", "approvals",
     [("_surface.py", "if waiting >= APPROVALS_WAITING:", "if False:")]),
    ("an undeclared effect is read", "approvals",
     [("_surface.py", 'return cap.get("effect") or "write"', 'return cap.get("effect") or "read"')]),
    ("GRAFT.md doesn't mark approvals", "approvals",
     [("_describe.py", "{approval_mark if c.get('approval') else ''}", "")]),
    ("the waiting error names the user by id", "approvals",
     [("_surface.py", "it needs the user\\'s yes '", "it needs {feature.user}\\'s yes '")]),
    ("GRAFT.md says nothing of event handlers", "approvals",
     [("_describe.py", "event handler asks too", "event handler doesn't")]),
    ("restore skips the policy", "restart",
     [("_surface.py", "if not await self._allowed(user, scope):", "if record is None and not await self._allowed(user, scope):")]),
    ("restored features get new ids", "restart",
     [("_surface.py", '            id = record["id"]\n', '            id = f"f{self._next_id}"\n')]),
    ("uninstall leaves the saved record", "restart",
     [("_surface.py", "            return [r for r in records if r.get(\"id\") != id] if gone else None", "            return None"),
      ("_surface.py", 'drop = self._update_installs(lambda records: [r for r in records if r.get("id") != feature.id])',
       "drop = self._update_installs(lambda records: None)")]),
    ("new ids ignore the saved ones", "restart",
     [("_surface.py", 'highest = max([self._next_id - 1, *(_id_number(r.get("id")) for r in records)])',
       "highest = self._next_id - 1")]),
    ('"*" is saved, so restore widens it', "restart",
     [("_surface.py", '"grant": list(granted), "limits"', '"grant": ["*"] if "*" in grant else list(granted), "limits"')]),
    ("audit entries don't name the code that ran", "provenance",
     [("_surface.py", '                 "feature_hash": feature.hash,\n', "")]),
    ("the hash isn't of the exact source", "provenance",
     [("_surface.py", 'digest = hashlib.sha256(source.encode("utf-8")).hexdigest()\n        storage_key',
       'digest = hashlib.sha256(source.encode("latin-1", "replace")).hexdigest()\n        storage_key')]),
    ("a bad origin is accepted", "provenance",
     [("_surface.py", "if origin is not None and (not isinstance(origin, str) or not origin):", "if False:")]),
    ("time.now has no hour", "timezones",
     [("_builtins.py", '"month": payload["month"], "hour": payload["hour"],', '"month": payload["month"],')]),
    ("time.now ignores the user's time zone", "timezones",
     [("_surface.py", "return time_now(self.now(), await self._zone_of(feature.user))", "return time_now(self.now())")]),
    ("scheduled events use the host's time zone", "timezones",
     [("_surface.py", "payload, periods = clock_of(now, zones[f.user])", "payload, periods = clock_of(now)")]),
    ("an unknown zone from the lookup is used", "timezones",
     [("_surface.py", "return zone if zone is not None and not zone_problem(zone) else None", "return zone")]),
    ("a failing zone lookup isn't caught", "timezones",
     [("_surface.py", "            return zone if zone is not None and not zone_problem(zone) else None\n        except Exception:\n            return None",
       "            return zone if zone is not None and not zone_problem(zone) else None\n        except ZeroDivisionError:\n            return None")]),
    ("a bad surface time zone is accepted", "timezones",
     [("_surface.py", '                raise GraftError(f"time_zone: {problem}")', "                pass")]),
    ("scheduled events re-fire in the same period", "schedule",
     [("_surface.py", "periods[event] <= last", "periods[event] < last")]),
    ("a timed-out feature keeps running", "sandbox",
     [("_sandbox.py", 'self._kill(f"This feature was stopped after running longer', '(lambda reason: None)(f"This feature was stopped after running longer')]),
    ("capability calls per run aren't capped", "sandbox",
     [("_sandbox.py", 'if self._calls > self._limits["calls"]:', "if False:")]),
    ("the memory cap is only QuickJS's own limit", "sandbox",
     [("_quickjs.py", "            if requested > me.max_bytes:\n                return 0", "            if False:\n                return 0"),
      ("_quickjs.py", "wasmtime.Limits(BASE_PAGES, self.max_bytes // 65536)", "wasmtime.Limits(BASE_PAGES, 32768)")]),
]


def broken_copy(index, edits, root: Path):
    target = root / f"graft_mutant_{index}"
    shutil.copytree(PACKAGE, target, ignore=shutil.ignore_patterns("__pycache__"))
    for module, old, new in edits:
        path = target / module
        text = path.read_text("utf-8")
        if text.count(old) != 1:
            raise AssertionError(f"{module}: expected exactly one {old!r}; update this mutation to match the code")
        path.write_text(text.replace(old, new), "utf-8")
    spec = importlib.util.spec_from_file_location(target.name, target / "__init__.py",
                                                  submodule_search_locations=[str(target)])
    module = importlib.util.module_from_spec(spec)
    sys.modules[target.name] = module
    spec.loader.exec_module(module)
    return module


class BrokenSdksAreCaught(unittest.TestCase):
    def test_each_broken_sdk_fails_its_cases(self):
        with tempfile.TemporaryDirectory() as tmp:
            for i, (what, case_file, edits) in enumerate(MUTATIONS):
                with self.subTest(what):
                    mutant = broken_copy(i, edits, Path(tmp))
                    results = asyncio.run(conformance_runner.run_suite(case_file, mutant.surface))
                    failed = [c["name"] for c, ok, _ in results if not ok and c.get("level") != "should"]
                    self.assertTrue(failed, f"{what}: cases/{case_file}.json still passes against this broken SDK")


if __name__ == "__main__":
    unittest.main()
