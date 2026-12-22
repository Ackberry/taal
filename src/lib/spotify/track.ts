/**
 * The catalog track Taal shows to guests. Search, pasted track links, and song requests share this shape,
 * so it carries only display fields and the Spotify identity needed to add the track to a playlist later.
 */
export type SpotifyTrack = {
  /** Spotify catalog track ID (22 base62 characters). */
  id: string;
  name: string;
  /** Artist names in Spotify's credit order. */
  artists: string[];
  /** Album name, or `null` when Spotify omits it. */
  album: string | null;
  /** A small album cover on Spotify's image CDN, or `null`. */
  imageUrl: string | null;
  durationMs: number | null;
  /** Canonical `https://open.spotify.com/track/{id}` link built from the ID. */
  url: string;
};

const trackIdPattern = /^[A-Za-z0-9]{22}$/;
const preferredImageWidth = 64;

export function isSpotifyTrackId(value: unknown): value is string {
  return typeof value === "string" && trackIdPattern.test(value);
}

export function spotifyTrackUrl(id: string): string {
  return `https://open.spotify.com/track/${id}`;
}

function isSpotifyImageUrl(value: unknown): value is string {
  const url = typeof value === "string" ? URL.parse(value) : null;
  return url?.protocol === "https:" &&
    (url.hostname.endsWith(".scdn.co") || url.hostname.endsWith(".spotifycdn.com"));
}

type SpotifyImage = { url?: unknown; width?: unknown };

function selectImageUrl(images: unknown): string | null {
  if (!Array.isArray(images)) return null;
  const usable = images.filter((image: SpotifyImage | null) => isSpotifyImageUrl(image?.url)) as
    { url: string; width?: unknown }[];
  const width = (image: { width?: unknown }) =>
    typeof image.width === "number" && Number.isFinite(image.width) ? image.width : null;
  // Prefer the smallest cover that still fills a list thumbnail, then the largest smaller one.
  const large = usable.filter((image) => (width(image) ?? 0) >= preferredImageWidth)
    .sort((first, second) => (width(first) ?? 0) - (width(second) ?? 0));
  const small = usable.filter((image) => (width(image) ?? 0) < preferredImageWidth)
    .sort((first, second) => (width(second) ?? 0) - (width(first) ?? 0));
  return (large[0] ?? small[0])?.url ?? null;
}

/**
 * Maps a Spotify track object to a `SpotifyTrack`. Returns `null` for local files, episodes,
 * and objects without a catalog ID, a name, or a valid artist list.
 */
export function readSpotifyTrack(value: unknown): SpotifyTrack | null {
  if (!value || typeof value !== "object") return null;
  const track = value as {
    type?: unknown; id?: unknown; name?: unknown; is_local?: unknown;
    artists?: unknown; album?: { name?: unknown; images?: unknown } | null; duration_ms?: unknown;
  };
  if (track.type !== "track" || track.is_local === true || !isSpotifyTrackId(track.id) ||
      typeof track.name !== "string" || !track.name.trim() || !Array.isArray(track.artists)) {
    return null;
  }

  const artists: string[] = [];
  for (const artist of track.artists as unknown[]) {
    const name = artist && typeof artist === "object" && "name" in artist ? artist.name : undefined;
    if (typeof name !== "string") return null;
    if (name.trim()) artists.push(name);
  }

  const album = track.album && typeof track.album === "object" ? track.album : null;
  const durationMs = track.duration_ms;
  return {
    id: track.id,
    name: track.name,
    artists,
    album: typeof album?.name === "string" && album.name.trim() ? album.name : null,
    imageUrl: selectImageUrl(album?.images),
    durationMs: typeof durationMs === "number" && Number.isSafeInteger(durationMs) && durationMs >= 0
      ? durationMs
      : null,
    url: spotifyTrackUrl(track.id),
  };
}
