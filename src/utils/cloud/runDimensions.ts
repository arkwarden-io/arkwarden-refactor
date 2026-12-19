// SPDX-License-Identifier: AGPL-3.0-only
import type { ModelSource, RunnerKind } from "@arkwarden/report-contract/enums";
import { MODEL_SOURCES, RUNNER_KINDS } from "@arkwarden/report-contract/enums";
import { clipField } from "@arkwarden/report-contract/limits";
import type { AgentId } from "#app/external";
import { OPENAI_COMPATIBLE_PROVIDER } from "#app/utils/agent/openaiCompatible";
import { runnerEnv } from "#app/utils/processEnv";
import packageJson from "#package.json" with { type: "json" };

/**
 * The run dimensions a report carries so the Cloud can say which Action version, harness, model
 * source, model provider and runner a run used. Each is optional on the wire: a dimension that is
 * unknown is left out, never sent as null or an empty string, because a blank would read as a
 * value ("a provider named nothing") rather than as "not known".
 */
export type RunDimensions = {
  action_version?: string;
  harness?: string;
  model_source?: ModelSource;
  model_provider?: string;
  runner_kind?: RunnerKind;
  runner_os?: string;
};

/** The wire names of the harnesses; `claude` is Claude Code, which is how the Cloud lists it. */
const HARNESS_NAMES: Readonly<Record<AgentId, string>> = {
  claude: "claude-code",
  opencode: "opencode",
};

function nonEmpty(text: string | undefined): string | undefined {
  const trimmed = text?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * The version of the Action that sent the report: this package's own `version`, which the
 * Action (running `src/entry.ts` directly) and the bundled CLI both carry. Read from the package
 * and not from the environment, so a workflow cannot set it.
 */
export function actionVersionOf(): string | undefined {
  const version = nonEmpty(packageJson.version);
  return version ? clipField("run", "action_version", version) : undefined;
}

/** The harness that ran the run, under its wire name; undefined when no harness ran. */
export function harnessOf(agent: AgentId | undefined): string | undefined {
  return agent ? clipField("run", "harness", HARNESS_NAMES[agent]) : undefined;
}

/**
 * Who serves a model id, read from its `provider/` prefix (`anthropic`, `openai`, `google`, ...),
 * lower-cased. A raw Bedrock or Vertex id has no prefix and names no provider here, and a custom
 * OpenAI-compatible endpoint's model id (which can itself contain a `/`) reports as
 * `openai-compatible` rather than as whatever organisation the id happens to start with. Never a
 * key or an endpoint.
 */
export function modelProviderOf(model: string | undefined): string | undefined {
  const name = nonEmpty(model);
  if (!name) return undefined;
  const slash = name.indexOf("/");
  if (slash <= 0) return undefined;
  const prefix = name.slice(0, slash).trim().toLowerCase();
  if (prefix === OPENAI_COMPATIBLE_PROVIDER) return prefix;
  return prefix ? clipField("run", "model_provider", prefix) : undefined;
}

/** `RUNNER_ENVIRONMENT` when it names one of the two kinds the contract carries; anything else is left out. */
export function runnerKindOf(): RunnerKind | undefined {
  const value = nonEmpty(runnerEnv.RUNNER_ENVIRONMENT);
  return RUNNER_KINDS.find((kind) => kind === value);
}

/** `RUNNER_OS` (`Linux`, `Windows`, `macOS`), clipped to the contract's cap; undefined when unset. */
export function runnerOsOf(): string | undefined {
  const value = nonEmpty(runnerEnv.RUNNER_OS);
  return value ? clipField("run", "runner_os", value) : undefined;
}

/** A model source only when it is one the contract carries. */
function modelSourceOf(source: ModelSource | undefined): ModelSource | undefined {
  return MODEL_SOURCES.find((known) => known === source);
}

/** The six dimensions for a run, with every unknown one left out of the object. */
export function runDimensionsOf(state: {
  model?: string | undefined;
  harness?: AgentId | undefined;
  modelSource?: ModelSource | undefined;
}): RunDimensions {
  const dimensions: RunDimensions = {};
  const actionVersion = actionVersionOf();
  const harness = harnessOf(state.harness);
  const modelSource = modelSourceOf(state.modelSource);
  const modelProvider = modelProviderOf(state.model);
  const runnerKind = runnerKindOf();
  const runnerOs = runnerOsOf();
  if (actionVersion) dimensions.action_version = actionVersion;
  if (harness) dimensions.harness = harness;
  if (modelSource) dimensions.model_source = modelSource;
  if (modelProvider) dimensions.model_provider = modelProvider;
  if (runnerKind) dimensions.runner_kind = runnerKind;
  if (runnerOs) dimensions.runner_os = runnerOs;
  return dimensions;
}
