import assert from "node:assert/strict";
import process from "node:process";
import test from "node:test";
import { URL } from "node:url";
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
  "stretched vowels": (term) => Array.from(term, (char) => "aeiou".includes(char) ? char.repeat(3) : char).join(""),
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

test("terms marked as matching anywhere are caught with every letter stretched", () => {
  for (const { term } of screenedTerms.filter((entry) => entry.anywhere)) {
    assert.equal(isScreenedRequesterName(Array.from(term, (char) => char.repeat(3)).join("")), true);
  }
});

test("whole-word terms do not match when a consonant is doubled", () => {
  for (const { term } of screenedTerms.filter((entry) => !entry.anywhere)) {
    const doubled = term.replace(/[^aeiou](?=[^aeiou]*$)/, (char) => char.repeat(2));
    assert.equal(isScreenedRequesterName(doubled), false, `#${screenedTerms.findIndex((entry) => entry.term === term)}`);
  }
});

const halves = (term, separator) => {
  const middle = Math.floor(term.length / 2);
  return `${term.slice(0, middle)}${separator}${term.slice(middle)}`;
};

test("terms split in two by a space or punctuation are caught", () => {
  for (const { term } of screenedTerms.filter((entry) => entry.anywhere)) {
    for (const separator of [" ", ".", " . ", "-", "_", "*", "'"]) {
      assert.equal(isScreenedRequesterName(halves(term, separator)), true, JSON.stringify(separator));
    }
  }
  for (const { term } of screenedTerms) {
    for (const separator of [".", "-", "_", "*", "'"]) {
      assert.equal(isScreenedRequesterName(`DJ ${halves(term, separator)}`), true, JSON.stringify(separator));
    }
  }
});

test("letters with a stroke or slash are folded", () => {
  const stroke = { o: "\u00f8", l: "\u0142", d: "\u0111", h: "\u0127" };
  for (const { term } of screenedTerms.filter((entry) => /[oldh]/.test(entry.term))) {
    assert.equal(isScreenedRequesterName(swap(term, stroke)), true);
  }
});

test("terms with extra endings are caught with those endings", () => {
  const withEndings = screenedTerms.filter((entry) => entry.endings?.length);
  assert.ok(withEndings.length > 0);
  for (const { term, endings } of withEndings) {
    for (const ending of endings) assert.equal(isScreenedRequesterName(`${term}${ending}`), true);
  }
});

test("a name followed by an initial passes", () => {
  const title = (word) => `${word[0].toUpperCase()}${word.slice(1)}`;
  for (const { term } of screenedTerms.filter((entry) => !entry.anywhere)) {
    for (const cut of [1, 2]) {
      const given = term.slice(0, -cut);
      if (given.length <= 2) continue;
      const name = `${title(given)} ${term.slice(-cut).toUpperCase()}`;
      assert.equal(isScreenedRequesterName(name), false, `#${screenedTerms.findIndex((entry) => entry.term === term)} ${cut}`);
    }
  }
});

test("two ordinary words that spell a whole-word term only when joined pass", () => {
  for (const { term } of screenedTerms.filter((entry) => !entry.anywhere && entry.term.length >= 6)) {
    const middle = Math.floor(term.length / 2);
    const name = `${term[0].toUpperCase()}${term.slice(1, middle)} ${term[middle].toUpperCase()}${term.slice(middle + 1)}`;
    // Skip splits where one half is itself a screened term.
    if (name.split(" ").some((half) => isScreenedRequesterName(half))) continue;
    assert.equal(isScreenedRequesterName(name), false, `#${screenedTerms.findIndex((entry) => entry.term === term)}`);
  }
});

// Real names that earlier versions of the list flagged. They are stored as code points so this file does
// not spell out the terms they resemble.
const fromCodePoints = (...points) => String.fromCodePoint(...points);
test("reported names that resemble screened terms pass", () => {
  for (const [label, name] of [
    ["a common Spanish nickname for Enrique", fromCodePoints(0x4b, 0x69, 0x6b, 0x65)],
    ["a Maori given name", fromCodePoints(0x50, 0x61, 0x6b, 0x69)],
    ["an English surname", fromCodePoints(0x46, 0x61, 0x67, 0x67)],
    ["the surname with a given name", `Arthur ${fromCodePoints(0x46, 0x61, 0x67, 0x67)}`],
  ]) {
    assert.equal(isScreenedRequesterName(name), false, label);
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

test("common names across languages and name shapes pass", () => {
  for (const name of [
    // Multi-word names, apostrophes, hyphens, and initials.
    "Mary Ann", "Jean-Luc", "D'Arcy", "O'Neil", "María José", "Ana Paula", "Seo-yeon", "Nguyen Van A",
    "Muhammad Ali", "J. R.", "Mo", "Ted", "Gus", "Spike", "Chuck", "Nigel Gerald", "Fagin", "Spicy",
    // Names from other languages, including ones with letters the screen folds.
    "Nguyễn", "Trần", "Đặng", "Ngô", "Ólafur", "Søren", "Siobhán", "Björk", "Gökhan", "Işık", "Aydın",
    "Yıldız", "Sıla", "Nkechi", "Chiamaka", "Oluwaseun", "Kofi", "Ibrahim", "Fatma", "Aarav", "Priya",
    "Ananya", "Snigdha", "Kikuchi", "Kikue", "Hiroshi", "Zhang Wei", "Ingrid", "Ignazio", "Niggli",
    "Никита", "Іван", "Ελένη", "Νίκος", "Γιώργος", "Дмитрий", "Ольга", "Ангелина",
    // Nicknames with digits and symbols.
    "DJ K1ki", "Big Al", "M@x", "$am", "B0b", "Ed 3000", "★ Sara ★",
  ]) {
    assert.equal(isScreenedRequesterName(name), false, name);
  }
});

test("the screening list stays on the server", async () => {
  const { spawnSync } = await import("node:child_process");
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  // Without the react-server condition, `server-only` throws, as it would in a client bundle.
  for (const file of ["requester-name-screening.ts", "song-request-input.ts"]) {
    const url = new URL(`../../src/lib/events/${file}`, import.meta.url).href;
    const { status, stderr } = spawnSync(process.execPath, ["--input-type=module", "-e", `await import(${JSON.stringify(url)})`]);
    assert.notEqual(status, 0, file);
    assert.match(String(stderr), /server-only|Server Component/, file);
  }
  const root = new URL("../../src", import.meta.url).pathname;
  const clientFiles = readdirSync(root, { recursive: true }).filter((path) => /\.tsx?$/.test(path))
    .map((path) => join(root, path)).filter((path) => /^\s*["']use client["']/.test(readFileSync(path, "utf8")));
  assert.ok(clientFiles.length > 0);
  for (const path of clientFiles) {
    assert.doesNotMatch(readFileSync(path, "utf8"), /requester-name-screening|song-request-input/, path);
  }
});
