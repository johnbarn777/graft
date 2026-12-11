# Sharing features between users

Written 2026-12-09. A proposal; none of it is built.

A feature is already one plain JavaScript file, so sharing it needs no new
noun and no new format: send the file. The work is making it safe to install
something a stranger's agent wrote.

## What travels, and what never does

| Travels | Stays with each user |
| --- | --- |
| The code | Grants |
| | Stored data |
| | Audit log and usage |

A shared feature acts as the person who installs it, with only what that person
grants, inside the company's `canGrant` policy.

## Git first

Any file at a URL is enough. A plain Git repository works well:

```
my-grafts/
  actual-budget/
    tip-merge.js
    defer-prepaid.js
  LICENSE
```

- No registry to run. History, forks, issues and review come free.
- A GitHub topic such as `graft-feature` makes repositories findable.
- An install is pinned to a commit. Nothing updates by itself.

Later, in order: "share with my team" inside the host app, then a registry with
review and approval (VISION.md lists one as a paid feature).

## Installing someone else's feature

1. Fetch the source from the URL, at one commit.
2. **Inspect** it: name, commands, events, needs, scopes and network domains.
3. Show the person what it can do in plain words, for example "reads your
   transactions and sends data to api.example.com".
4. Grant exactly what was shown. Never `"*"`.
5. Install, and keep the URL and commit with it.

Step 2 needs a new call. Today `install` takes the grants up front, so there is
no way to ask a file what it wants. Something like `surface.inspect(source)`
would load it in the sandbox, where capability calls are already refused during
loading, and return that list. The ten-line example stays ten lines.

## What the sandbox does not protect against

- **Data leaving.** A feature with read access and one network domain can send
  what it reads to that domain. The install screen has to say so.
- **Damage within a grant.** A feature with write access can write bad data.
  Approval of single calls helps: destructive ones wait for the user's yes by
  default, and a host can require it for every write (`approve`).
- **A bad update.** Code under the same install name keeps the stored data.
  Show the new code on every update, and ask for grants again when `needs` or
  `network` change.
- **Borrowed names.** The host picks the install name, for example from the
  source URL. A feature's own name never keys storage (SPEC section 5).
- **Claims of popularity.** Usage numbers sent by an author can't be verified.
  Don't show them as a reason to trust.

## Versions (to scope later)

Once features are shared, "which code is this, and can I go back?" has to have
an answer. Git versions the files; the host has to version what is installed.

**What a version is.** A hash of the source is the identity: exact, and needing
nothing from the author. A version label or Git tag is only for people to read.

**What the host needs to do:**

| Need | Notes |
| --- | --- |
| Record the hash and origin of each install | Done: `feature.hash`, `install(..., { origin })`, and `featureHash` in each audit entry |
| Update on request, never by itself | Show the code changes and any new `needs` or `network` |
| Roll back to an earlier version | Keep the old sources, not just their hashes |
| Keep data across versions | Install under a stable name. Without one, storage is tied to the exact source, and uninstalling deletes it |
| Handle data a newer version wrote | The hard one. An older version may not read it. Options: snapshot storage before an update, or let a feature declare how to upgrade |
| Survive a surface change | `graft migrate` (DESIGN.md phase 9) asks an agent to update the feature, then re-runs its checks |

Rolling back restores the code, not what it already changed in the app.

**Order:** record hashes first, because history that wasn't recorded can't be
recovered. Then update and rollback, then data upgrades.

## Rules for companies

A company decides where features may come from: any URL, its own organization's
repository, or none. That is a host setting alongside `canGrant`.

## Open questions

- Should a feature say which surface and version it was written for? Without
  it, a mismatch only shows as an install error. It should stay optional.
- Command input shapes (DESIGN.md phase 6) would let a host draw a form for a
  stranger's command.
- A shared feature needs a license, and so does one given back to maintainers.
