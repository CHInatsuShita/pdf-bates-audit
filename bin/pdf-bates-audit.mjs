#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { auditPdfBinder, buildDemoDefectiveBinderPdf } from '../src/index.mjs';

const USE_COLOR = !process.env.NO_COLOR;
const C = USE_COLOR
  ? {
      reset: '\x1b[0m',
      bold: '\x1b[1m',
      dim: '\x1b[2m',
      red: '\x1b[31m',
      green: '\x1b[32m',
      yellow: '\x1b[33m',
      cyan: '\x1b[36m',
    }
  : {
      reset: '',
      bold: '',
      dim: '',
      red: '',
      green: '',
      yellow: '',
      cyan: '',
    };

function printHelp() {
  console.log(`
pdf-bates-audit v1.0.0 — Zero-dependency court PDF exhibit binder & Bates continuity auditor

Usage:
  pdf-bates-audit <binder.pdf> [options]
  pdf-bates-audit --demo

Options:
  -p, --prefix <text>    Explicit Bates prefix (e.g. --prefix PLTF-); auto-detected if omitted
  --ignore-case          Match Bates prefix case-insensitively
  --start <number>       Verify sequential Bates numbering begins at <number> (e.g. --start 1)
  --strict-all-pages     Require Bates stamps on Cover/TOC and Slip Sheet pages too
  --fail-on-metadata     Fail audit (exit 1) if any /Info field or XMP /Metadata stream survives
  --require-toc-links    Fail audit (exit 1) if 0 internal clickable /Link annotations exist
  --require-outlines     Fail audit (exit 1) if 0 /Outlines bookmarks exist
  --min-links <number>   Require at least <number> internal clickable /Link annotations
  --min-outlines <num>   Require at least <num> /Outlines bookmarks
  --json                 Emit machine-readable JSON audit report (great for CI pipelines)
  --demo                 Run built-in defective exhibit binder demo (gap + duplicate + metadata leak)
  --expect-fail          Invert exit code for CI demo checks (exits 0 when findings are caught)
  -h, --help             Show this help message
  -v, --version          Show version

Exit Codes:
  0  PASS — Gap-free/duplicate-free Bates continuity and all enabled structural checks passed
  1  FAIL — Audit findings detected (Bates gap, duplicate, unstamped page, broken link, or metadata leak)
  2  ERROR — Invalid CLI usage, unreadable file, or non-PDF input

Need to compile court-ready exhibit binders 100% offline in your browser?
  ExhibitPack:      https://exhibitpack-6un.pages.dev
  ZeroUpload Suite: https://zeroupload-hub.pages.dev
`);
}

function parseNonNegativeInt(raw, flagName) {
  if (raw === undefined || !/^\d+$/.test(raw)) {
    throw new Error(`${flagName} requires a non-negative integer`);
  }
  const n = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(n) || n < 0) {
    throw new Error(`Invalid value for ${flagName}: ${raw}`);
  }
  return n;
}

function parseArgs(argv) {
  const opts = {
    file: null,
    prefix: null,
    ignoreCase: false,
    expectedStart: null,
    strictAllPages: false,
    failOnMetadata: false,
    requireTocLinks: false,
    requireOutlines: false,
    minLinks: 0,
    minOutlines: 0,
    json: false,
    demo: false,
    expectFail: false,
    help: false,
    version: false,
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-v' || arg === '--version') {
      opts.version = true;
    } else if (arg === '--prefix' || arg === '-p') {
      const next = argv[++i];
      if (!next) throw new Error('Missing value after --prefix');
      opts.prefix = next;
    } else if (arg === '--ignore-case') {
      opts.ignoreCase = true;
    } else if (arg === '--start') {
      opts.expectedStart = parseNonNegativeInt(argv[++i], '--start');
    } else if (arg === '--strict-all-pages') {
      opts.strictAllPages = true;
    } else if (arg === '--fail-on-metadata') {
      opts.failOnMetadata = true;
    } else if (arg === '--require-toc-links') {
      opts.requireTocLinks = true;
    } else if (arg === '--require-outlines') {
      opts.requireOutlines = true;
    } else if (arg === '--min-links') {
      opts.minLinks = parseNonNegativeInt(argv[++i], '--min-links');
    } else if (arg === '--min-outlines') {
      opts.minOutlines = parseNonNegativeInt(argv[++i], '--min-outlines');
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--demo') {
      opts.demo = true;
    } else if (arg === '--expect-fail') {
      opts.expectFail = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!opts.file) {
      opts.file = arg;
    } else {
      throw new Error(`Unexpected positional argument: ${arg}`);
    }
  }
  return opts;
}

