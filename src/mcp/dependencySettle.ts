import type { ToolState } from "#app/toolState";
import { log } from "#app/utils/cli";

/**
 * Wait for the dependency installation in progress, if any, to stop before fork code is
 * checked out.
 *
 * The install is planned once, against the tree as it was then. `checkout_pr` can mark the
 * tree untrusted and check out a fork's code while that install is still running. Call this
 * AFTER the tree is marked untrusted: from then on no further install command starts
 * (`runInstall` re-checks the trust before each one and the prep phase reports "not run"),
 * so waiting only lets the command already running finish, and the fork's code is never
 * checked out under a running install.
 */
export async function settleDependencyInstallation(
  toolState: Pick<ToolState, "dependencyInstallation">,
): Promise<void> {
  const state = toolState.dependencyInstallation;
  if (state?.status !== "in_progress" || !state.promise) return;
  log.info("» waiting for the dependency installation in progress to stop before checking out");
  try {
    await state.promise;
  } catch {
    // its failure is reported through the installation's own state; only its end matters here
  }
}
