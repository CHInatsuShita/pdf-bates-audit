import crypto from 'node:crypto';
import path from 'node:path';
import { parsePdfStructure } from './pdfParser.mjs';

const EXCLUDED_AUTO_PREFIXES = new Set([
  'SHA-',
  'SHA_',
  'MD-',
  'MD_',
  'AES-',
  'AES_',
  'RSA-',
  'TLS-',
  'SSL-',
  'ISO-',
  'ISO_',
  'UTF-',
  'RFC-',
  'PDF-',
  'HTTP-',
  'FIPS-',
  'ANSI-',
  'IEEE-',
  'NIST-',
  'ISBN-',
  'ISSN-',
  'PAGE-',
  'PG-',
  'FIG-',
  'TABLE-',
  'SEC-',
  'ITEM-',
  'PART-',
  'VOL-',
]);

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function sha256Hex(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

export function formatBatesLabel(prefix, num, padWidth) {
  const safePad = Math.max(1, padWidth || 4);
  return `${prefix}${String(num).padStart(safePad, '0')}`;
}

/**
 * Classifies whether a page is a Table of Contents, an Exhibit Slip Sheet, or an Exhibit Content page.
 */
function classifyPageRole(page) {
  const text = page.text || '';
  const internalLinks = page.links.filter((l) => l.kind === 'internal' || l.kind === 'named-dest');

  if (
    /\b(?:TABLE\s+OF\s+CONTENTS|INDEX\s+OF\s+EXHIBITS|EXHIBIT\s+INDEX)\b/i.test(text) ||
    (page.pageNumber <= 5 && internalLinks.length >= 2)
  ) {
    return 'toc';
  }

  if (
    /\b(?:EVIDENTIARY\s+EXHIBIT\s+SLIP\s+SHEET|EXHIBIT\s+SLIP\s+SHEET|EXHIBIT\s+DIVIDER|EXHIBIT\s+TAB)\b/i.test(
      text,
    ) ||
    (text.length < 700 &&
      /\bEXHIBIT\s+[A-Z0-9]+\b/i.test(text) &&
      /\bBates\s+Range\s*:/i.test(text))
  ) {
    return 'slip-sheet';
  }

  return 'exhibit';
}

function isRangeReferenceLine(line, prevLine) {
  if (/\bBates(?:\s+(?:Range|Nos?\.?|Numbers?))?\s*:/i.test(line)) {
    return true;
  }
  if (prevLine && /\bBates(?:\s+(?:Range|Nos?\.?|Numbers?))?\s*:$/i.test(prevLine.trim())) {
    return true;
  }
  return false;
}

/**
 * Extracts Bates token occurrences from a page's lines for a given regex,
 * flagging tokens that appear inside range summaries (e.g. `PLTF-0001 - PLTF-0005` or `Bates Range:`).
 */
function extractMatchesFromPage(page, tokenRegexFactory, role) {
  const standalone = [];
  const references = [];
  const lines = page.lines || [];

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx += 1) {
    const line = lines[lineIdx];
    const prevLine = lineIdx > 0 ? lines[lineIdx - 1] : '';
    const lineIsBatesMeta = isRangeReferenceLine(line, prevLine);

    const re = tokenRegexFactory();
    const lineMatches = [];
    let m;
    while ((m = re.exec(line)) !== null) {
      const prefix = m[1];
      const rawDigits = m[2];
      const num = Number.parseInt(rawDigits, 10);
      if (!Number.isSafeInteger(num)) continue;
      lineMatches.push({
        label: `${prefix}${rawDigits}`,
        prefix,
        rawDigits,
        number: num,
        padWidth: rawDigits.length,
        start: m.index,
        end: m.index + m[0].length,
        lineIndex: lineIdx,
      });
    }

    if (lineMatches.length === 0) continue;

    // Identify pairs connected by a range separator (e.g. "PLTF-0001 - PLTF-0004", "PLTF-0001 to PLTF-0004")
    const rangeMemberIdx = new Set();
    for (let k = 0; k + 1 < lineMatches.length; k += 1) {
      const cur = lineMatches[k];
      const nxt = lineMatches[k + 1];
      if (cur.prefix === nxt.prefix) {
        const between = line.slice(cur.end, nxt.start);
        if (/^\s*(?:-|–|—|to|through|thru)\s*$/i.test(between)) {
          rangeMemberIdx.add(k);
          rangeMemberIdx.add(k + 1);
        }
      }
    }

    for (let k = 0; k < lineMatches.length; k += 1) {
      const tok = lineMatches[k];
      const isRef = lineIsBatesMeta || rangeMemberIdx.has(k);
      if (isRef || role === 'toc') {
        references.push(tok);
      } else {
        standalone.push(tok);
      }
    }
  }

  return { standalone, references };
}

