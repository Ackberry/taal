import assert from "node:assert/strict";
import test from "node:test";
import { looksLikeTrackLink, maxTrackLinkLength, parseSpotifyTrackLink } from "../../src/lib/spotify/track-link.ts";

const id = "4uLU6hMCjMI75M1A2tKUQC";

test("track links with sharing parameters, locales, and URIs resolve to the track ID", () => {
  for (const link of [
    `https://open.spotify.com/track/${id}`,
    `https://open.spotify.com/track/${id}?si=1a2b3c4d5e6f7a8b`,
    `https://open.spotify.com/track/${id}?si=abc&context=spotify%3Aplaylist%3A37i9dQZF1DXcBWIGoYBM5M`,
    `https://open.spotify.com/track/${id}/`,
    `https://open.spotify.com/track/${id}#section`,
    `https://open.spotify.com/intl-de/track/${id}?si=abc`,
    `https://open.spotify.com/intl-pt-br/track/${id}`,
    `https://open.spotify.com/embed/track/${id}`,
    `HTTPS://OPEN.SPOTIFY.COM/track/${id}`,
    `http://open.spotify.com/track/${id}`,
    `open.spotify.com/track/${id}?si=abc`,
    `  https://open.spotify.com/track/${id}  `,
    `spotify:track:${id}`,
  ]) {
    assert.deepEqual(parseSpotifyTrackLink(link), { status: "track", id }, link);
  }
});

test("short links and non-track pages are refused with a reason", () => {
  assert.deepEqual(parseSpotifyTrackLink("https://spotify.link/AbCdEf123"), { status: "short_link" });
  assert.deepEqual(parseSpotifyTrackLink("https://spotify.app.link/AbCdEf123"), { status: "short_link" });
  for (const type of ["album", "playlist", "artist", "episode", "show"]) {
    assert.deepEqual(parseSpotifyTrackLink(`https://open.spotify.com/${type}/${id}`), { status: "not_track" }, type);
    assert.deepEqual(parseSpotifyTrackLink(`spotify:${type}:${id}`), { status: "not_track" }, type);
  }
});

test("other hosts, lookalikes, user info, ports, and malformed IDs are invalid", () => {
  for (const link of [
    `https://open.spotify.com.evil.test/track/${id}`,
    `https://evil.test/track/${id}`,
    `https://spotify.com/track/${id}`,
    `https://open.spotify.com@evil.test/track/${id}`,
    `https://user:pass@open.spotify.com/track/${id}`,
    `https://open.spotify.com:8443/track/${id}`,
    `https://open.spotify.com./track/${id}`,
    `ftp://open.spotify.com/track/${id}`,
    `javascript:alert(1)`,
    `https://open.spotify.com/track/${id.slice(1)}`,
    `https://open.spotify.com/track/${id}x`,
    `https://open.spotify.com/track/`,
    `https://open.spotify.com/track/${id}/extra`,
    `https://open.spotify.com/track/%34uLU6hMCjMI75M1A2tKUQC`,
    `https://open.spotify.com/xx/track/${id}`,
    `spotify:track:${id}:extra`,
    `https://open.spotify.com/track/${id}?si=a b`,
    "",
    "   ",
    `https://open.spotify.com/track/${id}?si=${"a".repeat(maxTrackLinkLength)}`,
    null,
    42,
  ]) {
    assert.deepEqual(parseSpotifyTrackLink(link), { status: "invalid" }, String(link));
  }
});

test("pasted text is routed to link lookup only when it starts like a link", () => {
  for (const text of [`https://open.spotify.com/track/${id}`, `open.spotify.com/track/${id}`, "spotify:track:x",
    "spotify.link/abc", "http://example.test"]) {
    assert.equal(looksLikeTrackLink(text), true, text);
  }
  for (const text of ["Spotify", "spotify singles", "Dancing Queen", "spotify.comedy"]) {
    assert.equal(looksLikeTrackLink(text), false, text);
  }
});
