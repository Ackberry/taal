import "server-only";

/**
 * A term screened out of requester names. `anywhere` terms also match inside longer words; use it only
 * for long terms that are not part of ordinary names. Other terms match whole words only, with a plural
 * ending or one of their `endings`.
 */
export type ScreenedTerm = { term: string; anywhere?: boolean; endings?: readonly string[] };

// CONTENT WARNING: intentionally offensive data. These are slurs used only to refuse song request names.
// Keep the list on the server, never show it to users or write it to logs, and spell entries in lowercase
// ASCII letters. Add a term here to screen it; folding and the matching rules below apply automatically.
// Leave out terms that are also common given names or nicknames: a whole-word match cannot tell them apart.
export const screenedTerms: readonly ScreenedTerm[] = [
  { term: "nigger", anywhere: true },
  { term: "nigga", anywhere: true },
  { term: "faggot", anywhere: true },
  { term: "fag" },
  { term: "chink" },
  { term: "spic" },
  { term: "gook" },
  { term: "beaner" },
  { term: "tranny" },
  { term: "retard", endings: ["ed"] },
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
  // Letters with a stroke or slash, which do not decompose.
  "ø": "o", "ł": "l", "đ": "d", "ħ": "h", "ß": "ss",
  "ᴀ": "a", "ʙ": "b", "ᴄ": "c", "ᴅ": "d", "ᴇ": "e", "ꜰ": "f", "ɢ": "g", "ʜ": "h", "ɪ": "i", "ᴊ": "j",
  "ᴋ": "k", "ʟ": "l", "ᴍ": "m", "ɴ": "n", "ᴏ": "o", "ᴘ": "p", "ʀ": "r", "ꜱ": "s", "ᴛ": "t", "ᴜ": "u",
  "ᴠ": "v", "ᴡ": "w", "ʏ": "y", "ᴢ": "z",
};
const ambiguousOne = new Set(["1", "!", "|"]);

/**
 * Folds a name into lowercase ASCII. Returns the whitespace-separated tokens, each with its letter segments.
 * Punctuation, symbols, and emoji inside a token are tried both as joiners and as separators.
 */
function foldTokens(name: string, one: "i" | "l"): { joined: string; segments: string[] }[] {
  const letters = name.normalize("NFKC").toLowerCase().normalize("NFD").replace(/\p{M}/gu, "");
  const mapped = Array.from(letters, (char) => ambiguousOne.has(char) ? one : lookalikes[char] ?? char).join("");
  return mapped.split(/\s+/).map((token) => ({
    joined: token.replace(/[^a-z]+/g, ""),
    segments: token.split(/[^a-z]+/).filter(Boolean),
  })).filter(({ joined }) => joined);
}

// A run of a letter must appear at least as often as in the term, so stretched spellings still match while a
// single letter where the term has two does not. Whole-word terms stretch only their vowels, so surnames that
// double a consonant pass. Whole-word matches allow a plural ending.
function letterRuns(term: string, stretch: "all" | "vowels"): string {
  return (term.match(/(.)\1*/g) ?? []).map((run) =>
    stretch === "all" || "aeiou".includes(run[0]) ? `${run[0]}{${run.length},}` : run).join("");
}

const matchers = screenedTerms.map(({ term, anywhere, endings = [] }) => ({
  word: new RegExp(`^${letterRuns(term, anywhere ? "all" : "vowels")}(?:e?s|z${endings.map((ending) => `|${ending}`).join("")})?$`),
  inside: anywhere ? new RegExp(letterRuns(term, "all")) : null,
}));

// Whitespace-separated tokens are joined only when every one is a fragment of at most two letters, as when
// letters are spaced out. A name followed by an initial, or two ordinary words, do not match when joined.
const fragmentLength = 2;

/**
 * Whether a requester name contains an obvious slur. The name is folded to lowercase ASCII (NFKC,
 * accents removed, lookalike digits and letters mapped). A term matches a token with its punctuation
 * removed, a letter segment of a token, or spaced-out fragments joined together. `anywhere` terms also
 * match inside the whole name with every separator removed. This catches casual evasion, not determined
 * misspellings.
 */
export function isScreenedRequesterName(name: string): boolean {
  for (const one of ["i", "l"] as const) {
    const tokens = foldTokens(name, one);
    const whole = tokens.map(({ joined }) => joined).join("");
    for (const { word, inside } of matchers) {
      if (inside?.test(whole)) return true;
      for (let start = 0; start < tokens.length; start++) {
        const { joined, segments } = tokens[start];
        if (word.test(joined) || segments.some((segment) => word.test(segment))) return true;
        let run = "";
        for (let end = start; end < tokens.length && tokens[end].joined.length <= fragmentLength; end++) {
          run += tokens[end].joined;
          if (word.test(run)) return true;
        }
      }
    }
  }
  return false;
}