/**
 * Auto-detects the dominant Bates prefix across the PDF when `--prefix` is omitted.
 */
function autoDetectPrefix(pagesWithRoles) {
  const delimFactory = () =>
    /(?<![A-Za-z0-9-])([A-Z][A-Z0-9]{1,15}(?:[-_][A-Z0-9]{1,8})?[-_])(\d{3,9})(?![A-Za-z0-9-])/g;
  const compactFactory = () =>
    /(?<![A-Za-z0-9-])([A-Z]{2,12})(0\d{2,8})(?![A-Za-z0-9-])/g;

  const scoreCandidates = (regexFactory) => {
    const stats = new Map();

    for (const { page, role } of pagesWithRoles) {
      const { standalone, references } = extractMatchesFromPage(page, regexFactory, role);
      const seenOnPage = new Set();

      for (const tok of standalone) {
        if (EXCLUDED_AUTO_PREFIXES.has(tok.prefix.toUpperCase())) continue;
        let s = stats.get(tok.prefix);
        if (!s) {
          s = {
            prefix: tok.prefix,
            standalonePages: new Set(),
            referencePages: new Set(),
            uniqueNumbers: new Set(),
            zeroPaddedHits: 0,
            orderedNums: [],
            firstPage: page.pageNumber,
          };
          stats.set(tok.prefix, s);
        }
        s.standalonePages.add(page.pageNumber);
        s.uniqueNumbers.add(tok.number);
        if (tok.rawDigits.startsWith('0')) s.zeroPaddedHits += 1;
        if (!seenOnPage.has(tok.prefix)) {
          seenOnPage.add(tok.prefix);
          s.orderedNums.push(tok.number);
        }
      }

      for (const tok of references) {
        if (EXCLUDED_AUTO_PREFIXES.has(tok.prefix.toUpperCase())) continue;
        let s = stats.get(tok.prefix);
        if (!s) {
          s = {
            prefix: tok.prefix,
            standalonePages: new Set(),
            referencePages: new Set(),
            uniqueNumbers: new Set(),
            zeroPaddedHits: 0,
            orderedNums: [],
            firstPage: page.pageNumber,
          };
          stats.set(tok.prefix, s);
        }
        s.referencePages.add(page.pageNumber);
      }
    }

    let best = null;
    for (const s of stats.values()) {
      if (s.standalonePages.size === 0) continue;
      let sequentialSteps = 0;
      for (let i = 1; i < s.orderedNums.length; i += 1) {
        if (s.orderedNums[i] === s.orderedNums[i - 1] + 1) {
          sequentialSteps += 1;
        }
      }
      const score =
        s.standalonePages.size * 10 +
        s.uniqueNumbers.size * 5 +
        sequentialSteps * 15 +
        (s.zeroPaddedHits > 0 ? 8 : 0) +
        (s.referencePages.size > 0 ? 4 : 0);

      if (
        !best ||
        score > best.score ||
        (score === best.score && s.standalonePages.size > best.standalonePages) ||
        (score === best.score &&
          s.standalonePages.size === best.standalonePages &&
          s.firstPage < best.firstPage)
      ) {
        best = {
          prefix: s.prefix,
          score,
          standalonePages: s.standalonePages.size,
          firstPage: s.firstPage,
        };
      }
    }
    return best ? best.prefix : null;
  };

  return scoreCandidates(delimFactory) ?? scoreCandidates(compactFactory);
}

