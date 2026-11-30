// Builds src/parcels.json from data/parcels.csv.
// Usage: node scripts/build-parcels.mjs [path/to/parcels.csv]
//
// CSV columns (header row required): APN, StreetNumber, StreetName, MapFile, ImageryMapFile, Status
// Status is "eligible" (packet can be emailed) or "pulled" (permit already
// pulled: only StreetNumber and StreetName are needed).

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { normalizeNumber, normalizeStreet } from "../src/normalize.js";

const csvPath = process.argv[2] || "data/parcels.csv";
const outPath = "src/parcels.json";

function parseCsv(text) {
  const rows = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const cells = [];
    let cur = "", q = false;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (q && c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = !q;
      else if (c === "," && !q) { cells.push(cur); cur = ""; }
      else cur += c;
    }
    cells.push(cur);
    rows.push(cells.map((s) => s.trim()));
  }
  return rows;
}

const [header, ...rows] = parseCsv(readFileSync(csvPath, "utf8"));
const col = (name) => {
  const i = header.findIndex((h) => h.toLowerCase() === name.toLowerCase());
  if (i < 0) throw new Error(`Missing column "${name}" in ${csvPath}`);
  return i;
};
const iApn = col("APN"), iNum = col("StreetNumber"), iName = col("StreetName"), iMap = col("MapFile"), iImg = col("ImageryMapFile");
const iStatus = header.findIndex((h) => h.toLowerCase() === "status");

const oldIds = {};
if (existsSync(outPath)) {
  for (const p of JSON.parse(readFileSync(outPath, "utf8"))) oldIds[p.apn] = p.id;
}

const seen = new Set();
const seenAddr = new Set();
const parcels = rows.map((r, n) => {
  const pulled = iStatus >= 0 && String(r[iStatus] || "").toLowerCase() === "pulled";
  const apn = r[iApn];
  if (!r[iNum] || !r[iName]) throw new Error(`Row ${n + 2} is missing the address`);
  if (!pulled && (!apn || !r[iMap] || !r[iImg])) throw new Error(`Row ${n + 2} is missing APN or a map file`);
  const address = `${r[iNum]} ${r[iName]}`;
  const key = address.toLowerCase().replace(/\s+/g, " ");
  if (seenAddr.has(key)) throw new Error(`Duplicate address ${address} on row ${n + 2}`);
  seenAddr.add(key);
  if (apn) {
    if (seen.has(apn)) throw new Error(`Duplicate APN ${apn} on row ${n + 2}`);
    seen.add(apn);
  }
  const street = normalizeStreet(r[iName]);
  const base = {
    address,
    number: normalizeNumber(r[iNum]),
    street: street.full,
    streetBase: street.base,
  };
  return pulled
    ? { ...base, pulled: true }
    : { ...base, apn, mapFile: r[iMap], imageryMapFile: r[iImg] };
});

writeFileSync(outPath, JSON.stringify(parcels, null, 2) + "\n");
const nPulled = parcels.filter((p) => p.pulled).length;
console.log(`Wrote ${parcels.length} addresses to ${outPath} (${parcels.length - nPulled} eligible, ${nPulled} already pulled)`);
