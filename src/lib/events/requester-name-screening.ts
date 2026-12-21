import "server-only";

/**
 * A term screened out of requester names. `anywhere` terms also match inside longer words; use it only
 * for long terms that are not part of ordinary names. Other terms match whole words only.
 */
export type ScreenedTerm = { term: string; anywhere?: boolean };

// CONTENT WARNING: intentionally offensive data. These are slurs used only to refuse song request names.
// Keep the list on the server, never show it to users or write it to logs, and spell entries in lowercase
// ASCII letters. Add a term here to screen it; folding and the matching rules below apply automatically.
export const screenedTerms: readonly ScreenedTerm[] = [
  { term: "nigger", anywhere: true },
  { term: "nigga", anywhere: true },
  { term: "faggot", anywhere: true },
  { term: "fag" },
  { term: "chink" },
  { term: "spic" },
  { term: "kike" },
  { term: "gook" },
  { term: "paki" },
  { term: "beaner" },
  { term: "tranny" },
  { term: "retard" },
  { term: "wetback", anywhere: true },
  { term: "towelhead", anywhere: true },
  { term: "raghead", anywhere: true },
];

// Digits, symbols, and Cyrillic or Greek letters that are commonly swapped in for Latin letters.
// `1`, `!`, and `|` read as either `i` or `l`, so names are folded once for each reading.
const lookalikes: Record<string, string> = {
  "0": "o", "3": "e", "4": "a", "5": "s", "7": "t", "8": "b", "9": "g", "@": "a", "$": "s", "+": "t",
  "а": "a", "в": "b", "е": "e", "ё": "e", "з": "e", "і": "i", "ї": "i", "ј": "j", "к": "k", "м": "m",
  "н": "h", "о": "o", "р": "p", "с": "c", "т": "t", "у": "y", "х": "x", "ѕ": "s", "ԁ": "d", "ɡ": "g",
  "α": "a", "β": "b", "ε": "e", "η": "n", "ι": "i", "κ": "k", "ν": "v", "ο": "o", "ρ": "p", "τ": "t",
  "υ": "u", "χ": "x", "ϲ": "c",
  // Latin lookalikes that NFKC keeps: the dotless i, the Latin alpha, and the small capitals that
  // fancy-text generators produce.
  "ı": "i", "ɑ": "a",
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h", "ɪ": "i", "ᴊ": "j",
  "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ʀ": "r", "ꜱ": "s", "ᴛ": "t", "ᴜ": "u",
  "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
};
const ambiguousOne = new Set(["1", "!", "|"]);

/** Folds a name into lowercase ASCII words. Anything that is not a letter after folding separates words. */
function foldWords(name: string, one: "i" | "l"): string[] {
  const letters = name.normalize("NFKC").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  const mapped = Array.from(letters, (char) => ambiguousOne.has(char) ? one : lookalikes[char] ?? char).join("");
  return mapped.split(/[^a-z]+/).filter(Boolean);
}

// Each run of a letter must appear at least as often as in the term, so stretched spellings still match
// while a single letter where the term has two does not. Whole-word matches allow a plural ending.
function letterRuns(term: string): string {
  return (term.match(/(.)\1*/g) ?? []).map((run) => `${run[0]}{${run.length},}`).join("");
}

const matchers = screenedTerms.map(({ term, anywhere }) => ({
  word: new RegExp(`^${letterRuns(term)}(?:e?s|z)?$`),
  inside: anywhere ? new RegExp(letterRuns(term)) : null,
}));

/**
 * Whether a requester name contains an obvious slur. The name is folded to lowercase ASCII (NFKC,
 * accents removed, lookalike digits and letters mapped). A term matches a word, or a run of adjacent
 * words joined together, so spaced or punctuated spellings are caught. `anywhere` terms also match
 * inside the joined name. This catches casual evasion, not determined misspellings.
 */
export function isScreenedRequesterName(name: string): boolean {
  for (const one of ["i", "l"] as const) {
    const words = foldWords(name, one);
    const joined = words.join("");
    for (const { word, inside } of matchers) {
      if (inside?.test(joined)) return true;
      for (let start = 0; start < words.length; start++) {
        let run = "";
        for (let end = start; end < words.length; end++) {
          run += words[end];
          if (word.test(run)) return true;
        }
      }
    }
  }
  return false;
}
