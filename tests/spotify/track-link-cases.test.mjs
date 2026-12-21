import assert from "node:assert/strict";
import test from "node:test";
import { looksLikeTrackLink, maxTrackLinkLength, parseSpotifyTrackLink } from "../../src/lib/spotify/track-link.ts";

const id = "4uLU6hMCjMI75M1A2tKUQC";
const track = { status: "track", id };

test("real share links and mixed-case forms keep the exact track ID", () => {
  for (const link of [
    `https://open.spotify.com/track/${id}?si=Zx9_yW-8vU7t&context=spotify%3Aalbum%3A1a2b&nd=1&dlsi=abc`,
    `https://open.spotify.com/track/${id}/?si=abc#t=0:30`,
    `https://open.spotify.com/intl-pt-BR/track/${id}?si=abc`,
    `https://open.spotify.com/intl-ja/track/${id}`,
    `https://open.spotify.com/intl-de/embed/track/${id}`,
    `https://Open.Spotify.Com/track/${id}`,
    `OPEN.SPOTIFY.COM/track/${id}`,
    `http://open.spotify.com/intl-fr/track/${id}?si=abc`,
    `SPOTIFY:TRACK:${id}`,
    `\n${`https://open.spotify.com/track/${id}`}\n`,
  ]) {
    assert.deepEqual(parseSpotifyTrackLink(link), track, JSON.stringify(link));
  }
  // The ID is case-sensitive, so it must never be lowercased with the host.
  const mixed = "AbCdEfGhIjKlMnOpQrStUv";
  assert.deepEqual(parseSpotifyTrackLink(`HTTPS://OPEN.SPOTIFY.COM/TRACK/${mixed}`), { status: "track", id: mixed });
});

test("lookalike, foreign, and IP hosts are invalid", () => {
  for (const link of [
    `https://evilspotify.com/track/${id}`,
    `https://open-spotify.com/track/${id}`,
    `https://open.spotify.co/track/${id}`,
    `https://www.open.spotify.com/track/${id}`,
    `https://play.spotify.com/track/${id}`,
    `spotify.com/track/${id}`,
    `https://open.spotify.com.evil.test/track/${id}`,
    `open.spotify.com.evil.test/track/${id}`,
    `https://evil.test/open.spotify.com/track/${id}`,
    `https://evil.test/?u=https://open.spotify.com/track/${id}`,
    `https://evil.test#https://open.spotify.com/track/${id}`,
    `https://evil.test\\@open.spotify.com/track/${id}`,
    `https://open.spotify.com\\@evil.test/track/${id}`,
    `https://open.spotify.com:@evil.test/track/${id}`,
    `https://user@open.spotify.com/track/${id}`,
    `https://open.spotify.com:80/track/${id}`,
    `https://open.spotify.com:8080/track/${id}`,
    `http://open.spotify.com:443/track/${id}`,
    `https://127.0.0.1/track/${id}`,
    `https://[::1]/track/${id}`,
    `https://169.254.169.254/track/${id}`,
    `https://xn--pen-spotify-dkb.com/track/${id}`,
    `https://оpen.spotify.com/track/${id}`,
  ]) {
    assert.deepEqual(parseSpotifyTrackLink(link), { status: "invalid" }, link);
  }
});

test("non-web schemes are invalid", () => {
  for (const link of [
    `javascript:alert(1)//open.spotify.com/track/${id}`,
    `data:text/html,open.spotify.com/track/${id}`,
    `ftp://open.spotify.com/track/${id}`,
    `file:///open.spotify.com/track/${id}`,
    `ws://open.spotify.com/track/${id}`,
    `blob:https://open.spotify.com/track/${id}`,
    `view-source:https://open.spotify.com/track/${id}`,
    `https:open.spotify.com/track/${id}`,
    `spotify://track/${id}`,
  ]) {
    assert.deepEqual(parseSpotifyTrackLink(link), { status: "invalid" }, link);
  }
});

test("non-track pages and short links are refused before any ID check", () => {
  for (const type of ["album", "playlist", "artist", "episode", "show", "user", "audiobook", "chapter"]) {
    assert.deepEqual(parseSpotifyTrackLink(`https://open.spotify.com/${type}/${id}?si=abc`), { status: "not_track" }, type);
    assert.deepEqual(parseSpotifyTrackLink(`https://open.spotify.com/intl-de/${type}/${id}`), { status: "not_track" }, type);
  }
  for (const link of ["spotify.link/AbCdEf123", "http://spotify.link/x", "https://SPOTIFY.LINK/x", "https://spotify.app.link/x?_p=1"]) {
    assert.deepEqual(parseSpotifyTrackLink(link), { status: "short_link" }, link);
  }
  // Only the exact short-link hosts count.
  assert.deepEqual(parseSpotifyTrackLink("https://spotify.link.evil.test/x"), { status: "invalid" });
  assert.deepEqual(parseSpotifyTrackLink("https://user@spotify.link/x"), { status: "invalid" });
});

