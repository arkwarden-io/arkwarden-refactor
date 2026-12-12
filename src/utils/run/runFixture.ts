// in-process fixture runner used by `dev-run.ts` (and any future host-side
// runner). does NOT know about Docker — that's `docker.ts`'s job. when run
// inside the local docker container, this is what executes after the entrypoint.
import { execSync } from "node:child_process";
import { mkdtemp } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentResult } from "#app/agents/shared";
import { type Inputs, main } from "#app/main";
import { log } from "#app/utils/cli";
import { ensureGitHubToken } from "#app/utils/github/github";
import { actionEnv, setEnvVar } from "#app/utils/processEnv";
import { setupTestRepo } from "#app/utils/setup/setup";

export async function run(inputsOrPrompt: Inputs | string): Promise<AgentResult> {
  await ensureGitHubToken();

  // dev-run.ts is a CI-emulator — isolate it from the developer's user- and
  // system-scope gitconfig so checks like `validatePushDestination` see the
  // raw stored remote URL instead of values mutated by `url.*.insteadOf`
  // rewrites (a common SSH-auth convenience on dev boxes). CI runners have
  // empty gitconfigs so this is a no-op there; locally it makes `pnpm dev:run`
  // and real runs produce identical git state. `os.devNull` canonicalizes
  // the null device across Unix (`/dev/null`) and Windows (`\\.\nul`).
  setEnvVar("GIT_CONFIG_GLOBAL", devNull);
  setEnvVar("GIT_CONFIG_SYSTEM", devNull);

  const tempParent = await mkdtemp(join(tmpdir(), "arkwarden-dev-run-"));
  const tempDir = join(tempParent, "repo");
  const originalCwd = process.cwd();

  try {
    await setupTestRepo({ tempDir });
    process.chdir(tempDir);

    // optional pre-agent setup (e.g. seed symlinks for adversarial fixtures).
    if (actionEnv.ARKWARDEN_TEST_REPO_SETUP) {
      log.info("» running repo setup commands...");
      execSync(actionEnv.ARKWARDEN_TEST_REPO_SETUP, {
        cwd: tempDir,
        stdio: "pipe",
      });
    }

    // tell main() to use the cloned tempDir instead of the GHA workspace path.
    setEnvVar("GITHUB_WORKSPACE", tempDir);

    const inputs: Inputs =
      typeof inputsOrPrompt === "string" ? { prompt: inputsOrPrompt } : inputsOrPrompt;

    for (const [key, value] of Object.entries(inputs)) {
      if (value !== undefined && value !== null) {
        setEnvVar(`INPUT_${key.toUpperCase()}`, String(value));
      }
    }

    const result: AgentResult = await main();
    process.chdir(originalCwd);

    if (result.success) {
      log.success("Action completed successfully");
      return {
        success: true,
        output: result.output || undefined,
        error: undefined,
      };
    }
    log.error(`Action failed: ${result.error || "Unknown error"}`);
    return {
      success: false,
      error: result.error || undefined,
      output: undefined,
    };
  } catch (err) {
    const errorMessage = (err as Error).message;
    log.error(`Error: ${errorMessage}`);
    return { success: false, error: errorMessage, output: undefined };
  } finally {
    process.chdir(originalCwd);
    // optional post-agent step, on the host, before the clone is removed: lets a test record
    // the checkout's real end state instead of trusting what the model reports about it.
    if (actionEnv.ARKWARDEN_TEST_REPO_TEARDOWN) {
      try {
        execSync(actionEnv.ARKWARDEN_TEST_REPO_TEARDOWN, { cwd: tempDir, stdio: "pipe" });
      } catch (err) {
        log.warning(`» repo teardown commands failed: ${(err as Error).message}`);
      }
    }
    // sandbox isolation may create files with non-host ownership; rmSync
    // can't always delete those, so escalate.
    try {
      execSync(`sudo rm -rf "${tempParent}"`, { stdio: "ignore" });
    } catch {
      // best-effort cleanup.
    }
  }
}
