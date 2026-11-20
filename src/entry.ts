#!/usr/bin/env node

import { runInfraweaverCli } from "#app/runCli";

await runInfraweaverCli({
  cliArgs: ["gha"],
});
