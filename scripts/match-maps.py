"""Builds data/parcels.csv by matching each parcel to its map PDF.

Usage:
  python scripts/match-maps.py parcels.xlsx map-names.txt

parcels.xlsx: first sheet with APN, Property_Street_Number, Property_Street_Name
map-names.txt: one map file name per line, e.g. "Ph1_Permit_7TH AVE 7012.pdf".
  Each address needs two maps: "..._Imagery.pdf" and "..._No Imagery.pdf"
  (a map with no tag counts as the non-imagery one).

Matching uses the house number plus the street name without its suffix,
so "7TH AVENUE" matches "7TH AVE" and "ELM STREET" matches "ELM ST".
Every map pair that doesn't belong to a parcel on the list is added as an
"already pulled" address: it shows in the dropdown, but picking it shows the
"permit already pulled" message instead of sending a packet.

Prints parcels with no map and anything ambiguous.
"""
import csv
import re
import sys

import openpyxl

SUFFIXES = {"avenue", "ave", "av", "street", "st", "road", "rd", "drive", "dr",
            "lane", "ln", "court", "ct", "place", "pl", "way", "wy", "boulevard", "blvd"}


def street_base(s):
    words = re.sub(r"[^a-z0-9 ]", " ", str(s).lower()).split()
    while words and words[-1] in SUFFIXES:
        words.pop()
    return " ".join(words)


def is_imagery(name):
    """True for "..._Imagery.pdf", False for "..._No Imagery.pdf" and plain names."""
    n = name.lower()
    return "imagery" in n and not re.search(r"no[\s_-]*imagery", n)


def map_key(name):
    """'Ph1_7TH AVE 7012_Imagery.pdf' -> ('7012', '7th', '7TH AVE')"""
    stem = re.sub(r"\.pdf$", "", name.strip(), flags=re.I)
    stem = re.sub(r"[\s_-]*\(?(no[\s_-]*)?imagery\)?[\s_-]*", " ", stem, flags=re.I).strip()
    stem = re.sub(r"^ph\d+[_\s-]*", "", stem, flags=re.I)
    stem = re.sub(r"^permit[_\s-]*", "", stem, flags=re.I)
    m = re.match(r"^(.*?)[\s_-]+(\d+[a-z]?)$", stem, flags=re.I)
    if not m:
        return None
    return (m.group(2).lower(), street_base(m.group(1)), m.group(1).strip())


def main(xlsx, names_path, out="data/parcels.csv"):
    ws = openpyxl.load_workbook(xlsx, data_only=True).worksheets[0]
    rows = list(ws.iter_rows(values_only=True))
    head = [str(h).strip().lower() for h in rows[0]]
    ia = head.index("apn")
    inum = head.index("property_street_number")
    iname = head.index("property_street_name")
    parcels = [(str(r[ia]).strip(), str(r[inum]).strip(), str(r[iname]).strip())
               for r in rows[1:] if r[ia]]

    maps = {}
    sizes = {}
    unreadable = []
    raw_street = {}
    with open(names_path, encoding="utf-8-sig") as f:
        for line in f:
            # Accepts "name" or "name<TAB>size in KB" per line
            parts = line.rstrip("\n").split("\t")
            name = parts[0].strip()
            if len(parts) > 1 and parts[1].strip().replace(".", "", 1).isdigit():
                sizes[name] = float(parts[1])
            if not name.lower().endswith(".pdf"):
                continue
            k = map_key(name)
            if not k:
                unreadable.append(name)
                continue
            maps.setdefault(k[:2], []).append(name)
            raw_street.setdefault(k[:2], k[2])

    used = set()
    out_rows, missing, ambiguous = [], [], []
    for apn, num, street in parcels:
        k = (num.lower(), street_base(street))
        hits = maps.get(k, [])
        plain = [h for h in hits if not is_imagery(h)]
        img = [h for h in hits if is_imagery(h)]
        if len(plain) == 1 and len(img) == 1:
            out_rows.append([apn, num, street, plain[0], img[0], "eligible"])
            used.update(hits)
        elif len(plain) > 1 or len(img) > 1:
            ambiguous.append((apn, f"{num} {street}", hits))
        else:
            what = "no maps" if not hits else ("no imagery map" if not img else "no plain map")
            missing.append((apn, f"{num} {street}", what))
            used.update(hits)

    # Map pairs not on the list = Phase 1 addresses with a permit already pulled.
    # Use the full street name from the list when the street appears there
    # ("7TH AVENUE"), otherwise the map's spelling ("10TH AVE").
    full_street = {street_base(st): st for _, _, st in parcels}
    eligible_keys = {(num.lower(), street_base(st)) for _, num, st in parcels}
    pulled = []
    for k in sorted(maps, key=lambda k: (k[1], int(re.sub(r"\D", "", k[0]) or 0))):
        if k in eligible_keys:
            continue
        hits = maps[k]
        street = full_street.get(k[1], raw_street[k].upper())
        pulled.append(["", k[0].upper(), street, "", "", "pulled"])
        if len(hits) > 2:
            ambiguous.append(("", f"{k[0]} {street}", hits))

    with open(out, "w", newline="", encoding="utf-8") as f:
        w = csv.writer(f)
        w.writerow(["APN", "StreetNumber", "StreetName", "MapFile", "ImageryMapFile", "Status"])
        w.writerows(out_rows + pulled)

    print(f"Eligible: matched {len(out_rows)} of {len(parcels)} parcels on the list")
    print(f"Already pulled: {len(pulled)} other Phase 1 addresses from the maps")
    print(f"Total in dropdown: {len(out_rows) + len(pulled)} -> {out}")
    if sizes:
        pairs = [(sizes.get(r[3], 0) + sizes.get(r[4], 0), f"{r[1]} {r[2]}") for r in out_rows]
        pairs.sort(reverse=True)
        print(f"  Map sizes per address (KB): largest {pairs[0][0]:.0f} ({pairs[0][1]}), "
              f"smallest {pairs[-1][0]:.0f}")
    for apn, addr, what in missing:
        print(f"  MISSING:    {addr} (APN {apn}): {what}")
    for apn, addr, hits in ambiguous:
        print(f"  TWO+ MAPS:  {addr} (APN {apn}): {hits}")
    for n in unreadable:
        print(f"  CAN'T READ: {n}")


if __name__ == "__main__":
    main(sys.argv[1], sys.argv[2])
