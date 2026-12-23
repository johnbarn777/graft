"""Several real processes on one store, a SQLite file. The rules are conformance cases (cases/processes.json); this
checks that they hold between processes, with a store like the README's."""

import asyncio
import multiprocessing
import sqlite3
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

import graft  # noqa: E402

COUNTER = """export const commands = {
  count: ({ key }) => graft.storage.set({ key, value: 1 }), keys: () => graft.storage.keys(),
};"""
DAILY = """export const needs = ["notes.add", "notes.wipe"];
export const commands = { wipe: () => graft.notes.wipe() };
export const on = { "every.day": (e) => graft.notes.add({ text: e.day }) };"""
HELLO = 'export const commands = { hi: () => "hi" };'


class SqliteStore:
    def __init__(self, path):
        self.db = sqlite3.connect(path, timeout=5, isolation_level=None)
        self.db.execute("CREATE TABLE IF NOT EXISTS graft (key TEXT PRIMARY KEY, value TEXT NOT NULL)")

    def get(self, key):
        row = self.db.execute("SELECT value FROM graft WHERE key = ?", (key,)).fetchone()
        return row and row[0]

    def set(self, key, text):
        self.db.execute("INSERT INTO graft VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", (key, text))

    def delete(self, key):
        self.db.execute("DELETE FROM graft WHERE key = ?", (key,))

    def swap(self, key, old, new):
        if old is None:
            return self.db.execute("INSERT INTO graft VALUES (?, ?) ON CONFLICT (key) DO NOTHING", (key, new)).rowcount == 1
        return self.db.execute("UPDATE graft SET value = ? WHERE key = ? AND value = ?", (new, key, old)).rowcount == 1


def host_process(path, pipe):
    """One of the host's processes: does each (op, args) it's sent, and answers (ok, value)."""
    store = SqliteStore(path)
    store.db.execute("CREATE TABLE IF NOT EXISTS notes (text TEXT)")
    clock = [datetime(2026, 12, 21, 10, tzinfo=timezone.utc)]

    def note(text):
        store.db.execute("INSERT INTO notes VALUES (?)", (text,))

    async def main():
        s = graft.surface(name="Notes", store=store, schedule=True, time_zone="UTC", now=lambda: clock[0], capabilities={
            "notes.add": {"does": "Add a note.", "scope": "notes", "input": {"text": "string"},
                          "run": lambda value, who: note(value["text"])},
            "notes.wipe": {"does": "Wipe.", "scope": "notes", "effect": "destructive", "run": lambda value, who: note("wiped")},
        })

        async def do(op, *args):
            if op == "restore":
                return await s.restore()
            if op == "install":
                return [(await s.install(source, user="ana", grant=["notes"], name=name)).id for source, name in args]
            if op == "uninstall":
                return await s.uninstall(*args)
            if op == "sync":
                await s.sync("ana")
                return len(s.features("ana"))
            if op == "run":
                name, command, inputs = args
                feature = next(f for f in s.features("ana") if f.name == name)
                return [await feature.run(command, value) for value in inputs]
            if op == "approve":
                return (await s.approve((await s.approvals("ana"))[0]["id"]))["status"]
            if op == "tick":
                clock[0] = datetime(2026, 12, *args, 10, tzinfo=timezone.utc)
                return len(await s.tick())
            if op == "notes":
                return [r[0] for r in store.db.execute("SELECT text FROM notes ORDER BY text")]

        while True:
            asked = await asyncio.to_thread(pipe.recv)
            if asked is None:
                return s.close()
            try:
                pipe.send((True, await do(*asked)))
            except Exception as error:
                pipe.send((False, str(error)))

    asyncio.run(main())


