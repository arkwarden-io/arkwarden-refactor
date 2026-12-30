/**
 * A posted image is fetched when the text is viewed, path and query included, outside the web
 * fetch and shell allow-lists. So text the model wrote keeps images from GitHub and ArkWarden
 * only; any other one is posted as text that loads nothing.
 */

const IMAGE_HOSTS = [
  "github.com",
  "github.githubassets.com",
  "githubusercontent.com",
  "arkwarden.io",
];

function isAllowedImageUrl(url: string): boolean {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    return false;
  }
  // the text must name the host as the parser reads it: no userinfo, backslash or entity tricks
  if (!url.startsWith(`https://${host}/`) || /[&\\]#/.test(url)) return false;
  return IMAGE_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}

/** an inline image simple enough to be read one way only; anything else is escaped */
const PLAIN_INLINE_IMAGE =
  /^!\[[^[\]\\`<>]*\]\((https:\/\/[^\s()<>\\"'`]+)(?:[ \t]+"[^"\\<>\n]*")?\)/;

/** the tags that load a URL when rendered */
const MEDIA_TAG = /<(?=(?:img|source|video|audio|image)(?![\w-]))/gi;
const PLAIN_TAG = /^<[a-z]+(?:\s+[a-z-]+(?:="[^"<>]*")?)*\s*\/?>/i;
const ATTRIBUTE = /\s+([a-z-]+)(?:="([^"<>]*)")?/gi;

function isAllowedMediaTag(tag: string): boolean {
  for (const [, name = "", value = ""] of tag.matchAll(ATTRIBUTE)) {
    const attribute = name.toLowerCase();
    if (attribute === "src" || attribute === "poster") {
      if (!isAllowedImageUrl(value)) return false;
    } else if (attribute === "srcset") {
      const urls = value.split(",").map((part) => part.trim().split(/\s+/)[0] ?? "");
      if (!urls.every(isAllowedImageUrl)) return false;
    }
  }
  return true;
}

/** Idempotent: text that has been through it once is left as it is. */
export function defangRemoteImages(text: string): string {
  return text
    .replace(/(\\*)!(?=\[)/g, (match: string, slashes: string, offset: number) => {
      // an odd number of backslashes already makes the "!" plain text
      if (slashes.length % 2 === 1) return match;
      const image = PLAIN_INLINE_IMAGE.exec(text.slice(offset + slashes.length));
      return image?.[1] && isAllowedImageUrl(image[1]) ? match : `${slashes}\\!`;
    })
    .replace(MEDIA_TAG, (match: string, offset: number, whole: string) => {
      const tag = PLAIN_TAG.exec(whole.slice(offset));
      return tag && isAllowedMediaTag(tag[0]) ? match : "&lt;";
    });
}
