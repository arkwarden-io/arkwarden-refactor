import { runnerEnv } from "#app/utils/processEnv";

/**
 * The web base git talks to: `GITHUB_SERVER_URL` (a GitHub Enterprise Server run), else
 * `https://github.com`. No trailing slash. An unparseable or non-http(s) value falls back to
 * public GitHub, as the askpass helper's allowed host does, rather than to "any host".
 */
export function gitServerUrl(): string {
  const raw = runnerEnv.GITHUB_SERVER_URL;
  if (raw) {
    try {
      const url = new URL(raw);
      if (url.protocol === "https:" || url.protocol === "http:") {
        return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
      }
    } catch {
      /* malformed GITHUB_SERVER_URL: public GitHub */
    }
  }
  return "https://github.com";
}