class SeveralProcesses(unittest.TestCase):
    def test_two_processes_on_one_sqlite_store_agree(self):
        spawn = multiprocessing.get_context("spawn")
        with tempfile.TemporaryDirectory() as folder:
            pipes, processes = [], []
            for _ in range(2):
                ours, theirs = spawn.Pipe()
                process = spawn.Process(target=host_process, args=(f"{folder}/app.db", theirs), daemon=True)
                process.start()
                pipes.append(ours)
                processes.append(process)

            def send(at, *asked):
                pipes[at].send(asked)

            def answer(at):
                self.assertTrue(pipes[at].poll(60), "the process should answer")
                return pipes[at].recv()

            def ask(at, *asked):
                send(at, *asked)
                ok, value = answer(at)
                self.assertTrue(ok, value)
                return value

            def both(first, second=None):
                send(0, *first)
                send(1, *(second or first))
                return [answer(0), answer(1)]

            try:
                self.assertEqual(both(("restore",)), [(True, [])] * 2)
                made = both(("install", *[(COUNTER, f"a{i}") for i in range(10)]),
                            ("install", *[(COUNTER, f"b{i}") for i in range(10)]))
                self.assertTrue(all(ok for ok, _ in made), made)
                self.assertEqual(len({id for _, ids in made for id in ids}), 20, "every install has its own id")
                self.assertEqual(both(("sync",)), [(True, 20)] * 2, "and none is lost")

                counted = both(("run", "a0", "count", [{"key": f"x{i}"} for i in range(20)]),
                               ("run", "a0", "count", [{"key": f"y{i}"} for i in range(20)]))
                self.assertTrue(all(ok for ok, _ in counted), counted)
                self.assertEqual(len(ask(0, "run", "a0", "keys", [{}])[0]), 40, "no saved value is lost")

                ask(0, "uninstall", made[0][1][0])
                send(1, "run", "a0", "keys", [{}])
                ok, error = answer(1)
                self.assertFalse(ok)
                self.assertIn("a0 was uninstalled", error)

                ask(0, "install", (DAILY, "daily"))
                ask(1, "sync")
                for day in (22, 23, 24):
                    self.assertEqual(sorted(value for _, value in both(("tick", day))), [0, 1])
                self.assertEqual(ask(0, "notes"), ["2026-12-22", "2026-12-23", "2026-12-24"], "each day fired once")

                send(1, "run", "daily", "wipe", [{}])
                self.assertIn("waiting for approval", answer(1)[1])
                self.assertEqual(ask(0, "approve"), "approved")
                self.assertEqual(sorted(ok for ok, _ in both(("run", "daily", "wipe", [{}]))), [False, True], "one yes, one call")
                self.assertEqual(ask(0, "notes").count("wiped"), 1)
            finally:
                for pipe in pipes:
                    pipe.send(None)
                for process in processes:
                    process.join(10)

    def test_a_swap_written_wrong_is_refused_with_what_to_fix(self):
        class Store(dict):
            answer = None

            def swap(self, key, old, new):
                return self.answer

        async def install(answer):
            store = Store()
            store.answer = answer
            await graft.surface(name="S", store=store).install(HELLO, user="u")

        with self.assertRaisesRegex(graft.GraftError, "should return True if it saved, or False"):
            asyncio.run(install(None))
        with self.assertRaisesRegex(graft.GraftError, 'refused to save .* 100 times in a row.*takes None as "nothing is saved"'):
            asyncio.run(install(False))

    def test_restoring_nothing_still_starts_the_schedule(self):
        async def restored():
            s = graft.surface(name="S", schedule=True)
            await s.restore()
            try:
                return s._clock is not None
            finally:
                s.close()

        self.assertTrue(asyncio.run(restored()), "another process may install a scheduled feature later")

    def test_a_feature_installed_while_another_loads_stops_once_uninstalled_elsewhere(self):
        class Store(dict):
            def swap(self, key, old, new):
                if self.get(key) != old:
                    return False
                self[key] = new
                return True

        async def go():
            store, gate = Store(), {}

            async def slowly(user, scope):
                if "wait" in gate:
                    await gate["wait"].wait()
                return True

            web, worker = graft.surface(name="S", store=store, can_grant=slowly), graft.surface(name="S", store=store)
            await web.restore()
            await worker.restore()
            await worker.install(HELLO, user="u", name="x", grant=["net:a.example"])
            wait = gate["wait"] = asyncio.Event()
            loading = asyncio.create_task(web.sync("u"))
            await asyncio.sleep(0.05)
            del gate["wait"]
            y = await web.install(HELLO, user="u", name="y", grant=["net:a.example"])
            wait.set()
            await loading
            await worker.sync("u")
            await worker.uninstall(y.id)
            await y.run("hi")

        with self.assertRaisesRegex(graft.GraftError, "was uninstalled"):
            asyncio.run(go())

    def test_a_feature_can_be_uninstalled_outside_an_event_loop(self):
        store = {}
        s = graft.surface(name="S", store=store)
        feature = asyncio.run(s.install(HELLO, user="u"))
        feature.uninstall()
        self.assertEqual(store['["installs","u"]'], "[]")
        self.assertEqual(s.features("u"), [])


if __name__ == "__main__":
    unittest.main()
