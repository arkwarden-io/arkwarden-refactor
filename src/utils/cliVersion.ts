import { actionEnv } from "#app/utils/processEnv";

/** the package version, put in by the build (esbuild `define`); absent when the source runs unbuilt */
declare const __CLI_VERSION__: string | undefined;

/**
 * The version this CLI reports. The published bundle carries its own version from the build, so
 * `--version` is right for a user who set nothing; an unbuilt run (tests, `tsx`) falls back to the
 * `CLI_VERSION` environment variable, then to `0.0.0`.
 */
export function cliVersion(): string {
  const built = typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : undefined;
  return built || actionEnv.CLI_VERSION || "0.0.0";
}
