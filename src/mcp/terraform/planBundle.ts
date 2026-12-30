/**
 * The redacted plans a credentials job hands to the jobs that hold none.
 *
 * WHY A BUNDLE. A plan needs cloud credentials and the agent must not hold them (a
 * prompt-injected agent with a role in reach can use it). The job boundary is the
 * fix: one job, with the role and no model, plans every root of the PR's head
 * commit, redacts each plan ([[redactPlan]]) and writes this document; the agent job
 * and the verdict job read it. It is bound to the commit and the tree it was taken
 * of, so a bundle can never speak for code it did not see.
 *
 * WHAT IS IN IT: `{ version, sha, fingerprint, roots: [{ dir, stable, plan }] }`.
 * `sha` is the commit; `fingerprint` is [[planTreeFingerprint]] of the checkout the
 * plan read (the edit-since-plan check the gates already use); each root's `plan` is
 * its `terraform show -json` document AFTER redaction, and `stable` is whether a
 * second plan of that root agreed with the first.
 *
 * A reader refuses a plan that was not redacted (`arkwarden_redacted`), so a raw plan
 * cannot enter a job through this door whatever wrote the file.
 */

import { readFileSync } from "node:fs";
import { redactPlanJson } from "@arkwarden/core/planRedact";
import { analysePlanPairs, type PairAnalysis } from "#app/mcp/terraform/planPairs";
import { jsonStrings } from "#app/mcp/terraform/planPreflightInputs";
import { isUnfingerprintable } from "#app/mcp/terraform/treeFingerprint";
import { type PlanSummary, parseTerraformPlanFile, summaryFromPlanFile } from "#app/scan/index";

const PLAN_BUNDLE_VERSION = 1;

export interface PlanBundleRoot {
  /** the root's directory relative to the planned checkout ("." for the top level). */
  dir: string;
  /** a second plan of this root produced the same change set. */
  stable: boolean;
  stabilityReason?: string | undefined;
  /** `terraform show -json` after redaction. */
  plan: Record<string, unknown>;
}

export interface PlanBundle {
  version: typeof PLAN_BUNDLE_VERSION;
  /** the commit the plan job checked out. */
  sha: string;
  /** [[planTreeFingerprint]] of that checkout, taken before `terraform init`. */
  fingerprint: string;
  roots: PlanBundleRoot[];
}

/** a git object id: SHA-1 or SHA-256, lower-case hex. A branch name is never one. */
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** names whose values are secrets; the rest (regions, ids, file paths) may appear in a plan. */
const SECRET_NAME =
  /SECRET|TOKEN|PASSWORD|ACCESS_KEY|PRIVATE_KEY|CREDENTIALS|CLIENT_CERTIFICATE$|CLIENT_KEY$|KEYFILE_JSON$/i;
/** variables that name a file holding a credential. */
const SECRET_FILE_NAME = /(?:TOKEN_FILE|TOKEN_FILE_PATH|APPLICATION_CREDENTIALS)$/;
/** a secret's name or ARN says where it is kept, not what it is. */
const POINTER_NAME = /_(FILE|PATH|URL|NAME|ARN)$|^TF_VAR_.*_ID$/i;
/** below this a value is too common to mean anything. */
const MIN_SECRET_LENGTH = 8;

function jobSecrets(env: Record<string, string>): [name: string, value: string][] {
  const out: [string, string][] = [];
  for (const [name, value] of Object.entries(env)) {
    if (SECRET_FILE_NAME.test(name)) {
      try {
        const text = readFileSync(value, "utf8").trim();
        out.push([name, text]);
        const key = (JSON.parse(text) as { private_key?: unknown }).private_key;
        if (typeof key === "string") out.push([name, key.trim()]);
      } catch {
        // no such file, or not JSON: the whole text is what is looked for
      }
    } else if (SECRET_NAME.test(name) && !POINTER_NAME.test(name)) {
      out.push([name, value]);
    }
  }
  return out.filter(([, value]) => value.length >= MIN_SECRET_LENGTH);
}

/**
 * The name of the first secret found in any string of `doc`, as it is or in base64.
 * A backstop only: other encodings pass it, so the preflight is still needed.
 */
function leakedSecret(doc: unknown, secrets: [string, string][]): string | undefined {
  if (secrets.length === 0) return undefined;
  for (const text of jsonStrings(doc)) {
    const decoded = /^[A-Za-z0-9+/_-]{8,}={0,2}$/.test(text)
      ? Buffer.from(text, "base64").toString("utf8")
      : "";
    for (const [name, value] of secrets) {
      const encoded = Buffer.from(value, "utf8").toString("base64").replace(/=+$/, "");
      if (text.includes(value) || text.includes(encoded) || decoded.includes(value)) return name;
    }
  }
  return undefined;
}

/**
 * Build the bundle from the raw `terraform show -json` text of each root, redacting
 * each as it goes. Throws when a document is not a plan or there is nothing to
 * attest, so a caller that writes only on success writes nothing on failure.
 */
