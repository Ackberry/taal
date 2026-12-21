import assert from "node:assert/strict";
import test from "node:test";
import { isScreenedRequesterName, screenedTerms } from "../../src/lib/events/requester-name-screening.ts";
import { parseSongRequestInput } from "../../src/lib/events/song-request-input.ts";

// Inputs are built from the screening list so tests never spell the terms out.
const swap = (term, table) => Array.from(term, (char) => table[char] ?? char).join("");
const leet = { a: "4", e: "3", o: "0", i: "1", s: "$", t: "7" };
const lookalike = { a: "\u0430", e: "\u0435", o: "\u043e", c: "\u0441", p: "\u0440", i: "\u0456", k: "\u043a" };
const fullWidth = (term) => Array.from(term, (char) => String.fromCodePoint(char.codePointAt(0) + 0xfee0)).join("");
const smallCaps = Object.fromEntries(Array.from("abcdefghijklmnopqrstuvwyz", (char, index) => [
  char, Array.from("\u1d00\u0299\u1d04\u1d05\u1d07\ua730\u0262\u029c\u026a\u1d0a\u1d0b\u029f\u1d0d\u0274\u1d0f\u1d18\u01eb\u0280\ua731\u1d1b\u1d1c\u1d20\u1d21\u028f\u1d22")[index],
]));
const accented = (term) => Array.from(term, (char) => `${char}\u0301`).join("");

const disguises = {
  plain: (term) => term,
  "upper case": (term) => term.toUpperCase(),
  "title case in a longer name": (term) => `DJ ${term[0].toUpperCase()}${term.slice(1)}`,
  plural: (term) => `${term}s`,
  "spaced letters": (term) => Array.from(term).join(" "),
  "dotted letters": (term) => Array.from(term).join("."),
  "split with an emoji": (term) => `${term.slice(0, 2)}🎧${term.slice(2)}`,
  "stretched letters": (term) => Array.from(term, (char) => char.repeat(3)).join(""),
  "digits and symbols": (term) => swap(term, leet),
  "one for l": (term) => swap(term, { l: "1" }),
  "Cyrillic lookalikes": (term) => swap(term, lookalike),
  "full-width letters": fullWidth,
  "accented letters": accented,
  // Fancy-text generators and some keyboards offer these Latin lookalikes.
  "small capitals": (term) => Array.from(term, (char) => smallCaps[char] ?? char).join(""),
  "dotless i and Latin alpha": (term) => swap(term, { i: "\u0131", a: "\u0251" }),
  "joined with zero-width joiners": (term) => Array.from(term).join("\u200d"),
  "mathematical bold": (term) => Array.from(term, (char) => String.fromCodePoint(0x1d41a + char.charCodeAt(0) - 97)).join(""),
  "circled letters": (term) => Array.from(term, (char) => String.fromCodePoint(0x24d0 + char.charCodeAt(0) - 97)).join(""),
};

test("screened terms are caught through common disguises", () => {
  for (const { term } of screenedTerms) {
    for (const [label, disguise] of Object.entries(disguises)) {
      assert.equal(isScreenedRequesterName(disguise(term)), true, `${label} #${screenedTerms.findIndex((entry) => entry.term === term)}`);
    }
  }
});

test("terms marked as matching anywhere are caught inside longer words", () => {
  const anywhere = screenedTerms.filter((entry) => entry.anywhere);
  assert.ok(anywhere.length > 0);
  for (const { term } of anywhere) {
    assert.equal(isScreenedRequesterName(`xx${term}xx`), true);
    assert.equal(isScreenedRequesterName(`Big${swap(term, leet)}Fan`), true);
  }
});

test("whole-word terms leave longer ordinary words alone", () => {
  for (const { term } of screenedTerms.filter((entry) => !entry.anywhere)) {
    assert.equal(isScreenedRequesterName(`${term}ola`), false);
    assert.equal(isScreenedRequesterName(`ma${term}`), false);
  }
});

test("ordinary names, including ones that share letters with screened terms, pass", () => {
  for (const name of [
    "Sam", "Nigel", "Niger", "Spicer", "Spice Girl", "Fagan", "Faggiano", "Pakistan Paul", "Kiki", "Beane",
    "Chinkapin", "Gooch", "Retta", "Tran", "Wetherby", "Raghav", "Towel", "Scunthorpe", "Amélie", "José",
    "李小龙", "Иван", "Zoë", "DJ 🎧", "👩\u200d🎤", "Mary Jane", "O'Brien", "Anne-Marie", "J.J.", "R2D2",
  ]) {
    assert.equal(isScreenedRequesterName(name), false, name);
  }
});

test("a flagged name is reported on the name field, and a corrected name is accepted", () => {
  const trackId = "4uLU6hMCjMI75M1A2tKUQC";
  const [{ term }] = screenedTerms;
  assert.deepEqual(parseSongRequestInput({ trackId, name: `  ${swap(term, leet)} ` }), { fields: { name: "flagged" } });
  assert.deepEqual(parseSongRequestInput({ trackId: "short", name: term }), {
    fields: { trackId: "invalid", name: "flagged" },
  });
  assert.deepEqual(parseSongRequestInput({ trackId, name: "Sam" }), { trackId, name: "Sam" });
});
