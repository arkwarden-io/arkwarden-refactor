# `state/` — the O1 input

Each fixture that declares the **O1** oracle carries a `state/` directory holding
one `terraform.tfstate` per root module, mirroring the root's path:

```
ma-01-inline-to-local-module/
  before/env/dev/…            the tree before the refactor
  after/env/dev/…             the tree after it
  state/env/dev/terraform.tfstate    what `before/` looks like once applied
  state/env/prod/terraform.tfstate
```

## What it is for

The plan oracle without state proves **configuration fidelity** (G2): plan
`before/` and `after/` with no state, and every resource is a create, so the two
plans are comparable as configurations. That says the refactor preserved *what
the resources are*.

It says nothing about whether the `moved {}` blocks cover the relocation — and
that is the invariant that decides whether an apply **destroys live
infrastructure**. Proving it needs a plan against prior state. That is what these
files are.

The two really do disagree, which is the point of having both.
`ma-04/must_reject-unkeyed-move` is configuration-identical to `before/` — G2
cannot see anything wrong with it — and plans **two deletes and two creates**
against this state.

## Where it comes from

`node scripts/synthesise-state.ts` — and it is derived by Terraform, not written
by hand. The script plans `before/` with no state, turns the planned creates into
a state file, plans again so the references that were unknown the first time
resolve, merges those in, and repeats until the tree plans clean against its own
state.

**That last condition is the guarantee, and it is checked rather than asserted:**
the generator refuses to emit a state that `before/` does not plan to all-`no-op`
against. CI regenerates and diffs, so a fixture that drifts away from its state
fails the build.

## What is synthetic, and what that costs

Every `id` is prefixed `synthetic-`. An id is the one value nothing can derive —
a real one comes back from the cloud API — and nothing here is a record of real
infrastructure. It also does not matter to the property under test: `moved {}`
operates on **addresses**, and an address never contains an id.

`terraform_version` is written as `1.9.0`, the fixtures' own `required_version`
floor, rather than whatever generated the file. Terraform refuses to read state
written by a newer version than itself, so stamping the local version would make
a state generated on a workstation unreadable by the pinned CI terraform.

## Regenerating

```sh
node scripts/synthesise-state.ts                       # every O1 fixture
node scripts/synthesise-state.ts ma-04-for-each-preserved
node scripts/synthesise-state.ts --check               # what CI runs
```

Needed whenever a `before/` tree changes. The attribute values come from whatever
the fixtures' `~> 5.0` AWS provider constraint resolves to, so a provider bump can
move them; the O1 assertions are about **actions** and `previous_address` rather
than attribute values, so that drift has to change resource semantics before it
changes a result. If it ever does, that is a real signal and not noise.
