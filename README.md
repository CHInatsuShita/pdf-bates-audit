# pdf-bates-audit

**Zero-dependency Node.js CLI to audit court PDF exhibit binders directly from raw bytes — verify gap-free/duplicate-free Bates continuity, count clickable TOC `/Link` annotations and `/Outlines` bookmarks, detect leaked `/Info` & XMP metadata, and print SHA-256 chain-of-custody digests.**

[![MIT License](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Zero Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](./package.json)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org/)

---

## Why audit compiled PDF exhibit binders before filing?

Right before a motion, trial, or arbitration deadline, manually merging exhibits and stamping Bates numbers in desktop PDF editors frequently leaves silent defects that opposing counsel or court clerks catch immediately:

1. **Bates numbering gaps, duplicates, or unstamped pages** — a reordered exhibit or dropped scan turns `PLTF-0001..PLTF-0005` into a missing `PLTF-0003` and a duplicate `PLTF-0004`, or leaves a middle page unstamped.
2. **Dead Tables of Contents & missing PDF Bookmarks** — flat "printed to PDF" cover sheets lack real `/Link` annotations and `/Outlines` sidebar bookmarks (or carry broken page destinations after a late page deletion).
3. **Leaked `/Info` & XMP metadata** — internal draft titles (`DRAFT Exhibit Packet - Internal Partner Notes`), associate Author names, Microsoft Word version strings, and surviving `<x:xmpmeta>` XML packets remain embedded silently inside the filed PDF.
4. **Missing chain-of-custody fingerprint** — no cryptographic SHA-256 digest recorded for the exact PDF bytes served or filed.

