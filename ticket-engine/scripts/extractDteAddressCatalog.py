#!/usr/bin/env python3
"""Extract the MH address catalogs (CAT-012, CAT-013, CAT-008) from the official
"CATÁLOGOS - FACTURACIÓN ELECTRÓNICA" workbook into the vendored fixture
src/dteAddressCatalog.official.json.

Republish workflow (the freshness check in dteAddressCatalog.test.ts fails when
the workbook bytes change, pointing here):

  1. curl -L 'https://factura.gob.sv/?wpdmdl=5353' -o /tmp/catalog.xlsx
  2. python3 scripts/extractDteAddressCatalog.py /tmp/catalog.xlsx
  3. Review the fixture diff. If the workbook title/version changed, update
     DTE_ADDRESS_CATALOG_SOURCE in src/dteAddressCatalog.ts too — the offline
     test asserts they match. Then bring src/dteAddressCatalog.ts in line with
     the new data (the same test enforces it).
  4. yarn test   (from packages/ticket-engine)

The workbook publishes only Código/Valores columns: municipio→departamento
parents are derived from section order (municipio code runs start after the
department's distrito count), and distrito→municipio parents are not published
at all — the embedded DTE_DISTRITOS pairing is Omni-side data, so the fixture
records only the published codes/names plus the order-derived departamento.

Stdlib only (zipfile + xml.etree); exits non-zero when the workbook shape is
not the one the derivation assumes, so a restructured publication fails loudly
instead of silently regenerating a wrong fixture.
"""

import datetime
import hashlib
import json
import os
import re
import sys
import xml.etree.ElementTree as ET
import zipfile

NS = {"m": "http://schemas.openxmlformats.org/spreadsheetml/2006/main"}
T = "{http://schemas.openxmlformats.org/spreadsheetml/2006/main}t"
DC = "{http://purl.org/dc/terms/}modified"

OUT = os.path.join(os.path.dirname(__file__), "..", "src", "dteAddressCatalog.official.json")
DOWNLOAD_URL = "https://factura.gob.sv/?wpdmdl=5353"
PUBLISHER = "Ministerio de Hacienda / DGII"


def fail(msg):
    print(f"error: {msg}", file=sys.stderr)
    sys.exit(1)


def read_sheet(z):
    shared = ET.fromstring(z.read("xl/sharedStrings.xml"))
    strings = ["".join(t.text or "" for t in si.iter(T)) for si in shared.findall("m:si", NS)]
    sheet = ET.fromstring(z.read("xl/worksheets/sheet1.xml"))
    rows = {}
    for row in sheet.iter("{http://schemas.openxmlformats.org/spreadsheetml/2006/main}row"):
        cells = {}
        for c in row.findall("m:c", NS):
            col = re.match(r"[A-Z]+", c.get("r")).group()
            v = c.find("m:v", NS)
            if v is None:
                val = ""
            elif c.get("t") == "s":
                val = strings[int(v.text)]
            else:
                val = v.text
            cells[col] = val
        rows[int(row.get("r"))] = cells
    return rows


def section_range(rows, header):
    """Row range of the data rows under a 'CAT-0NN ...' header, up to the next
    CAT- section or end of sheet."""
    start = None
    for r in sorted(rows):
        a = (rows[r].get("A") or "")
        if a.startswith(header):
            start = r + 2  # skip the 'Código | Valores' header row
            break
    if start is None:
        fail(f"section {header!r} not found")
    for r in range(start, len(rows) + 2):
        a = (rows.get(r) or {}).get("A") or ""
        if re.match(r"^CAT-\d{3}", a):
            return start, r - 1
    return start, max(rows)


def data_rows(rows, span):
    out = []
    for r in range(span[0], span[1] + 1):
        c = rows.get(r) or {}
        code, name = c.get("A", ""), c.get("B", "")
        if code == "" and name == "":
            continue
        if not re.match(r"^\d{2}$", code):
            fail(f"row {r}: unexpected cell shape A={code!r} B={name!r}")
        out.append((code, name))
    return out


