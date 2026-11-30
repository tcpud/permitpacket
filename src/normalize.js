// Shared address normalization, used by the Worker and the build script.
// "123 Elm Street" and "123 elm st." both become "elm st".

const SUFFIXES = {
  street: "st", st: "st",
  avenue: "ave", ave: "ave", av: "ave",
  road: "rd", rd: "rd",
  drive: "dr", dr: "dr",
  lane: "ln", ln: "ln",
  court: "ct", ct: "ct",
  place: "pl", pl: "pl",
  way: "way",
  boulevard: "blvd", blvd: "blvd",
  circle: "cir", cir: "cir",
  trail: "trl", trl: "trl",
  highway: "hwy", hwy: "hwy",
};

// Whole-address key used by the dropdown picker. Must match addrKey() in
// public/index.html. "7025 7th Avenue" and "7025 7TH AVE" give the same key.
const WORDS = {
  avenue: "ave", av: "ave", boulevard: "blvd", street: "st", drive: "dr",
  road: "rd", lane: "ln", court: "ct", circle: "cir", place: "pl", way: "wy",
  highway: "hwy", west: "w", east: "e", north: "n", south: "s",
    first:"1st", second:"2nd", third:"3rd", fourth:"4th", fifth:"5th", sixth:"6th", seventh:"7th", eighth:"8th", ninth:"9th", tenth:"10th", eleventh:"11th", twelfth:"12th", thirteenth:"13th", fourteenth:"14th", fifteenth:"15th", sixteenth:"16th", seventeenth:"17th", eighteenth:"18th", nineteenth:"19th", twentieth:"20th",
};
export function addrKey(s) {
  return String(s || "").toLowerCase().replace(/[^a-z0-9 ]/g, " ").split(/\s+/)
    .filter(Boolean).map((w) => WORDS[w] || w).join(" ");
}

export function normalizeNumber(n) {
  return String(n || "").trim().replace(/[^0-9a-z]/gi, "").toLowerCase();
}

// Returns { full, base }: full keeps the suffix, base drops it so
// "Sample" still matches "Sample St" when that is unambiguous.
export function normalizeStreet(s) {
  const words = String(s || "")
    .toLowerCase()
    .replace(/[.,#]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (words.length && SUFFIXES[words[words.length - 1]]) {
    words[words.length - 1] = SUFFIXES[words[words.length - 1]];
    return { full: words.join(" "), base: words.slice(0, -1).join(" ") };
  }
  return { full: words.join(" "), base: words.join(" ") };
}
