export const featuredArtistLimit = 3;
export const featuredArtistNameLimit = 100;

const disallowedArtistNameCharacters = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export type EventListingUpdate = { listed: boolean } | { featuredArtists: string[] };

export function parseEventListingUpdate(value: unknown): EventListingUpdate | null {
  if (!value || typeof value !== "object" || Object.keys(value).length !== 1) return null;

  if ("listed" in value && typeof value.listed === "boolean") return { listed: value.listed };
  if (!("featuredArtists" in value) || !Array.isArray(value.featuredArtists)) return null;

  const names: unknown[] = value.featuredArtists;
  if (names.length > featuredArtistLimit) return null;

  const featuredArtists: string[] = [];
  for (const name of names) {
    if (typeof name !== "string" || disallowedArtistNameCharacters.test(name)) return null;
    const trimmed = name.trim();
    if (trimmed.length > featuredArtistNameLimit) return null;
    if (trimmed) featuredArtists.push(trimmed);
  }
  return { featuredArtists };
}
