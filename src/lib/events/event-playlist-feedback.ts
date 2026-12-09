import type { SpotifyPlaylistError } from "../spotify/client";

export const spotifyPlaylistFailures = {
  spotify_reconnect_required: { status: 409, message: "Connect or reconnect Spotify to manage this playlist." },
  playlist_unavailable: { status: 409, message: "This playlist is unavailable. Choose another playlist you own." },
  spotify_unavailable: { status: 503, message: "Spotify playlists are temporarily unavailable. Try again." },
} satisfies Record<SpotifyPlaylistError["code"], { status: number; message: string }>;

export function spotifyPlaylistWarning(code: SpotifyPlaylistError["code"] | null) {
  return code ? { code, message: spotifyPlaylistFailures[code].message } : null;
}