export function buildPlanBundle(input: {
  sha: string;
  fingerprint: string;
  /** the variables Terraform was given; a plan holding one of their secrets is refused. */
  credentials?: Record<string, string> | undefined;
  roots: {
    dir: string;
    stable: boolean;
    stabilityReason?: string | undefined;
    showJson: string;
  }[];
}): PlanBundle {
  if (input.roots.length === 0)
    throw new Error("no roots were planned, so there is nothing to bundle");
  const secrets = jobSecrets(input.credentials ?? {});
  const roots = input.roots.map((r): PlanBundleRoot => {
    // redactPlanJson throws on a document that is not valid JSON or not an object
    const plan = JSON.parse(redactPlanJson(r.showJson)) as Record<string, unknown>;
    if (typeof plan.format_version !== "string" || plan.format_version === "") {
      throw new Error(`root ${r.dir}: the document is not a Terraform plan (no format_version)`);
    }
    const leaked = leakedSecret([plan, r.stabilityReason ?? ""], secrets);
    if (leaked !== undefined) {
      throw new Error(
        `root ${r.dir}: the plan holds the value of ${leaked}, a credential of this job, so no bundle is written`,
      );
    }
    return {
      dir: r.dir,
      stable: r.stable,
      ...(r.stabilityReason === undefined ? {} : { stabilityReason: r.stabilityReason }),
      plan,
    };
  });
  return { version: PLAN_BUNDLE_VERSION, sha: input.sha, fingerprint: input.fingerprint, roots };
}

export function serializePlanBundle(bundle: PlanBundle): string {
  return `${JSON.stringify(bundle, null, 2)}\n`;
}

/** Read a bundle document. Throws, naming the problem and never quoting the document, on anything unexpected. */
export function parsePlanBundle(raw: string): PlanBundle {
  let doc: unknown;
  try {
    doc = JSON.parse(raw);
  } catch {
    throw new Error("the plan bundle is not valid JSON");
  }
  if (!isObj(doc)) throw new Error("the plan bundle is not a JSON object");
  if (doc.version !== PLAN_BUNDLE_VERSION) {
    throw new Error(`the plan bundle has an unsupported version (expected ${PLAN_BUNDLE_VERSION})`);
  }
  if (typeof doc.sha !== "string" || !COMMIT_ID.test(doc.sha)) {
    throw new Error("the plan bundle's sha is not a commit id");
  }
  if (typeof doc.fingerprint !== "string" || doc.fingerprint === "") {
    throw new Error("the plan bundle carries no tree fingerprint");
  }
  if (!Array.isArray(doc.roots) || doc.roots.length === 0) {
    throw new Error("the plan bundle holds no roots");
  }
  const roots = doc.roots.map((entry, i): PlanBundleRoot => {
    if (!isObj(entry)) throw new Error(`root #${i} is not an object`);
    if (typeof entry.dir !== "string" || entry.dir === "") {
      throw new Error(`root #${i} names no directory`);
    }
    if (typeof entry.stable !== "boolean") {
      throw new Error(`root ${entry.dir}: it does not say whether the plan was stable`);
    }
    const plan = entry.plan;
    if (!isObj(plan)) throw new Error(`root ${entry.dir}: it carries no plan`);
    if (plan.arkwarden_redacted !== true) {
      throw new Error(`root ${entry.dir}: the plan was not redacted, so it is refused`);
    }
    if (typeof plan.format_version !== "string" || plan.format_version === "") {
      throw new Error(`root ${entry.dir}: the document is not a Terraform plan`);
    }
    return {
      dir: entry.dir,
      stable: entry.stable,
      ...(typeof entry.stabilityReason === "string"
        ? { stabilityReason: entry.stabilityReason }
        : {}),
      plan,
    };
  });
  return { version: PLAN_BUNDLE_VERSION, sha: doc.sha, fingerprint: doc.fingerprint, roots };
}

/**
 * Why a bundle does not describe the tree in front of the reader, or undefined when
 * it does. Both halves must match: the commit (the bundle is for THIS head) and the
 * fingerprint (nothing was edited since, and the reader's checkout is the plan's).
 * A tree that could not be fingerprinted in full has no identity and matches nothing.
 */
export function bundleBindingProblem(
  bundle: PlanBundle,
  tree: { sha: string | undefined; fingerprint: string },
): string | undefined {
  if (tree.sha === undefined || tree.sha !== bundle.sha) {
    return `the plan bundle was taken of commit ${bundle.sha.slice(0, 12)}, not of this checkout's commit${
      tree.sha === undefined ? " (which could not be read)" : ` ${tree.sha.slice(0, 12)}`
    }`;
  }
  if (isUnfingerprintable(tree.fingerprint) || tree.fingerprint !== bundle.fingerprint) {
    return "the plan bundle was taken of a different tree than this checkout holds (the Terraform files differ from the ones that were planned)";
  }
  return undefined;
}

/** What one root of a bundle contributes to the plan tool's recorded facts. */
export function bundleRootFacts(root: PlanBundleRoot): {
  summary: PlanSummary;
  stable: boolean;
  stabilityReason: string | undefined;
  pairs: PairAnalysis;
} {
  const file = parseTerraformPlanFile(JSON.stringify(root.plan));
  return {
    summary: summaryFromPlanFile(file),
    stable: root.stable,
    stabilityReason: root.stabilityReason,
    pairs: analysePlanPairs(file.resourceChanges),
  };
}
