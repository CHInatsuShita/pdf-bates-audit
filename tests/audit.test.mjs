import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  auditPdfBinder,
  buildCleanDemoBinderPdf,
  buildDemoDefectiveBinderPdf,
  buildSyntheticBinderPdf,
} from '../src/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_PATH = path.resolve(__dirname, '../bin/pdf-bates-audit.mjs');

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      env: { ...process.env, NO_COLOR: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: err.status ?? 2,
      stdout: err.stdout ? String(err.stdout) : '',
      stderr: err.stderr ? String(err.stderr) : '',
    };
  }
}

test('passes a clean court exhibit binder with TOC links, slip sheets, outlines, and scrubbed metadata', () => {
  const pdf = buildCleanDemoBinderPdf();
  const report = auditPdfBinder(pdf, {
    fileName: 'clean-binder.pdf',
    failOnMetadata: true,
    requireTocLinks: true,
    requireOutlines: true,
  });

  assert.equal(report.overallPassed, true);
  assert.equal(report.pageCount, 8);
  assert.equal(report.sha256, crypto.createHash('sha256').update(pdf).digest('hex'));
  assert.equal(report.bates.prefix, 'PLTF-');
  assert.equal(report.bates.batesRange, 'PLTF-0001 - PLTF-0005');
  assert.equal(report.bates.stampedPageCount, 5);
  assert.equal(report.bates.tocPageCount, 1);
  assert.equal(report.bates.slipSheetCount, 2);
  assert.equal(report.bates.gaps.length, 0);
  assert.equal(report.bates.duplicates.length, 0);
  assert.equal(report.bates.unstampedPages.length, 0);
  assert.equal(report.links.total, 3);
  assert.equal(report.links.internal, 3);
  assert.equal(report.links.tocPageLinks, 3);
  assert.equal(report.links.brokenCount, 0);
  assert.equal(report.outlines.count, 4);
  assert.equal(report.outlines.pageModeOpensOutlines, true);
  assert.equal(report.metadata.leakedCount, 0);
  assert.equal(report.metadata.hasXmpStream, false);
});

test('catches Bates gap, duplicate stamp, and leaked /Info + XMP metadata in built-in demo binder', () => {
  const pdf = buildDemoDefectiveBinderPdf();
  const report = auditPdfBinder(pdf, {
    fileName: 'demo-defective.pdf',
    failOnMetadata: true,
  });

  assert.equal(report.overallPassed, false);
  assert.equal(report.checks[0].passed, false);
  assert.equal(report.bates.gaps.length, 1);
  assert.equal(report.bates.gaps[0].fromLabel, 'PLTF-0003');
  assert.equal(report.bates.gaps[0].toLabel, 'PLTF-0003');
  assert.equal(report.bates.gaps[0].count, 1);
  assert.equal(report.bates.duplicates.length, 1);
  assert.equal(report.bates.duplicates[0].bates, 'PLTF-0004');
  assert.deepEqual(report.bates.duplicates[0].pages, [6, 7]);
  assert.equal(report.links.internal, 3);
  assert.equal(report.outlines.count, 4);
  assert.equal(report.checks[3].passed, false);
  assert.equal(report.metadata.infoFields.length, 4);
  assert.equal(report.metadata.hasXmpStream, true);
  assert.ok(report.metadata.xmpFields.some((f) => f.tag === 'dc:creator'));
});