def segment_distritos(dists):
    """Split the flat CAT-008 list into per-department blocks. Codes restart at
    '01' at every new department ('00' foreigners entry is its own block);
    blocks are in department order 00..14."""
    blocks, cur = [], None
    for code, name in dists:
        if cur is None:
            cur = [(code, name)]
        elif code == "01":
            blocks.append(cur)
            cur = [(code, name)]
        else:
            cur.append((code, name))
    if cur:
        blocks.append(cur)
    if len(blocks) != 15:
        fail(f"expected 15 distrito department blocks, got {len(blocks)}")
    if blocks[0][0][0] != "00":
        fail(f"CAT-008 does not start with the '00' entry: {blocks[0][0]}")
    for di, block in enumerate(blocks[1:], start=1):
        codes = [c for c, _ in block]
        if codes != ["%02d" % i for i in range(1, len(codes) + 1)]:
            fail(f"department {di:02d} distrito codes are not 01..N: {codes}")
    return blocks


def segment_municipios(munis, distrito_blocks):
    """Split the flat CAT-013 list: department 00 is the single '00' row; for
    each following department the municipio codes form a consecutive run
    starting at (distrito count of that department) + 1."""
    out = {"00": [(munis[0][0], munis[0][1])]}
    if munis[0][0] != "00":
        fail(f"CAT-013 does not start with the '00' entry: {munis[0]}")
    i = 1
    for di in range(1, 15):
        start = len(distrito_blocks[di]) + 1
        block = []
        while i < len(munis) and int(munis[i][0]) == start:
            block.append((munis[i][0], munis[i][1]))
            i += 1
            start += 1
        if not block:
            fail(f"department {di:02d}: no municipio run starting at "
                 f"{len(distrito_blocks[di]) + 1}")
        out["%02d" % di] = block
    if i != len(munis):
        fail(f"{len(munis) - i} municipio rows left unassigned after department 14")
    return out


def main():
    if len(sys.argv) != 2:
        fail("usage: extractDteAddressCatalog.py <catalog.xlsx>")
    path = sys.argv[1]
    with open(path, "rb") as f:
        raw = f.read()
    if not raw.startswith(b"PK"):
        fail(f"{path} is not an xlsx (zip) workbook")

    z = zipfile.ZipFile(path)
    rows = read_sheet(z)

    # Workbook title/version, e.g. "CATÁLOGOS - FACTURACIÓN ELECTRÓNICA - V 1.1"
    title_row = next(
        ((rows[r].get("A") or "") for r in sorted(rows)
         if "FACTURACIÓN ELECTRÓNICA" in (rows[r].get("A") or "")),
        None,
    )
    if title_row is None:
        fail("workbook title row not found")
    m = re.match(r"^(.*?)\s+-\s+V\s*([\d.]+)\s*$", title_row)
    if not m:
        fail(f"cannot parse title/version from {title_row!r}")
    title, version = m.group(1), "V" + m.group(2)

    core = ET.fromstring(z.read("docProps/core.xml"))
    modified = core.findtext(DC) or ""

    deps = data_rows(rows, section_range(rows, "CAT-012"))
    munis = data_rows(rows, section_range(rows, "CAT-013"))
    dists = data_rows(rows, section_range(rows, "CAT-008"))
    if len(deps) != 15:
        fail(f"expected 15 departamentos, got {len(deps)}")

    distrito_blocks = segment_distritos(dists)
    muni_blocks = segment_municipios(munis, distrito_blocks)

    fixture = {
        "source": {
            "publisher": PUBLISHER,
            "title": title,
            "version": version,
            "download": DOWNLOAD_URL,
            "workbookSha256": hashlib.sha256(raw).hexdigest(),
            "workbookModifiedAt": modified,
            "downloadedAt": datetime.date.today().isoformat(),
        },
        "departamentos": [
            {"codigo": c, "nombre": n} for c, n in deps
        ],
        "municipios": [
            {"codigo": c, "nombre": n, "departamento": dep}
            for dep in sorted(muni_blocks)
            for c, n in muni_blocks[dep]
        ],
        "distritos": [
            {"codigo": c, "nombre": n, "departamento": "%02d" % di}
            for di, block in enumerate(distrito_blocks)
            for c, n in block
        ],
    }

    out = os.path.normpath(OUT)
    with open(out, "w", encoding="utf-8") as f:
        json.dump(fixture, f, ensure_ascii=False, indent=2)
        f.write("\n")
    print(f"wrote {out}: {len(deps)} departamentos, "
          f"{len(fixture['municipios'])} municipios, "
          f"{len(fixture['distritos'])} distritos "
          f"({title} {version}, sha256 {fixture['source']['workbookSha256'][:12]}…)")


if __name__ == "__main__":
    main()
