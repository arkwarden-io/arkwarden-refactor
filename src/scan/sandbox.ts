// SPDX-License-Identifier: AGPL-3.0-or-later
/**
 * Binds the sandbox host before the first scan. The host is one object for the whole process,
 * built in `src/mcp/sandboxHost.ts` from the scanner's base plus what the agent's shell
 * needs, so the scanners and the shell start their commands under the same lists. Importing
 * this file, as `src/scan/index.ts` does, is importing that module.
 */
import "#app/mcp/sandboxHost";
