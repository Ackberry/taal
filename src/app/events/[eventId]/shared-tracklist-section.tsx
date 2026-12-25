import { readSharedTracklist } from "@/lib/events/event-tracklist-sharing";

/** Shows the synced tracklist and playlist link to a confirmed guest it is shared with, and nothing otherwise. */
export default async function SharedTracklistSection({ eventId, uid }: { eventId: string; uid: string }) {
  let result;
  try {
    result = await readSharedTracklist(eventId, uid);
  } catch {
    console.error("Taal could not read a shared event tracklist for the event page.");
    return null;
  }
  if (result.status !== "shared") return null;

  const { playlist, tracklist } = result;
  return (
    <section className="shared-tracklist" aria-labelledby="event-tracklist">
      <h2 id="event-tracklist">Tracklist</h2>
      {playlist && (
        <p>
          <a href={playlist.url} target="_blank" rel="noopener noreferrer">Open {playlist.name} in Spotify (new tab)</a>
        </p>
      )}
      {playlist === null ? (
        <p>No playlist is linked yet.</p>
      ) : tracklist === null ? (
        <p>The tracklist hasn’t synced yet.</p>
      ) : tracklist.length === 0 ? (
        <p>No tracks yet.</p>
      ) : (
        <ol>
          {tracklist.map((track, index) => (
            <li key={`${track.id}-${index}`}>
              {track.name}{track.artists.length > 0 && ` · ${track.artists.join(", ")}`}
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}