function buildPrefixRegexFactory(prefix, ignoreCase = false) {
  const escaped = escapeRegExp(prefix);
  const flags = ignoreCase ? 'gi' : 'g';
  return () => new RegExp(`(?<![A-Za-z0-9-])(${escaped})(\\d{1,10})(?![A-Za-z0-9-])`, flags);
}

/**
 * Audits a compiled court PDF exhibit binder directly from raw PDF bytes (zero dependencies).
 *
 * @param {Uint8Array | Buffer} pdfBytes
 * @param {object} [options]
 * @param {string} [options.fileName]
 * @param {string | null} [options.prefix] - Explicit Bates prefix (e.g. "PLTF-"); auto-detected if omitted
 * @param {boolean} [options.ignoreCase] - Case-insensitive prefix matching
 * @param {number | null} [options.expectedStart] - Expected starting Bates number (e.g. 1)
 * @param {boolean} [options.strictAllPages] - Require Bates stamps on Cover/TOC and Slip Sheets too
 * @param {boolean} [options.failOnMetadata] - Fail audit if any /Info or XMP metadata leaks survive
 * @param {boolean} [options.requireTocLinks] - Fail audit if 0 internal clickable /Link annotations exist
 * @param {boolean} [options.requireOutlines] - Fail audit if 0 /Outlines bookmarks exist
 * @param {number} [options.minLinks] - Minimum required internal /Link annotations
 * @param {number} [options.minOutlines] - Minimum required /Outlines bookmarks
 */
