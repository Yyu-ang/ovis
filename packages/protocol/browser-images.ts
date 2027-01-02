/**
 * Image URLs in a co-browsed tab's rrweb recording (issue #148). The replay runs on the
 * Ovis origin, so a relative URL resolves against the wrong host, a `blob:` URL names an
 * object in the original tab only, and a session-bound URL loads without the tab's
 * sign-in. The extension therefore captures image pixels in the tab as capped data URLs;
 * these helpers are the pure URL/CSS rewriting both sides agree on, kept here so they are
 * unit-testable without a browser.
 */

/** rrweb custom-event tag carrying a captured image for one mirrored node. */
export const IMAGE_TAG = "ovis-image";

/** Longest data URL one captured image may occupy in the stream (~512 KiB of image). */
export const MAX_IMAGE_DATA_URL = 700_000;

/** A URL the replay can load as-is: already inline, or absolute http(s). */
export function isReplayableUrl(url: string): boolean {
  return url.startsWith("data:image/") || url.startsWith("https://") || url.startsWith("http://");
}

/**
 * Resolve `url` against the recorded page. Inline and non-network URLs pass through
 * unchanged (`blob:` stays: only capture in the tab can fix it, and absolutizing it
 * would invent a different address).
 */
export function absolutizeUrl(url: string, base: string): string {
  const trimmed = url.trim();
  if (!trimmed || trimmed.startsWith("#") || /^(?:data|blob|about|javascript):/i.test(trimmed)) return url;
  try {
    return new URL(trimmed, base).href;
  } catch {
    return url;
  }
}

/** Every `url(...)` in a CSS value or stylesheet, in order, unquoted. */
export function cssUrls(css: string): string[] {
  const found: string[] = [];
  for (const match of css.matchAll(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*?))\s*\)/gi)) {
    const url = (match[1] ?? match[2] ?? match[3] ?? "").trim();
    if (url) found.push(url);
  }
  return found;
}

/**
 * Rewrite every `url(...)` in CSS through `map` (capture or absolutize). Data URLs are
 * left byte-for-byte: they can contain parentheses a rewrite would corrupt.
 */
export function rewriteCssUrls(css: string, map: (url: string) => string): string {
  return css.replace(/url\(\s*(?:"([^"]*)"|'([^']*)'|([^)'"]*?))\s*\)/gi, (whole, double, single, bare) => {
    const url = (double ?? single ?? bare ?? "").trim();
    if (!url || url.startsWith("data:")) return whole;
    const mapped = map(url);
    return mapped === url ? whole : `url("${mapped.replaceAll('"', "%22")}")`;
  });
}

/**
 * Rewrite a `srcset` candidate list through `map`. A data-URL candidate contains commas
 * the candidate grammar would split on, so a srcset carrying one is returned unchanged
 * (the caller drops such a srcset when it inlines the image itself).
 */
export function rewriteSrcset(srcset: string, map: (url: string) => string): string {
  if (/(?:^|,)\s*data:/i.test(srcset)) return srcset;
  return srcset.split(",").map(candidate => {
    const parts = candidate.trim().split(/\s+/);
    if (!parts[0]) return candidate;
    parts[0] = map(parts[0]);
    return parts.join(" ");
  }).join(", ");
}