test("extra segments and malformed or encoded IDs are invalid", () => {
  for (const link of [
    `https://open.spotify.com//track/${id}`,
    `https://open.spotify.com/track//${id}`,
    `https://open.spotify.com/track/${id}//`,
    `https://open.spotify.com/track/${id}/${id}`,
    `https://open.spotify.com/embed/embed/track/${id}`,
    `https://open.spotify.com/intl-de/intl-fr/track/${id}`,
    `https://open.spotify.com/intl-/track/${id}`,
    `https://open.spotify.com/track/../track/${id}x`,
    `https://open.spotify.com/track/${id.slice(0, 21)}-`,
    `https://open.spotify.com/track/${id.slice(0, 21)}_`,
    `https://open.spotify.com/track/${id.slice(0, 21)}é`,
    `https://open.spotify.com/track/${id}%2F`,
    `https://open.spotify.com/track%2F${id}`,
    `https://open.spotify.com/track/%20${id}`,
    `https://open.spotify.com/track;${id}`,
    `spotify:track:`,
    `spotify:track:${id.slice(1)}`,
    `spotify:track:${id}?si=abc`,
    `spotify:track::${id}`,
  ]) {
    assert.deepEqual(parseSpotifyTrackLink(link), { status: "invalid" }, link);
  }
});

test("inner whitespace, control, and format characters are invalid", () => {
  const link = `https://open.spotify.com/track/${id}`;
  for (const character of [" ", "\t", "\n", "\r", "\0", "\u0007", "\u007f", "\u200b", "\u200e", "\u2028", "\ufeff"]) {
    assert.deepEqual(parseSpotifyTrackLink(`https://open.spotify.com/track/${character}${id}`), { status: "invalid" },
      JSON.stringify(character));
    assert.deepEqual(parseSpotifyTrackLink(`https://open.spot${character}ify.com/track/${id}`), { status: "invalid" },
      JSON.stringify(character));
    assert.deepEqual(parseSpotifyTrackLink(`${link}?si=a${character}b`), { status: "invalid" }, JSON.stringify(character));
  }
});

test("links are read up to the length limit and refused past it", () => {
  const base = `https://open.spotify.com/track/${id}?si=`;
  assert.deepEqual(parseSpotifyTrackLink(base + "a".repeat(maxTrackLinkLength - base.length)), track);
  assert.deepEqual(parseSpotifyTrackLink(base + "a".repeat(maxTrackLinkLength - base.length + 1)), { status: "invalid" });
  // Surrounding whitespace is trimmed before the limit applies.
  assert.deepEqual(parseSpotifyTrackLink(`  ${base}${"a".repeat(maxTrackLinkLength - base.length)}  `), track);
  for (const value of [undefined, {}, [`https://open.spotify.com/track/${id}`], new String(`spotify:track:${id}`)]) {
    assert.deepEqual(parseSpotifyTrackLink(value), { status: "invalid" }, String(value));
  }
});

test("only text that starts like a link skips search", () => {
  for (const text of ["  https://open.spotify.com/track/x", "HTTP://anything", "Open.Spotify.Com/album/x", "spotify.com",
    "spotify.com/track/x", "spotify.app.link/x", "spotify:album:x"]) {
    assert.equal(looksLikeTrackLink(text), true, text);
  }
  for (const text of ["Spotify", "spotify singles", "spotify.", "spotifycom", "spotify.community", "The Spotify Sessions",
    "song https://open.spotify.com/track/x", "open spotify", "http", "", "   "]) {
    assert.equal(looksLikeTrackLink(text), false, text);
  }
});

test("links that only become a track link after URL normalization are refused", () => {
  for (const link of [
    `https://open.spotify.com:443/track/${id}`,
    `http://open.spotify.com:80/track/${id}`,
    `https://@open.spotify.com/track/${id}`,
    `https:////open.spotify.com/track/${id}`,
    `https://open%2Espotify.com/track/${id}`,
    `https://open\u3002spotify.com/track/${id}`,
    `https://open.spotify.com/x/../track/${id}`,
    `https://open.spotify.com/./track/${id}`,
    `https://spotify.link:443/abc`,
  ]) {
    assert.deepEqual(parseSpotifyTrackLink(link), { status: "invalid" }, JSON.stringify(link));
  }
});
