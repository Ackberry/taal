import { isSpotifyTrackId } from "./track.ts";

/** Longest pasted link Taal reads. Spotify share links with tracking parameters stay well below this. */
export const maxTrackLinkLength = 512;

export type SpotifyTrackLink =
  | { status: "track"; id: string }
  /** A `spotify.link` or `spotify.app.link` short link, which only resolves by following a redirect. */
  | { status: "short_link" }
  /** A Spotify album, playlist, artist, episode, show, or other page that is not a track. */
  | { status: "not_track" }
  | { status: "invalid" };

/** What to tell a guest when a pasted link cannot be used. */
export const trackLinkProblemMessages: Record<Exclude<SpotifyTrackLink["status"], "track">, string> = {
  short_link: "Short spotify.link links can’t be read here. Open the link, then copy the open.spotify.com track link.",
  not_track: "That Spotify link isn’t a song. Paste a link to a single track.",
  invalid: "Paste a Spotify track link, such as https://open.spotify.com/track/….",
};

const trackHost = "open.spotify.com";
const shortLinkHosts = new Set(["spotify.link", "spotify.app.link"]);
// Optional locale segment such as `/intl-de/` or `/intl-pt-br/`, an optional `/embed/`, then the type and ID.
const trackPathPattern = /^\/(?:intl-[a-z]{2,3}(?:-[a-z0-9]{2,4})?\/)?(?:embed\/)?([a-z]+)\/([^/]*)\/?$/i;
const trackUriPattern = /^spotify:([a-z]+):([^:]*)$/i;
// The host and path exactly as pasted, before URL normalization.
const rawAuthorityAndPath = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]*)([^?#]*)/i;
const linkStartPattern = /^(?:https?:\/\/|spotify:|(?:open\.)?spotify\.(?:com|link|app\.link)(?:[/:?#]|$))/i;

function readTypeAndId(type: string, id: string): SpotifyTrackLink {
  if (type.toLowerCase() !== "track") return { status: "not_track" };
  return isSpotifyTrackId(id) ? { status: "track", id } : { status: "invalid" };
}

/**
 * Returns whether pasted text should be read as a link rather than a song title or artist search.
 * It only routes input; `parseSpotifyTrackLink` decides whether the link is usable.
 */
export function looksLikeTrackLink(value: string): boolean {
  return linkStartPattern.test(value.trim());
}

/**
 * Reads a Spotify track ID from a pasted link without contacting the linked site. Accepts
 * `https://open.spotify.com/track/{id}` with an optional `intl-xx` locale or `embed` segment,
 * trailing slash, query, or fragment, the same link without a scheme or over `http`, and
 * `spotify:track:{id}` URIs. Anything else, including other hosts, ports, user info, short
 * links, and non-track pages, is refused.
 */
export function parseSpotifyTrackLink(value: unknown): SpotifyTrackLink {
  if (typeof value !== "string") return { status: "invalid" };
  const text = value.trim();
  if (!text || text.length > maxTrackLinkLength || /[\s\p{Cc}\p{Cf}]/u.test(text)) return { status: "invalid" };

  const uri = trackUriPattern.exec(text);
  if (uri) return readTypeAndId(uri[1], uri[2]);

  const link = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`;
  let url: URL;
  try {
    url = new URL(link);
  } catch {
    return { status: "invalid" };
  }
  // URL parsing normalizes default ports, empty user info, encoded or full-width dots, and `.`/`..`
  // segments. Require the pasted host and path to already be in that normal form.
  const raw = rawAuthorityAndPath.exec(link);
  if (!raw || raw[1].toLowerCase() !== url.hostname || (raw[2] || "/") !== url.pathname) {
    return { status: "invalid" };
  }
  if ((url.protocol !== "https:" && url.protocol !== "http:") || url.username || url.password || url.port) {
    return { status: "invalid" };
  }
  if (shortLinkHosts.has(url.hostname)) return { status: "short_link" };
  if (url.hostname !== trackHost) return { status: "invalid" };

  const path = trackPathPattern.exec(url.pathname);
  return path ? readTypeAndId(path[1], path[2]) : { status: "invalid" };
}