export function auditPdfBinder(pdfBytes, options = {}) {
  const {
    fileName = 'binder.pdf',
    prefix = null,
    ignoreCase = false,
    expectedStart = null,
    strictAllPages = false,
    failOnMetadata = false,
    requireTocLinks = false,
    requireOutlines = false,
    minLinks = 0,
    minOutlines = 0,
  } = options;

  const buf = Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes);
  const sha256 = sha256Hex(buf);
  const parsed = parsePdfStructure(buf);

  const pagesWithRoles = parsed.pages.map((page) => ({
    page,
    role: classifyPageRole(page),
  }));

  // Resolve target Bates prefix (explicit or auto-detected)
  let resolvedPrefix = prefix;
  let prefixSource = prefix ? 'explicit' : 'auto-detected';

  if (resolvedPrefix) {
    // If user passed alphanumeric prefix like "PLTF" without delimiter and exact match yields 0,
    // gracefully check "PLTF-" or "PLTF_" if present.
    const exactFactory = buildPrefixRegexFactory(resolvedPrefix, ignoreCase);
    const exactHits = pagesWithRoles.reduce(
      (sum, { page, role }) => sum + extractMatchesFromPage(page, exactFactory, role).standalone.length,
      0,
    );
    if (exactHits === 0 && /[A-Za-z0-9]$/.test(resolvedPrefix)) {
      for (const sep of ['-', '_']) {
        const altPrefix = `${resolvedPrefix}${sep}`;
        const altFactory = buildPrefixRegexFactory(altPrefix, ignoreCase);
        const altHits = pagesWithRoles.reduce(
          (sum, { page, role }) => sum + extractMatchesFromPage(page, altFactory, role).standalone.length,
          0,
        );
        if (altHits > 0) {
          resolvedPrefix = altPrefix;
          break;
        }
      }
    }
  } else {
    resolvedPrefix = autoDetectPrefix(pagesWithRoles);
  }

  const tokenFactory = resolvedPrefix
    ? buildPrefixRegexFactory(resolvedPrefix, ignoreCase)
    : null;

  // First pass: extract per-page raw candidates keeping each page's true role
  const prelim = pagesWithRoles.map(({ page, role }) => {
    const extracted = tokenFactory
      ? extractMatchesFromPage(page, tokenFactory, role === 'toc' ? 'exhibit' : role)
      : { standalone: [], references: [] };
    return { page, role, extracted };
  });

  // Track Bates numbers confirmed on actual exhibit content pages so single-page TOC rows
  // (e.g. "Exhibit C | ... | PLTF-0005") are never mistaken for the Cover/TOC page's own stamp.
  const exhibitStampedNumbers = new Set();
  for (const item of prelim) {
    if (item.role === 'exhibit') {
      for (const tok of item.extracted.standalone) {
        exhibitStampedNumbers.add(tok.number);
      }
    }
  }
  const minExhibitNumber =
    exhibitStampedNumbers.size > 0 ? Math.min(...exhibitStampedNumbers) : null;

  // Extract per-page Bates stamps
  const pageReports = [];
  const stampedSequence = [];
  const unstampedPages = [];
  const multipleStampsPages = [];
  let tocPageCount = 0;
  let slipSheetCount = 0;
  let exhibitPageCount = 0;

  for (const { page, role, extracted } of prelim) {
    if (role === 'toc') tocPageCount += 1;
    else if (role === 'slip-sheet') slipSheetCount += 1;
    else exhibitPageCount += 1;

    let standaloneTokens = extracted.standalone;
    let referenceTokens = extracted.references;

    if (role === 'toc') {
      // On a TOC page, any token appearing on an exhibit page or inside a TOC exhibit row
      // is an index reference, not this cover page's own Bates stamp.
      const tocOwnStamps = [];
      const tocRefs = [...referenceTokens];
      for (const tok of standaloneTokens) {
        const line = page.lines[tok.lineIndex] || '';
        const looksLikeTocEntryRow =
          /\bExhibit\s+[A-Z0-9]+\b/i.test(line) || line.includes('|');
        const matchesExhibitPage = exhibitStampedNumbers.has(tok.number);
        const precedesExhibits = minExhibitNumber === null || tok.number < minExhibitNumber;

        if (!looksLikeTocEntryRow && !matchesExhibitPage && precedesExhibits) {
          tocOwnStamps.push(tok);
        } else {
          tocRefs.push(tok);
        }
      }
      standaloneTokens = tocOwnStamps;
      referenceTokens = tocRefs;
    }

    // Deduplicate identical Bates numbers repeated on the same page (e.g. header + footer stamp)
    const uniqueByNumber = new Map();
    for (const tok of standaloneTokens) {
      if (!uniqueByNumber.has(tok.number)) {
        uniqueByNumber.set(tok.number, tok);
      }
    }
    const pageStamps = [...uniqueByNumber.values()];

    const requiresStamp = strictAllPages || role === 'exhibit';

    if (pageStamps.length === 0) {
      if (requiresStamp) {
        unstampedPages.push(page.pageNumber);
      }
    } else if (pageStamps.length === 1) {
      stampedSequence.push({
        pageNumber: page.pageNumber,
        label: pageStamps[0].label,
        number: pageStamps[0].number,
        rawDigits: pageStamps[0].rawDigits,
        padWidth: pageStamps[0].padWidth,
      });
    } else {
      multipleStampsPages.push({
        pageNumber: page.pageNumber,
        stamps: pageStamps.map((s) => s.label),
      });
      // Use the last stamp drawn on the page (typically the newly stamped overlay) for sequence tracking
      const primary = pageStamps[pageStamps.length - 1];
      stampedSequence.push({
        pageNumber: page.pageNumber,
        label: primary.label,
        number: primary.number,
        rawDigits: primary.rawDigits,
        padWidth: primary.padWidth,
      });
    }

    pageReports.push({
      pageNumber: page.pageNumber,
      role,
      batesStamps: pageStamps.map((s) => s.label),
      referenceMentions: [...new Set(referenceTokens.map((r) => r.label))],
      linkCount: page.links.length,
    });
  }

  // Analyze Bates continuity: duplicates, gaps, out-of-order regressions, padding, expectedStart
  const numberToPages = new Map();
  const padWidthCounts = new Map();
  let minNumber = null;
  let maxNumber = null;

  for (const item of stampedSequence) {
    if (!numberToPages.has(item.number)) {
      numberToPages.set(item.number, { label: item.label, pages: [] });
    }
    numberToPages.get(item.number).pages.push(item.pageNumber);

    if (item.rawDigits.startsWith('0') || item.padWidth >= 3) {
      padWidthCounts.set(item.padWidth, (padWidthCounts.get(item.padWidth) || 0) + 1);
    }

    if (minNumber === null || item.number < minNumber) minNumber = item.number;
    if (maxNumber === null || item.number > maxNumber) maxNumber = item.number;
  }

  let dominantPadWidth = stampedSequence[0]?.padWidth ?? 4;
  let bestPadCount = -1;
  for (const [width, count] of padWidthCounts.entries()) {
    if (count > bestPadCount) {
      bestPadCount = count;
      dominantPadWidth = width;
    }
  }

  const duplicates = [];
  for (const [num, info] of numberToPages.entries()) {
    if (info.pages.length > 1) {
      duplicates.push({
        bates: info.label,
        number: num,
        pages: info.pages,
      });
    }
  }

  const outOfOrder = [];
  for (let i = 1; i < stampedSequence.length; i += 1) {
    const prev = stampedSequence[i - 1];
    const curr = stampedSequence[i];
    if (curr.number < prev.number) {
      outOfOrder.push({
        pageNumber: curr.pageNumber,
        label: curr.label,
        previousPage: prev.pageNumber,
        previousLabel: prev.label,
      });
    }
  }

  // Compute missing Bates ranges cleanly (grouped so huge jumps never explode memory)
  const gaps = [];
  let totalMissingCount = 0;
  if (stampedSequence.length > 0 && resolvedPrefix) {
    const sortedUnique = [...numberToPages.keys()].sort((a, b) => a - b);
    const rangeStart = expectedStart !== null ? Math.min(expectedStart, sortedUnique[0]) : sortedUnique[0];

    if (expectedStart !== null && sortedUnique[0] > expectedStart) {
      const fromNum = expectedStart;
      const toNum = sortedUnique[0] - 1;
      const count = toNum - fromNum + 1;
      totalMissingCount += count;
      gaps.push({
        fromNumber: fromNum,
        toNumber: toNum,
        fromLabel: formatBatesLabel(resolvedPrefix, fromNum, dominantPadWidth),
        toLabel: formatBatesLabel(resolvedPrefix, toNum, dominantPadWidth),
        count,
        reason: 'missing-leading-range',
      });
    }

    for (let i = 0; i + 1 < sortedUnique.length; i += 1) {
      const a = sortedUnique[i];
      const b = sortedUnique[i + 1];
      if (b > a + 1) {
        const fromNum = a + 1;
        const toNum = b - 1;
        const count = toNum - fromNum + 1;
        totalMissingCount += count;
        gaps.push({
          fromNumber: fromNum,
          toNumber: toNum,
          fromLabel: formatBatesLabel(resolvedPrefix, fromNum, dominantPadWidth),
          toLabel: formatBatesLabel(resolvedPrefix, toNum, dominantPadWidth),
          count,
          afterPage: numberToPages.get(a).pages[0],
          beforePage: numberToPages.get(b).pages[0],
          reason: 'sequence-gap',
        });
      }
    }
    void rangeStart;
  }

  const paddingMismatches = [];
  if (stampedSequence.length > 1) {
    for (const item of stampedSequence) {
      // Allow natural digit overflow (e.g. 9999 -> 10000 with no leading zeros)
      const isNaturalOverflow =
        item.padWidth > dominantPadWidth && !item.rawDigits.startsWith('0');
      if (item.padWidth !== dominantPadWidth && !isNaturalOverflow) {
        paddingMismatches.push({
          pageNumber: item.pageNumber,
          label: item.label,
          actualWidth: item.padWidth,
          expectedWidth: dominantPadWidth,
        });
      }
    }
  }

  let startMismatch = null;
  if (expectedStart !== null && stampedSequence.length > 0 && stampedSequence[0].number !== expectedStart) {
    startMismatch = {
      expectedStart,
      expectedLabel: resolvedPrefix
        ? formatBatesLabel(resolvedPrefix, expectedStart, dominantPadWidth)
        : String(expectedStart),
      actualFirstNumber: stampedSequence[0].number,
      actualFirstLabel: stampedSequence[0].label,
      firstStampedPage: stampedSequence[0].pageNumber,
    };
  }

  const batesPassed =
    stampedSequence.length > 0 &&
    gaps.length === 0 &&
    duplicates.length === 0 &&
    outOfOrder.length === 0 &&
    unstampedPages.length === 0 &&
    multipleStampsPages.length === 0 &&
    paddingMismatches.length === 0 &&
    startMismatch === null;

  const firstBates = stampedSequence[0]?.label ?? null;
  const lastBates = stampedSequence[stampedSequence.length - 1]?.label ?? null;
  const batesRange =
    firstBates && lastBates
      ? firstBates === lastBates
        ? firstBates
        : `${firstBates} - ${lastBates}`
      : null;

  const batesIssuesSummary = [];
  if (stampedSequence.length === 0) {
    batesIssuesSummary.push(
      prefix
        ? `0 Bates stamps matching prefix "${prefix}" found`
        : '0 sequential Bates stamps detected',
    );
  }
  if (totalMissingCount > 0) {
    batesIssuesSummary.push(`${totalMissingCount} missing Bates number(s) across ${gaps.length} gap(s)`);
  }
  if (duplicates.length > 0) {
    batesIssuesSummary.push(`${duplicates.length} duplicate Bates stamp(s)`);
  }
  if (outOfOrder.length > 0) {
    batesIssuesSummary.push(`${outOfOrder.length} out-of-order stamp(s)`);
  }
  if (unstampedPages.length > 0) {
    batesIssuesSummary.push(`${unstampedPages.length} unstamped exhibit page(s)`);
  }
  if (multipleStampsPages.length > 0) {
    batesIssuesSummary.push(`${multipleStampsPages.length} double-stamped page(s)`);
  }
  if (paddingMismatches.length > 0) {
    batesIssuesSummary.push(`${paddingMismatches.length} inconsistent zero-padding stamp(s)`);
  }
  if (startMismatch) {
    batesIssuesSummary.push(
      `starts at ${startMismatch.actualFirstLabel} instead of expected ${startMismatch.expectedLabel}`,
    );
  }

  // Analyze clickable /Link TOC annotations
  const internalLinks = parsed.links.filter((l) => l.kind === 'internal' || l.kind === 'named-dest');
  const externalLinks = parsed.links.filter((l) => l.kind === 'uri' || l.kind === 'other');
  const brokenLinks = parsed.links.filter((l) => !l.valid);
  const tocPageNums = new Set(
    pagesWithRoles.filter((p) => p.role === 'toc').map((p) => p.page.pageNumber),
  );
  const tocPageLinks = internalLinks.filter(
    (l) => tocPageNums.has(l.sourcePage) || l.sourcePage === 1,
  );

  const effectiveMinLinks = Math.max(minLinks || 0, requireTocLinks ? 1 : 0);
  const linksPassed = brokenLinks.length === 0 && internalLinks.length >= effectiveMinLinks;

  // Analyze /Outlines bookmarks
  const effectiveMinOutlines = Math.max(minOutlines || 0, requireOutlines ? 1 : 0);
  const outlinesPassed =
    parsed.outlines.brokenCount === 0 && parsed.outlines.count >= effectiveMinOutlines;

  // Analyze /Info & XMP metadata leaks
  const leakedCount =
    parsed.metadata.infoFields.length + (parsed.metadata.hasXmpStream ? 1 : 0);
  const metadataPassed = failOnMetadata ? leakedCount === 0 : true;
  const metadataStatus =
    leakedCount === 0 ? 'pass' : failOnMetadata ? 'fail' : 'warn';

  const checks = [
    {
      id: 'bates-continuity',
      name: 'Check 1 — Sequential Bates Continuity',
      status: batesPassed ? 'pass' : 'fail',
      passed: batesPassed,
      summary: batesPassed
        ? `Gap-free & duplicate-free sequence ${batesRange} across ${stampedSequence.length} stamped page(s) (prefix "${resolvedPrefix}", ${tocPageCount} TOC / ${slipSheetCount} slip sheet(s) skipped).`
        : batesIssuesSummary.join('; '),
      details: {
        prefix: resolvedPrefix,
        prefixSource,
        batesRange,
        firstBates,
        lastBates,
        stampedPageCount: stampedSequence.length,
        tocPageCount,
        slipSheetCount,
        exhibitPageCount,
        dominantPadWidth,
        gaps,
        totalMissingCount,
        duplicates,
        outOfOrder,
        unstampedPages,
        multipleStampsPages,
        paddingMismatches,
        startMismatch,
      },
    },
    {
      id: 'toc-links',
      name: 'Check 2 — Clickable PDF /Link TOC Annotations',
      status: linksPassed ? 'pass' : 'fail',
      passed: linksPassed,
      summary:
        brokenLinks.length > 0
          ? `${brokenLinks.length} broken internal /Link annotation(s) detected out of ${parsed.links.length} total.`
          : internalLinks.length < effectiveMinLinks
            ? `Only ${internalLinks.length} internal /Link annotation(s) found (required >= ${effectiveMinLinks}).`
            : `${parsed.links.length} /Link annotation(s) found (${internalLinks.length} internal, ${tocPageLinks.length} on TOC/cover, ${externalLinks.length} external, 0 broken).`,
      details: {
        total: parsed.links.length,
        internal: internalLinks.length,
        external: externalLinks.length,
        tocPageLinks: tocPageLinks.length,
        brokenCount: brokenLinks.length,
        brokenLinks,
      },
    },
    {
      id: 'outlines-bookmarks',
      name: 'Check 3 — PDF /Outlines Bookmarks',
      status: outlinesPassed ? 'pass' : 'fail',
      passed: outlinesPassed,
      summary:
        parsed.outlines.brokenCount > 0
          ? `${parsed.outlines.brokenCount} broken bookmark destination(s) out of ${parsed.outlines.count} /Outlines entry(ies).`
          : parsed.outlines.count < effectiveMinOutlines
            ? `Only ${parsed.outlines.count} /Outlines bookmark(s) found (required >= ${effectiveMinOutlines}).`
            : `${parsed.outlines.count} /Outlines bookmark(s) found (${parsed.outlines.topLevelCount} top-level${parsed.outlines.pageModeOpensOutlines ? ', PageMode=/UseOutlines' : ''}).`,
      details: parsed.outlines,
    },
    {
      id: 'metadata-xmp',
      name: 'Check 4 — Hidden /Info & XMP /Metadata Audit',
      status: metadataStatus,
      passed: metadataPassed,
      summary:
        leakedCount === 0
          ? 'Clean — 0 /Info dictionary entries and 0 XMP /Metadata streams found.'
          : `${parsed.metadata.infoFields.length} /Info field(s)${
              parsed.metadata.hasXmpStream
                ? ` + ${parsed.metadata.xmpStreamCount} surviving XMP /Metadata stream(s)`
                : ''
            } detected${failOnMetadata ? ' (--fail-on-metadata)' : ' (warning — pass --fail-on-metadata to fail CI)'}.`,
      details: {
        failOnMetadata,
        leakedCount,
        infoFields: parsed.metadata.infoFields,
        hasXmpStream: parsed.metadata.hasXmpStream,
        xmpStreamCount: parsed.metadata.xmpStreamCount,
        xmpFields: parsed.metadata.xmpFields,
      },
    },
  ];

  const overallPassed = checks.every((c) => c.passed);

  return {
    tool: 'pdf-bates-audit',
    version: '1.0.0',
    fileName: path.basename(fileName),
    sha256,
    byteLength: buf.byteLength,
    pdfVersion: parsed.pdfVersion,
    pageCount: parsed.pageCount,
    overallPassed,
    bates: checks[0].details,
    links: checks[1].details,
    outlines: checks[2].details,
    metadata: checks[3].details,
    checks,
    pages: pageReports,
  };
}