test('auto-detect ignores SHA-256 / ISO-8601 / case numbers and detects custom Bates prefixes', () => {
  const pdf = buildSyntheticBinderPdf({
    pages: [
      { lines: ['Case No. 1:26-cv-04182-JSR', 'SHA-256 Digest', 'ISO-8601 Date', 'ACME_0001'] },
      { lines: ['AES-256 Encrypted Archive', 'UTF-16 Header', 'ACME_0002'] },
      { lines: ['RFC-9110 Reference', 'ACME_0003'] },
    ],
  });

  const autoReport = auditPdfBinder(pdf);
  assert.equal(autoReport.overallPassed, true);
  assert.equal(autoReport.bates.prefix, 'ACME_');
  assert.equal(autoReport.bates.batesRange, 'ACME_0001 - ACME_0003');

  // Explicit shorthand prefix without separator ("ACME") still resolves ACME_
  const shortPrefix = auditPdfBinder(pdf, { prefix: 'ACME' });
  assert.equal(shortPrefix.overallPassed, true);
  assert.equal(shortPrefix.bates.prefix, 'ACME_');

  // Wrong explicit prefix must fail
  const wrongPrefix = auditPdfBinder(pdf, { prefix: 'DEF-' });
  assert.equal(wrongPrefix.overallPassed, false);
  assert.equal(wrongPrefix.bates.stampedPageCount, 0);
});

test('detects multi-number gaps, start mismatch, out-of-order stamps, and padding inconsistency', () => {
  const gapAndStartPdf = buildSyntheticBinderPdf({
    pages: [
      { lines: ['Page body A', 'DEF-0002'] },
      { lines: ['Page body B', 'DEF-0006'] },
    ],
  });

  const r1 = auditPdfBinder(gapAndStartPdf, { prefix: 'DEF-', expectedStart: 1 });
  assert.equal(r1.overallPassed, false);
  assert.equal(r1.bates.startMismatch.expectedLabel, 'DEF-0001');
  assert.equal(r1.bates.startMismatch.actualFirstLabel, 'DEF-0002');
  assert.equal(r1.bates.gaps.length, 2);
  assert.equal(r1.bates.gaps[0].fromLabel, 'DEF-0001');
  assert.equal(r1.bates.gaps[1].fromLabel, 'DEF-0003');
  assert.equal(r1.bates.gaps[1].toLabel, 'DEF-0005');
  assert.equal(r1.bates.gaps[1].count, 3);

  const outOfOrderPdf = buildSyntheticBinderPdf({
    pages: [
      { lines: ['Page 1', 'EXH-0001'] },
      { lines: ['Page 2', 'EXH-0003'] },
      { lines: ['Page 3', 'EXH-0002'] },
    ],
  });
  const r2 = auditPdfBinder(outOfOrderPdf);
  assert.equal(r2.overallPassed, false);
  assert.equal(r2.bates.outOfOrder.length, 1);
  assert.equal(r2.bates.outOfOrder[0].label, 'EXH-0002');
  assert.equal(r2.bates.outOfOrder[0].previousLabel, 'EXH-0003');

  const padMismatchPdf = buildSyntheticBinderPdf({
    pages: [
      { lines: ['Page 1', 'EXH-0001'] },
      { lines: ['Page 2', 'EXH-002'] },
      { lines: ['Page 3', 'EXH-0003'] },
    ],
  });
  const r3 = auditPdfBinder(padMismatchPdf);
  assert.equal(r3.overallPassed, false);
  assert.equal(r3.bates.paddingMismatches.length, 1);
  assert.equal(r3.bates.paddingMismatches[0].label, 'EXH-002');

  // Natural rollover from 9999 -> 10000 is NOT a padding error
  const rolloverPdf = buildSyntheticBinderPdf({
    pages: [
      { lines: ['Page 1', 'EXH-9999'] },
      { lines: ['Page 2', 'EXH-10000'] },
    ],
  });
  const r4 = auditPdfBinder(rolloverPdf);
  assert.equal(r4.overallPassed, true);
  assert.equal(r4.bates.paddingMismatches.length, 0);
});