`pdf-bates-audit` runs **100% locally with zero runtime dependencies** (decompressing Flate streams and PDF 1.5+ `/ObjStm` object streams natively via Node's built-in `node:zlib` and hashing via `node:crypto`), parsing:

- **Sequential Bates continuity** — custom `--prefix PLTF-` or automatic `PREFIX-0001` prefix detection across Flate content streams, hex `Tj`/`TJ` kerning arrays, `/ToUnicode` CMaps, Adobe Acrobat Form XObjects, and `/FreeText` stamp annotations; smartly distinguishes Cover/TOC and Exhibit Slip Sheet range summaries from page-level stamps (or enforces stamps on every page via `--strict-all-pages`).
- **Clickable `/Link` TOC annotations & `/Outlines` bookmarks** — counts internal vs external `/Link` annotations, decodes UTF-16BE `/Outlines` bookmark trees, flags dangling/broken destinations, and supports `--require-toc-links` / `--require-outlines` gates.
- **Hidden `/Info` & XMP `/Metadata` audit** — extracts every surviving `/Info` field (`Title`, `Author`, `Subject`, `Keywords`, `Creator`, `Producer`, timestamps) plus XMP XML streams (`--fail-on-metadata` to fail CI on any metadata leak).
- **SHA-256 chain-of-custody + JSON CI output** — emits exact SHA-256 digest, `--json` structured reports, and deterministic CI exit codes (`0` clean, `1` findings, `2` usage/file error).

---

## Quickstart

Requires **Node.js 20+** (no `npm install` needed — zero dependencies!).

```bash
git clone https://github.com/CHInatsuShita/pdf-bates-audit.git
cd pdf-bates-audit
```

### 1. Run the built-in defective exhibit binder demo

```bash
node bin/pdf-bates-audit.mjs --demo
```

Sample output:

```text
pdf-bates-audit (built-in defective exhibit binder demo)
File: demo-defective-exhibit-binder.pdf | PDF 1.5 | Pages: 8 | Size: 6399 bytes
SHA-256: 624d9c7b665fc61df22c0e7be77d647a605e7fd544a06ee97f954d59e646d05c
Verdict: FAIL — EXHIBIT BINDER AUDIT FINDINGS DETECTED

✗ FAIL  Check 1 — Sequential Bates Continuity
        1 missing Bates number(s) across 1 gap(s); 1 duplicate Bates stamp(s)
        -> Missing Bates gap: PLTF-0003 (1 number) (between page 4 and page 6)
        -> Duplicate Bates stamp: PLTF-0004 appears on pages 6, 7
✓ PASS  Check 2 — Clickable PDF /Link TOC Annotations
        3 /Link annotation(s) found (3 internal, 3 on TOC/cover, 0 external, 0 broken).
✓ PASS  Check 3 — PDF /Outlines Bookmarks
        4 /Outlines bookmark(s) found (4 top-level, PageMode=/UseOutlines).
        -> Cover & Table of Contents (p. 1)
        -> Exhibit A — Master Service Agreement (p. 2)
        -> Exhibit B — Wire Transfer Confirmation (p. 5)
        -> Exhibit C — Statutory Demand Notice (p. 8)
✗ FAIL  Check 4 — Hidden /Info & XMP /Metadata Audit
        4 /Info field(s) + 1 surviving XMP /Metadata stream(s) detected (--fail-on-metadata).
        -> Info /Title: DRAFT Exhibit Packet - Internal Partner Notes
        -> Info /Author: Jordan Vance (Litigation Associate)
        -> Info /Creator: Microsoft Word for Mac 16.92
        -> Info /Producer: Legacy PDF Merger 2.1
        -> Surviving XMP /Metadata XML stream (dc:creator="Jordan Vance (Litigation Associate)", xmp:CreatorTool="Microsoft Word for Mac 16.92", pdf:Producer="Legacy PDF Merger 2.1")
```

### 2. Audit your own court exhibit binder PDF

```bash
# Auto-detect Bates prefix (e.g. PLTF-0001) and verify gap-free/duplicate-free continuity
node bin/pdf-bates-audit.mjs ./Motion_Exhibit_Binder.pdf

# Strict filing gate: enforce explicit prefix, start #1, clickable TOC links, bookmarks, zero leaked metadata + JSON output
node bin/pdf-bates-audit.mjs ./Motion_Exhibit_Binder.pdf \
  --prefix PLTF- \
  --start 1 \
  --require-toc-links \
  --require-outlines \
  --fail-on-metadata \
  --json
```

### CLI Options

| Flag | Description |
| :--- | :--- |
| `-p, --prefix <text>` | Explicit Bates prefix (e.g. `PLTF-`, `DEF_`). Auto-detected if omitted. |
| `--ignore-case` | Match Bates prefix case-insensitively. |
| `--start <number>` | Verify sequential Bates numbering starts at `<number>` (e.g. `--start 1`). |
| `--strict-all-pages` | Require Bates stamps on every page, including Cover/TOC and Slip Sheets. |
| `--fail-on-metadata` | Fail audit (exit `1`) if any `/Info` dictionary entry or XMP `/Metadata` stream survives. |
| `--require-toc-links` | Fail audit (exit `1`) if 0 internal clickable `/Link` annotations are present. |
| `--require-outlines` | Fail audit (exit `1`) if 0 `/Outlines` bookmarks are present. |
| `--min-links <n>` | Require at least `<n>` internal clickable `/Link` annotations. |
| `--min-outlines <n>` | Require at least `<n>` `/Outlines` bookmarks. |
| `--json` | Emit machine-readable JSON report including SHA-256 and per-page breakdown. |
| `--demo` | Run built-in defective binder demo catching a Bates gap, duplicate stamp, and metadata leak. |
| `--expect-fail` | Invert exit code for CI demo checks (exits `0` when findings are caught). |

### Exit Codes

| Code | Meaning |
| :--- | :--- |
| `0` | **PASS** — Gap-free/duplicate-free Bates continuity and all enabled structural checks passed |
| `1` | **FAIL** — Audit findings detected (Bates gap, duplicate, unstamped page, broken link, or metadata leak) |
| `2` | **ERROR** — Invalid CLI flags, unreadable file, or non-PDF input |

---

## Programmatic API

```js
import fs from 'node:fs/promises';
import { auditPdfBinder } from './src/index.mjs';

const pdfBytes = await fs.readFile('./Motion_Exhibit_Binder.pdf');
const report = auditPdfBinder(pdfBytes, {
  fileName: 'Motion_Exhibit_Binder.pdf',
  prefix: 'PLTF-',
  expectedStart: 1,
  failOnMetadata: true,
  requireTocLinks: true,
  requireOutlines: true,
});

console.log(report.overallPassed, report.sha256, report.bates.batesRange);
```

---

## Need to compile court-ready PDF exhibit binders 100% offline?

`pdf-bates-audit` verifies exhibit binders once they are compiled.

If you need to **assemble a court-ready PDF exhibit binder from raw PDFs, PNGs, and JPEGs without paying `$240/yr` for Adobe Acrobat Pro or uploading privileged client exhibits to cloud court-bundlers**, try **[ExhibitPack](https://exhibitpack-6un.pages.dev)** (part of the **[ZeroUpload Studio](https://zeroupload-hub.pages.dev)** offline privacy tool suite):

- Runs **100% locally in your browser** (unplug Wi-Fi after loading to verify `0 bytes` uploaded).
- Auto-generates a judicial Cover Page & **clickable Table of Contents** with real PDF `/Link` annotations and `/Outlines` sidebar bookmarks.
- Inserts toggleable bold **`EXHIBIT A`** Slip Sheets, stamps sequential vector **Bates numbers** (`PLTF-0001` with opaque backing pill), and automatically scrubs hidden `/Info` & XMP metadata.
- Exports a formula-safe **Exhibit Index CSV** and printable **SHA-256 Filing Certificate** — free for up to 3 exhibits / 10 pages (no signup, no watermark); optional one-time `$24` Pro unlock.

---

## Running Tests

```bash
npm test
```

## License

MIT © 2026 CHInatsuShita
