# Hosts in more languages

Written 2026-12-09. This covers the language of the **app** that embeds Graft.
Features stay JavaScript everywhere (SPEC section 3), so one feature runs on any
host and agents have one thing to learn.

## The pattern

Node and Python already do it this way (DESIGN.md, decision 2):

1. Run the same `quickjs.wasm` under the language's WebAssembly runtime.
2. Supply the emscripten imports it expects.
3. Write the surface, built-ins and contract renderer in that language.
4. Pass the same conformance cases with a runner of its own.

The engine is shared. The checks around it are written once per language, which
is both the cost and the thing the conformance suite keeps honest.

## Rust (proposed next SDK)

Rust fits the pattern well: [wasmtime](https://wasmtime.dev) is itself a Rust
library, so there is no binding layer, and
`python/graft/_quickjs.py` is a working map of the imports and exports.

Why not bind QuickJS natively (for example with `rquickjs`): it is a second
engine build, so limits and language behavior could drift between hosts. It
remains the fallback if wasmtime proves too heavy a dependency for desktop
apps. Measure that first.

The API should read like the other two:

```rust
let notes = graft::surface("Notes")
    .capability("notes.list", Capability::new("List the user's notes.")
        .scope("notes:read")
        .run(|_input, who| async move { Ok(db.notes_for(&who.user).await?) }))
    .build()?;

let feature = notes
    .install(source, Install::user("ana").grant(["notes:read"]))
    .await?;
feature.run("Count my notes", json!({})).await?;
```

Details to get right, mostly where Rust's JSON differs from JavaScript's:

- `serde_json` sorts object keys unless `preserve_order` is on. Order shows up
  in GRAFT.md, graft.json and storage keys.
- It writes a float `1.0` as `1.0`, where `JSON.stringify` writes `1`. This
  changes byte quotas and parity checks.
- Decide what a non-finite number does, and record it in SPEC section 6.
- Only `graft::CapabilityError` shows its message to a feature. Every other
  error, and a panic, becomes "internal error".
- Reject prototype keys at any depth, naming the last one found.
- Normalize fetch URLs the WHATWG way (the `url` crate does).
- Cap the instance's WebAssembly memory. The engine's own limit never trips.
- Enter instances off the async runtime's threads, one job at a time, and stop
  them by epoch as well as by the interrupt handler, which the engine's own
  loops never call.

**Done when:** a `rust/` crate passes every conformance case, its broken copies
are caught as Python's are, and the notes demo produces byte-identical GRAFT.md
and graft.json.

For scale, the Python SDK is about 1,800 lines of Python plus a runner of about
400.

### When to build it

Each SDK adds a place every behavior change must land. So build Rust when
either is true:

- a real Rust host wants it (a Tauri desktop app, or a Rust server); or
- protocol 0.3 has settled, so the port isn't chasing it.

It does not help the first adoption targets: the apps shortlisted in
[ADOPTION.md](ADOPTION.md) run on Node.

## Other languages

| Language | WebAssembly runtime to try |
| --- | --- |
| Go | wazero |
| Java and Kotlin | Chicory |
| .NET | wasmtime-dotnet |

None of these has been tried with this `quickjs.wasm`.

## Options set aside

- **One core with bindings** (Rust, exposed to Node and Python). One copy of the
  security checks, but it rewrites two working SDKs and adds native builds.
  Revisit if keeping several SDKs in step starts to hurt.
- **A sidecar process** any language talks to over JSON. Quick to add, but it is
  one more thing to run, and it joins the trust boundary. *Reopened 2026-12-23 as
  a question, not a plan:* most of Karakeep's integration is plumbing its own API
  and webhooks can replace. A trial next to an unchanged Karakeep worked
  ([results](../examples/karakeep/README.md)). Maintainers are asked which they'd prefer
  ([FOR-MAINTAINERS.md](FOR-MAINTAINERS.md)); don't build it further before they answer
  and the owner says so.
- **Features written in other languages.** It would break "a feature runs on any
  host".
