const fallbackOrigin = "http://localhost";

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Accepts only a same-origin Taal path (relative path starting with a single `/`, without backslashes or
 * control characters). Falls back to `"/"` for anything else so sign-in cannot redirect to another site.
 */
export function parseReturnPath(value: unknown): string {
  if (typeof value !== "string" || !value.startsWith("/") || value.startsWith("//") ||
      value.includes("\\") || hasControlChar(value)) {
    return "/";
  }
  try {
    const url = new URL(value, fallbackOrigin);
    if (url.origin !== fallbackOrigin || url.pathname.startsWith("//")) return "/";
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return "/";
  }
}

/** Builds the sign-in homepage URL that returns the user to `returnPath` after signing in. */
export function signInHref(returnPath: string): string {
  const safe = parseReturnPath(returnPath);
  return safe === "/" ? "/" : `/?returnTo=${encodeURIComponent(safe)}`;
}
