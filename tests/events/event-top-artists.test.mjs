import assert from "node:assert/strict";
import test from "node:test";
import { rankEventTopArtists } from "../../src/lib/events/event-top-artists.ts";

test("ranks artists by their track counts, including collaborators", () => {
  const tracks = [
    { artists: ["Zephyr", "Indigo"] },
    { artists: ["Zephyr"] },
    { artists: ["Zephyr", "Indigo"] },
    { artists: ["Amber"] },
  ];

  assert.deepEqual(rankEventTopArtists(tracks), ["Zephyr", "Indigo", "Amber"]);
});

test("breaks ties alphabetically and returns at most three artists", () => {
  const tracks = [
    { artists: ["Zephyr", "Indigo"] },
    { artists: ["Cedar", "Amber"] },
  ];

  assert.deepEqual(rankEventTopArtists(tracks), ["Amber", "Cedar", "Indigo"]);
  assert.deepEqual(rankEventTopArtists([...tracks].reverse()), ["Amber", "Cedar", "Indigo"]);
});

test("counts each artist once per track and ignores blank names", () => {
  const tracks = [{ artists: ["Zephyr", " Zephyr ", "", "  ", "Amber"] }];

  assert.deepEqual(rankEventTopArtists(tracks), ["Amber", "Zephyr"]);
});

test("returns an empty ranking when track data or artist credits are missing", () => {
  assert.deepEqual(rankEventTopArtists(), []);
  assert.deepEqual(rankEventTopArtists(null), []);
  assert.deepEqual(rankEventTopArtists([]), []);
  assert.deepEqual(rankEventTopArtists([{ artists: [] }]), []);
});