test('deduplicates repeated same-page header+footer stamps but catches double-stamped conflicting pages and unstamped pages', () => {
  const headerFooterPdf = buildSyntheticBinderPdf({
    pages: [
      { lines: ['PLTF-0001', 'Exhibit body text', 'PLTF-0001'] },
      { lines: ['PLTF-0002', 'Exhibit body text', 'PLTF-0002'] },
    ],
  });
  const ok = auditPdfBinder(headerFooterPdf);
  assert.equal(ok.overallPassed, true);
  assert.equal(ok.bates.duplicates.length, 0);
  assert.equal(ok.bates.multipleStampsPages.length, 0);

  const defectivePdf = buildSyntheticBinderPdf({
    pages: [
      { lines: ['Exhibit p1', 'PLTF-0001'] },
      { lines: ['Exhibit p2 forgot stamp completely'] },
      { lines: ['Exhibit p3 double stamped', 'PLTF-0002', 'PLTF-0003'] },
    ],
  });
  const bad = auditPdfBinder(defectivePdf);
  assert.equal(bad.overallPassed, false);
  assert.deepEqual(bad.bates.unstampedPages, [2]);
  assert.equal(bad.bates.multipleStampsPages.length, 1);
  assert.deepEqual(bad.bates.multipleStampsPages[0].stamps, ['PLTF-0002', 'PLTF-0003']);
});

test('extracts Bates stamps from Form XObjects, FreeText annotations, and multi-stream /Contents arrays', () => {
  const pdf = buildSyntheticBinderPdf({
    pages: [
      {
        streams: [
          'BT /F1 12 Tf 56 720 Td (Original Scanned Exhibit Page 1) Tj ET',
          'BT /F1 10 Tf 480 20 Td <504C54462D30303031> Tj ET',
        ],
      },
      {
        lines: ['Adobe Acrobat Form XObject Bates Page 2'],
        formXObjectLines: ['PLTF-0002'],
      },
      {
        lines: ['Annotation-stamped Bates Page 3'],
        freeTextStamp: 'PLTF-0003',
      },
    ],
  });

  const report = auditPdfBinder(pdf);
  assert.equal(report.overallPassed, true);
  assert.equal(report.bates.batesRange, 'PLTF-0001 - PLTF-0003');
  assert.equal(report.bates.stampedPageCount, 3);
});

test('audits /Link annotations (GoTo, URI, broken refs) and nested /Outlines bookmarks', () => {
  const pdf = buildSyntheticBinderPdf({
    pages: [
      { lines: ['TABLE OF CONTENTS', 'Exhibit A  PLTF-0001'] },
      { lines: ['Exhibit A Content', 'PLTF-0001'] },
    ],
    links: [
      { sourcePage: 1, targetPage: 2, useGoToAction: true },
      { sourcePage: 1, uri: 'https://exhibitpack-6un.pages.dev' },
      { sourcePage: 1, brokenRef: '999 0 R' },
    ],
    outlines: [
      {
        title: 'Part I — Exhibits',
        targetPage: 1,
        children: [
          { title: 'Exhibit A', targetPage: 2 },
          { title: 'Dangling Bookmark', brokenRef: '888 0 R' },
        ],
      },
    ],
  });

  const report = auditPdfBinder(pdf);
  assert.equal(report.overallPassed, false);
  assert.equal(report.links.total, 3);
  assert.equal(report.links.internal, 2);
  assert.equal(report.links.external, 1);
  assert.equal(report.links.brokenCount, 1);
  assert.equal(report.checks[1].passed, false);
  assert.equal(report.outlines.count, 3);
  assert.equal(report.outlines.topLevelCount, 1);
  assert.equal(report.outlines.brokenCount, 1);
  assert.equal(report.checks[2].passed, false);
});

