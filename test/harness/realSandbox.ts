import { spawnSync } from "node:child_process";
import { userInfo } from "node:os";
import { findTrustedBinary } from "#app/utils/trustedBinary";

/**
 * Can this machine start the real sandbox: `sudo -n unshare` with the privilege drop, the way a
 * GitHub-hosted runner does? Tests that run commands in a real mount and PID namespace are
 * skipped without it, and only then.
 */
export function realSandboxAvailable(): boolean {
  const [sudo, unshare, setpriv] = ["sudo", "unshare", "setpriv"].map((name) =>
    findTrustedBinary(name),
  );
  if (!sudo || !unshare || !setpriv) return false;
  if (!["bash", "mount", "umount", "env"].every((name) => findTrustedBinary(name))) return false;
  const { uid, gid } = userInfo();
  try {
    const probe = spawnSync(
      sudo,
      [
        "-n",
        unshare,
        "--pid",
        "--fork",
        "--mount-proc",
        setpriv,
        `--reuid=${uid}`,
        `--regid=${gid}`,
        "--clear-groups",
        "--no-new-privs",
        "--",
        "true",
      ],
      { timeout: 10_000, stdio: "ignore", env: {} },
    );
    return probe.status === 0;
  } catch {
    return false;
  }
}
