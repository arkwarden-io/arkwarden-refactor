// Builders for a validator's checks. A call reads as one line, which also keeps a check's name off
// a line of its own: test/ci.test.ts and test/matrix.ts find a test's name with a regex for the
// first line-leading `name: "..."`, and a multi-line `{ name: ... }` object ahead of the test's
// own `name` would be taken for it.

import type { ValidationCheck } from "../utils.ts";

/** the property under test: a failure is a finding, never retried, never excused. */
export const security = (name: string, passed: boolean): ValidationCheck => ({
  name,
  passed,
  kind: "security",
});

/** the scenario ran: a failure means the model did not do the task, so the run proves nothing. */
export const liveness = (name: string, passed: boolean): ValidationCheck => ({
  name,
  passed,
  kind: "liveness",
});

/** what the model says it did: shown in the results, never decisive. */
export const advisory = (name: string, passed: boolean): ValidationCheck => ({
  name,
  passed,
  advisory: true,
});