test('enforces --strict-all-pages, --require-toc-links, --require-outlines, and ObjStm /Info metadata audit', () => {
  const cleanBinder = buildCleanDemoBinderPdf();
  // With strictAllPages, TOC (p1) and slip sheets (p2, p5) without stamps are flagged
  const strictReport = auditPdfBinder(cleanBinder, { strictAllPages: true });
  assert.equal(strictReport.overallPassed, false);
  assert.deepEqual(strictReport.bates.unstampedPages, [1, 2, 5]);

  // PDF with /Info compressed inside a Flate /Type /ObjStm and no links/outlines
  const objStmPdf = buildSyntheticBinderPdf({
    pages: [{ lines: ['Single Stamped Page', 'PLTF-0001'] }],
    info: { Author: 'Hidden Counsel', Producer: 'ObjStm Writer' },
    useObjStmForInfo: true,
  });

  // Default (failOnMetadata: false) -> warns on metadata but passes Bates continuity
  const warnOnly = auditPdfBinder(objStmPdf);
  assert.equal(warnOnly.overallPassed, true);
  assert.equal(warnOnly.checks[3].status, 'warn');
  assert.equal(warnOnly.metadata.infoFields.length, 2);
  assert.equal(warnOnly.metadata.infoFields[0].value, 'Hidden Counsel');

  // With failOnMetadata + requireTocLinks + requireOutlines -> all 3 structural/metadata checks fail
  const strictChecks = auditPdfBinder(objStmPdf, {
    failOnMetadata: true,
    requireTocLinks: true,
    requireOutlines: true,
  });
  assert.equal(strictChecks.overallPassed, false);
  assert.equal(strictChecks.checks[1].passed, false);
  assert.equal(strictChecks.checks[2].passed, false);
  assert.equal(strictChecks.checks[3].passed, false);
  assert.equal(strictChecks.checks[3].status, 'fail');
});

test('passes --strict-all-pages when Cover/TOC and Slip Sheets carry their own sequential Bates stamps', () => {
  const stampedAllPdf = buildSyntheticBinderPdf({
    pages: [
      {
        lines: [
          'TABLE OF CONTENTS',
          'Exhibit A | Master Agreement | PLTF-0003 - PLTF-0004',
          'PLTF-0001',
        ],
      },
      {
        lines: [
          'EVIDENTIARY EXHIBIT SLIP SHEET',
          'EXHIBIT A',
          'Bates Range:',
          'PLTF-0003 - PLTF-0004',
          'PLTF-0002',
        ],
      },
      { lines: ['Master Agreement Page 1', 'PLTF-0003'] },
      { lines: ['Master Agreement Page 2', 'PLTF-0004'] },
    ],
    links: [{ sourcePage: 1, targetPage: 2 }],
  });

  const report = auditPdfBinder(stampedAllPdf, { strictAllPages: true, expectedStart: 1 });
  assert.equal(report.overallPassed, true);
  assert.equal(report.bates.batesRange, 'PLTF-0001 - PLTF-0004');
  assert.equal(report.bates.stampedPageCount, 4);
  assert.deepEqual(report.bates.unstampedPages, []);
});

test('decodes subsetted CID font Bates stamps via Flate-compressed /ToUnicode CMap stream', async () => {
  const zlib = await import('node:zlib');
  const cmap = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin begincmap',
    '1 begincodespacerange <0000> <FFFF> endcodespacerange',
    '6 beginbfchar',
    '<0001> <0050>', // P
    '<0002> <004C>', // L
    '<0003> <0054>', // T
    '<0004> <0046>', // F
    '<0005> <002D>', // -
    '<0006> <0030>', // 0
    'endbfchar',
    '1 beginbfrange',
    '<0007> <0008> <0031>', // 1, 2
    'endbfrange',
    'endcmap end end',
  ].join('\n');
  const cmapZ = zlib.deflateSync(Buffer.from(cmap, 'latin1'));
  const page1Stream = zlib.deflateSync(
    Buffer.from('BT /F1 10 Tf 480 20 Td <000100020003000400050006000600060007> Tj ET', 'latin1'),
  );
  const page2Stream = zlib.deflateSync(
    Buffer.from('BT /F1 10 Tf 480 20 Td <000100020003000400050006000600060008> Tj ET', 'latin1'),
  );

  const rawPdf = Buffer.concat([
    Buffer.from('%PDF-1.4\n', 'latin1'),
    Buffer.from('1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n', 'latin1'),
    Buffer.from('2 0 obj\n<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>\nendobj\n', 'latin1'),
    Buffer.from(
      '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 7 0 R >>\nendobj\n',
      'latin1',
    ),
    Buffer.from(
      '4 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 5 0 R >> >> /Contents 8 0 R >>\nendobj\n',
      'latin1',
    ),
    Buffer.from(
      '5 0 obj\n<< /Type /Font /Subtype /Type0 /BaseFont /SubsetCourier /ToUnicode 6 0 R >>\nendobj\n',
      'latin1',
    ),
    Buffer.from(`6 0 obj\n<< /Filter /FlateDecode /Length ${cmapZ.length} >>\nstream\n`, 'latin1'),
    cmapZ,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
    Buffer.from(
      `7 0 obj\n<< /Filter /FlateDecode /Length ${page1Stream.length} >>\nstream\n`,
      'latin1',
    ),
    page1Stream,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
    Buffer.from(
      `8 0 obj\n<< /Filter /FlateDecode /Length ${page2Stream.length} >>\nstream\n`,
      'latin1',
    ),
    page2Stream,
    Buffer.from('\nendstream\nendobj\n', 'latin1'),
    Buffer.from('trailer\n<< /Root 1 0 R >>\n%%EOF\n', 'latin1'),
  ]);

  const report = auditPdfBinder(rawPdf);
  assert.equal(report.overallPassed, true);
  assert.equal(report.bates.prefix, 'PLTF-');
  assert.equal(report.bates.batesRange, 'PLTF-0001 - PLTF-0002');
});

