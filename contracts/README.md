# Cross-project contract fixtures

`cloud-suppressions.infraweaver.yml` is the one seam between the **Cloud UI**
(`infraweaver-ui`) and the **engine** (`infraweaver-action`): the UI authors a
suppression policy and writes it to `.infraweaver.yml`; the engine parses that file
and decides which findings to silence. The two sides share no code — only this
file format — so it can drift silently (change the shape on one side and a user's
Cloud suppression stops working in their PR, with no error).

This fixture pins the seam from both sides:

| Side | Test | Asserts |
|------|------|---------|
| UI serializer | `infraweaver-ui/tests/suppression-yaml.test.ts` | `policyToYaml` still **produces** this exact YAML |
| Engine parser | `infraweaver-action/src/mcp/terraform/suppressions.contract.test.ts` | the engine still **honours** it (rule match, expiry, path scope) |

The file is exactly what `policyToYaml` emits for the canonical policy set in the
UI test. **Regenerate it from `policyToYaml`; never hand-edit it** — a hand-edit
that "fixes" one test just moves the drift to the other.

## Why the file is committed twice

Each repo carries its own copy at `contracts/cloud-suppressions.infraweaver.yml`,
and each side's test reads **its own repo's copy**. That is deliberate: a fixture
living only outside both checkouts is unversioned and absent in CI, so the guard
silently never runs where it matters most. Vendoring it means the contract test
is a real gate in every isolated CI run.

The cost of two copies is that they can diverge. Both tests close that with a
second assertion: when the sibling repo *is* checked out (local dev — the only
place the format is actually edited), they byte-compare the two copies and fail
if they differ. That check skips with a visible marker in isolated CI, the same
honest-limit pattern `infraweaver-action/test/uiInputDocs.test.ts` uses.

So: change the format → regenerate this file from `policyToYaml` → copy it to the
sibling repo → run both suites.