function formatStatusBadge(status) {
  if (status === 'pass') return `${C.green}✓ PASS${C.reset}`;
  if (status === 'warn') return `${C.yellow}! WARN${C.reset}`;
  return `${C.red}✗ FAIL${C.reset}`;
}

function printHumanReport(report, isDemo) {
  const verdict = report.overallPassed
    ? `${C.green}${C.bold}PASS — COURT-READY EXHIBIT BINDER VERIFIED${C.reset}`
    : `${C.red}${C.bold}FAIL — EXHIBIT BINDER AUDIT FINDINGS DETECTED${C.reset}`;

  console.log('');
  console.log(
    `${C.bold}pdf-bates-audit${C.reset}${isDemo ? ' (built-in defective exhibit binder demo)' : ''}`,
  );
  console.log(
    `${C.dim}File: ${report.fileName} | PDF ${report.pdfVersion} | Pages: ${report.pageCount} | Size: ${report.byteLength} bytes${C.reset}`,
  );
  console.log(`${C.dim}SHA-256: ${report.sha256}${C.reset}`);
  console.log(`Verdict: ${verdict}`);
  console.log('');

  for (const check of report.checks) {
    console.log(`${formatStatusBadge(check.status)}  ${C.bold}${check.name}${C.reset}`);
    console.log(`        ${check.summary}`);

    if (check.id === 'bates-continuity') {
      const d = check.details;
      for (const gap of d.gaps) {
        const rangeText =
          gap.fromLabel === gap.toLabel ? gap.fromLabel : `${gap.fromLabel} - ${gap.toLabel}`;
        const loc =
          gap.afterPage && gap.beforePage
            ? ` (between page ${gap.afterPage} and page ${gap.beforePage})`
            : '';
        console.log(
          `        ${C.red}-> Missing Bates gap: ${rangeText} (${gap.count} number${gap.count === 1 ? '' : 's'})${loc}${C.reset}`,
        );
      }
      for (const dup of d.duplicates) {
        console.log(
          `        ${C.red}-> Duplicate Bates stamp: ${dup.bates} appears on pages ${dup.pages.join(', ')}${C.reset}`,
        );
      }
      for (const reg of d.outOfOrder) {
        console.log(
          `        ${C.red}-> Out-of-order Bates stamp: ${reg.label} on page ${reg.pageNumber} follows ${reg.previousLabel} on page ${reg.previousPage}${C.reset}`,
        );
      }
      for (const p of d.unstampedPages) {
        console.log(`        ${C.red}-> Unstamped exhibit page: page ${p}${C.reset}`);
      }
      for (const multi of d.multipleStampsPages) {
        console.log(
          `        ${C.red}-> Multiple Bates stamps on page ${multi.pageNumber}: ${multi.stamps.join(', ')}${C.reset}`,
        );
      }
      for (const pad of d.paddingMismatches) {
        console.log(
          `        ${C.yellow}-> Padding mismatch on page ${pad.pageNumber}: ${pad.label} (${pad.actualWidth} digits, expected ${pad.expectedWidth})${C.reset}`,
        );
      }
      if (d.startMismatch) {
        console.log(
          `        ${C.red}-> Start mismatch: sequence starts at ${d.startMismatch.actualFirstLabel} (page ${d.startMismatch.firstStampedPage}), expected ${d.startMismatch.expectedLabel}${C.reset}`,
        );
      }
    }

    if (check.id === 'toc-links' && check.details.brokenLinks.length > 0) {
      for (const bl of check.details.brokenLinks) {
        console.log(
          `        ${C.red}-> Broken /Link on page ${bl.sourcePage}: unresolved target ${bl.targetRef || 'destination'}${C.reset}`,
        );
      }
    }

    if (check.id === 'outlines-bookmarks' && check.details.items.length > 0) {
      const preview = check.details.items.slice(0, 6);
      for (const item of preview) {
        const destLabel = item.targetPage ? `p. ${item.targetPage}` : item.valid ? item.kind : 'BROKEN';
        const color = item.valid ? C.dim : C.red;
        const indent = '  '.repeat(Math.min(item.depth, 3));
        console.log(`        ${color}-> ${indent}${item.title} (${destLabel})${C.reset}`);
      }
      if (check.details.items.length > preview.length) {
        console.log(
          `        ${C.dim}-> ... and ${check.details.items.length - preview.length} more bookmark(s)${C.reset}`,
        );
      }
    }

    if (check.id === 'metadata-xmp' && check.details.leakedCount > 0) {
      const color = check.details.failOnMetadata ? C.red : C.yellow;
      for (const f of check.details.infoFields) {
        console.log(`        ${color}-> Info /${f.key}: ${f.value}${C.reset}`);
      }
      if (check.details.hasXmpStream) {
        const xmpDetail =
          check.details.xmpFields.length > 0
            ? ` (${check.details.xmpFields.map((x) => `${x.tag}="${x.value}"`).join(', ')})`
            : '';
        console.log(
          `        ${color}-> Surviving XMP /Metadata XML stream${xmpDetail}${C.reset}`,
        );
      }
    }
  }

  console.log('');
  if (!report.overallPassed || report.metadata.leakedCount > 0) {
    console.log(
      `${C.cyan}Tip:${C.reset} Build clean, metadata-scrubbed PDF exhibit binders with auto slip sheets, sequential Bates stamps, and clickable TOC links 100% offline in your browser: https://exhibitpack-6un.pages.dev`,
    );
    console.log('');
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    printHelp();
    process.exit(2);
  }

  if (opts.help) {
    printHelp();
    process.exit(0);
  }

  if (opts.version) {
    console.log('1.0.0');
    process.exit(0);
  }

  let pdfBytes;
  let fileName;
  let failOnMetadata = opts.failOnMetadata;

  if (opts.demo) {
    pdfBytes = buildDemoDefectiveBinderPdf();
    fileName = 'demo-defective-exhibit-binder.pdf';
    failOnMetadata = true;
  } else {
    if (!opts.file) {
      console.error('Error: Provide a PDF file path or run with --demo');
      printHelp();
      process.exit(2);
    }
    const resolved = path.resolve(opts.file);
    try {
      pdfBytes = await fs.readFile(resolved);
    } catch (err) {
      console.error(`Error reading "${opts.file}": ${err.message}`);
      process.exit(2);
    }
    fileName = resolved;
  }

  let report;
  try {
    report = auditPdfBinder(pdfBytes, {
      fileName,
      prefix: opts.prefix,
      ignoreCase: opts.ignoreCase,
      expectedStart: opts.expectedStart,
      strictAllPages: opts.strictAllPages,
      failOnMetadata,
      requireTocLinks: opts.requireTocLinks,
      requireOutlines: opts.requireOutlines,
      minLinks: opts.minLinks,
      minOutlines: opts.minOutlines,
    });
  } catch (err) {
    console.error(`PDF parse error: ${err.message}`);
    process.exit(2);
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printHumanReport(report, opts.demo);
  }

  if (opts.expectFail) {
    process.exit(report.overallPassed ? 1 : 0);
  }
  process.exit(report.overallPassed ? 0 : 1);
}

main().catch((err) => {
  console.error('Fatal error:', err);
  process.exit(2);
});
