type TrackArtistCredits = { artists: readonly string[] };

const maxPreviewArtists = 3;

export function rankEventTopArtists(tracks?: readonly TrackArtistCredits[] | null): string[] {
  const trackCounts = new Map<string, number>();

  for (const track of tracks ?? []) {
    const artists = new Set(track.artists.map((artist) => artist.trim()));
    artists.delete("");

    for (const artist of artists) {
      trackCounts.set(artist, (trackCounts.get(artist) ?? 0) + 1);
    }
  }

  return [...trackCounts]
    .sort(([leftArtist, leftCount], [rightArtist, rightCount]) =>
      rightCount - leftCount || leftArtist.localeCompare(rightArtist, "en"),
    )
    .slice(0, maxPreviewArtists)
    .map(([artist]) => artist);
}