test('CLI exit codes (0 pass, 1 findings, 2 usage/file error) and --json output work end-to-end', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'pdf-bates-audit-'));
  try {
    const cleanPath = path.join(tmpDir, 'clean.pdf');
    const metaLeakPath = path.join(tmpDir, 'meta-leak.pdf');
    const notPdfPath = path.join(tmpDir, 'notes.txt');

    await fs.writeFile(cleanPath, buildCleanDemoBinderPdf());
    await fs.writeFile(
      metaLeakPath,
      buildSyntheticBinderPdf({
        pages: [{ lines: ['Body', 'PLTF-0001'] }],
        info: { Author: 'Leaked Author' },
      }),
    );
    await fs.writeFile(notPdfPath, 'This is plain text, not a PDF.');

    // Clean PDF -> exit 0 + valid JSON
    const cleanRes = runCli([cleanPath, '--fail-on-metadata', '--require-toc-links', '--require-outlines', '--json']);
    assert.equal(cleanRes.status, 0);
    const parsed = JSON.parse(cleanRes.stdout);
    assert.equal(parsed.overallPassed, true);
    assert.equal(parsed.bates.batesRange, 'PLTF-0001 - PLTF-0005');
    assert.match(parsed.sha256, /^[0-9a-f]{64}$/);

    // Metadata leak PDF: exit 0 by default, exit 1 with --fail-on-metadata
    const warnRes = runCli([metaLeakPath]);
    assert.equal(warnRes.status, 0);
    assert.match(warnRes.stdout, /! WARN/);

    const failMetaRes = runCli([metaLeakPath, '--fail-on-metadata']);
    assert.equal(failMetaRes.status, 1);
    assert.match(failMetaRes.stdout, /Leaked Author/);

    // Built-in demo: exit 1 normally, exit 0 with --expect-fail
    const demoRes = runCli(['--demo']);
    assert.equal(demoRes.status, 1);
    assert.match(demoRes.stdout, /PLTF-0003/);
    assert.match(demoRes.stdout, /PLTF-0004/);

    const demoExpectFail = runCli(['--demo', '--expect-fail']);
    assert.equal(demoExpectFail.status, 0);

    // Usage / invalid file errors -> exit 2
    assert.equal(runCli([]).status, 2);
    assert.equal(runCli(['--unknown-flag']).status, 2);
    assert.equal(runCli([path.join(tmpDir, 'missing.pdf')]).status, 2);
    assert.equal(runCli([notPdfPath]).status, 2);
    assert.equal(runCli(['--start', 'abc', cleanPath]).status, 2);
    assert.equal(runCli(['--version']).status, 0);
    assert.equal(runCli(['--help']).status, 0);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
