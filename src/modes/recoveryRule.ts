/**
 * Prompt rule for every mode that may write or change a data store: how to set the values a
 * recovery depends on. The scanners say THAT a backup, a retention period or a final snapshot is
 * missing; how much to keep is the owner's decision, it costs money, and no scanner reads it.
 * CostOptimization carries it for the opposite reason: a shorter retention is a saving that
 * nobody sees until a restore is needed.
 */
export const RECOVERY_RULE = `**Recovery settings (backups, retention, snapshots, point-in-time recovery, versioning, replication, deletion protection).** The setting is yours to fix; the numbers belong to the owner.
- **Never weaken one.** Do not shorten a retention period, turn a backup or a protection off, or remove a second region, for any reason, a saving included. If that looks right, say so in the report and leave it for a human.
- **Take the value from this repository first**: the variable, the local or the value already used for the same kind of data store. When there is none, write the smallest value that clears the finding, and name it in the PR body as a number the owner should confirm. Never invent a recovery objective (RPO or RTO).
- **Keep environments apart.** When the same code serves production and other environments, set the value through a variable: its default is the safe value, and a non-production environment may set a lower one. A test environment that is short-lived by design may skip a final snapshot: say why, do not "fix" it silently.
- **A second region, a replica, a standby or a cross-region copy is the owner's decision.** It can double the cost, and it moves data to another place, which a residency rule may forbid. Never choose the region. Set it only when the task asks for it or the repository already does it for similar data; otherwise propose it in the report.
- **Finish the change.** \`skip_final_snapshot = false\` needs a \`final_snapshot_identifier\`, a fixed name (never \`timestamp()\`). Point-in-time recovery needs backups to be on. An immutable or locked retention cannot be undone, so never add a lock.
- **Say what it costs and what it does not prove.** The PR body names each setting, the value, where the value came from, and that longer retention costs more storage. Write "this setting is now on", never "this is recoverable": only a restore test shows that.`;
