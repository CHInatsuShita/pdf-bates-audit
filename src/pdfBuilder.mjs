import zlib from 'node:zlib';

function escapeLiteralPdf(str) {
  return str.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

function encodeUtf16BeHex(str) {
  let hex = 'FEFF';
  for (let i = 0; i < str.length; i += 1) {
    hex += str.charCodeAt(i).toString(16).toUpperCase().padStart(4, '0');
  }
  return `<${hex}>`;
}

function encodeAsciiHex(str) {
  return `<${Buffer.from(str, 'latin1').toString('hex').toUpperCase()}>`;
}

function buildContentStreamSource(lines, encoding = 'literal') {
  const ops = ['BT', '/F1 11 Tf', '56 740 Td'];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (i > 0) ops.push('0 -18 Td');
    if (encoding === 'hex') {
      ops.push(`${encodeAsciiHex(line)} Tj`);
    } else if (encoding === 'tj-array' && line.length >= 4) {
      const mid = Math.floor(line.length / 2);
      ops.push(`[(${escapeLiteralPdf(line.slice(0, mid))}) -12 (${escapeLiteralPdf(line.slice(mid))})] TJ`);
    } else {
      ops.push(`(${escapeLiteralPdf(line)}) Tj`);
    }
  }
  ops.push('ET');
  return ops.join('\n');
}

/**
 * Zero-dependency synthetic PDF 1.4/1.5 binder builder for `--demo` and unit tests.
 * Produces real Flate-compressed PDFs with valid xref tables, clickable `/Link` annotations,
 * `/Outlines` bookmark trees, `/Info` dictionaries, XMP `/Metadata` streams, Form XObjects,
 * and optional `/ObjStm` compressed object streams.
 *
 * @param {object} spec
 */
export function buildSyntheticBinderPdf(spec = {}) {
  const {
    pages = [],
    links = [], // [{ sourcePage: 1, targetPage: 2 } | { sourcePage: 1, brokenRef: '999 0 R' } | { sourcePage: 1, uri: 'https://...' }]
    outlines = [], // [{ title, targetPage, brokenRef?, children?: [...] }]
    info = null, // { Title?, Author?, Subject?, Creator?, Producer?, ... }
    xmpXml = null, // string
    compressStreams = true,
    useObjStmForInfo = false,
    pageModeUseOutlines = true,
  } = spec;

  const objects = new Map();
  let nextObjNum = 1;
  const alloc = () => nextObjNum++;

  const catalogNum = alloc();
  const pagesNum = alloc();
  const fontNum = alloc();

  // Standard Type1 Helvetica font
  objects.set(
    fontNum,
    Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>', 'latin1'),
  );

  // Reserve page object numbers first so links & outlines can reference exact page refs
  const pageNums = pages.map(() => alloc());

  // Build page content streams and page objects
  const linksBySourcePage = new Map();
  for (const link of links) {
    if (!linksBySourcePage.has(link.sourcePage)) {
      linksBySourcePage.set(link.sourcePage, []);
    }
    linksBySourcePage.get(link.sourcePage).push(link);
  }

  for (let i = 0; i < pages.length; i += 1) {
    const pageSpec = pages[i];
    const pageNum = pageNums[i];
    const pageIndex1 = i + 1;

    // Support single stream OR multiple streams (e.g. copied source stream + appended Bates overlay)
    const streamSources = Array.isArray(pageSpec.streams)
      ? pageSpec.streams
      : [
          buildContentStreamSource(
            pageSpec.lines || [],
            pageSpec.encoding || (i % 2 === 0 ? 'hex' : 'literal'),
          ),
        ];

    const extraResources = [];

    // Optional Form XObject (like Adobe Acrobat Bates stamp XObject)
    if (pageSpec.formXObjectLines && pageSpec.formXObjectLines.length > 0) {
      const formNum = alloc();
      const formSrc = buildContentStreamSource(pageSpec.formXObjectLines, 'literal');
      const formRaw = Buffer.from(formSrc, 'latin1');
      const formPayload = compressStreams ? zlib.deflateSync(formRaw) : formRaw;
      const filterPart = compressStreams ? '/Filter /FlateDecode ' : '';
      objects.set(
        formNum,
        Buffer.concat([
          Buffer.from(
            `<< /Type /XObject /Subtype /Form /BBox [0 0 612 792] /Resources << /Font << /F1 ${fontNum} 0 R >> >> ${filterPart}/Length ${formPayload.length} >>\nstream\n`,
            'latin1',
          ),
          formPayload,
          Buffer.from('\nendstream', 'latin1'),
        ]),
      );
      extraResources.push(`/XObject << /FmBates ${formNum} 0 R >>`);
      streamSources.push('q /FmBates Do Q');
    }

    const contentRefs = [];
    for (const srcText of streamSources) {
      const contentNum = alloc();
      const raw = Buffer.from(srcText, 'latin1');
      const payload = compressStreams ? zlib.deflateSync(raw) : raw;
      const filterPart = compressStreams ? '/Filter /FlateDecode ' : '';
      objects.set(
        contentNum,
        Buffer.concat([
          Buffer.from(`<< ${filterPart}/Length ${payload.length} >>\nstream\n`, 'latin1'),
          payload,
          Buffer.from('\nendstream', 'latin1'),
        ]),
      );
      contentRefs.push(`${contentNum} 0 R`);
    }

    // Build /Annots for this page
    const annotRefs = [];
    const pageLinks = linksBySourcePage.get(pageIndex1) || [];
    for (let li = 0; li < pageLinks.length; li += 1) {
      const link = pageLinks[li];
      const annotNum = alloc();
      let destPart = '';
      if (link.uri) {
        destPart = `/A << /Type /Action /S /URI /URI (${escapeLiteralPdf(link.uri)}) >>`;
      } else if (link.brokenRef) {
        destPart = `/Dest [${link.brokenRef} /Fit]`;
      } else if (link.useGoToAction && link.targetPage) {
        const targetRef = pageNums[link.targetPage - 1];
        destPart = `/A << /Type /Action /S /GoTo /D [${targetRef} 0 R /Fit] >>`;
      } else if (link.targetPage && pageNums[link.targetPage - 1]) {
        const targetRef = pageNums[link.targetPage - 1];
        destPart = `/Dest [${targetRef} 0 R /Fit]`;
      }
      const yTop = 620 - li * 28;
      objects.set(
        annotNum,
        Buffer.from(
          `<< /Type /Annot /Subtype /Link /Rect [46 ${yTop - 22} 566 ${yTop}] /Border [0 0 0] ${destPart} >>`,
          'latin1',
        ),
      );
      annotRefs.push(`${annotNum} 0 R`);
    }

    // Optional FreeText Bates stamp annotation
    if (pageSpec.freeTextStamp) {
      const stampNum = alloc();
      objects.set(
        stampNum,
        Buffer.from(
          `<< /Type /Annot /Subtype /FreeText /Rect [480 16 584 34] /Contents (${escapeLiteralPdf(pageSpec.freeTextStamp)}) >>`,
          'latin1',
        ),
      );
      annotRefs.push(`${stampNum} 0 R`);
    }

    const contentsField =
      contentRefs.length === 1 ? contentRefs[0] : `[${contentRefs.join(' ')}]`;
    const annotsField = annotRefs.length > 0 ? ` /Annots [${annotRefs.join(' ')}]` : '';
    const extraResField = extraResources.length > 0 ? ` ${extraResources.join(' ')}` : '';

    objects.set(
      pageNum,
      Buffer.from(
        `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${fontNum} 0 R >>${extraResField} >> /Contents ${contentsField}${annotsField} >>`,
        'latin1',
      ),
    );
  }

  // /Pages root
  objects.set(
    pagesNum,
    Buffer.from(
      `<< /Type /Pages /Kids [${pageNums.map((n) => `${n} 0 R`).join(' ')}] /Count ${pageNums.length} >>`,
      'latin1',
    ),
  );

  // /Outlines tree
  let outlinesNum = null;
  if (outlines.length > 0) {
    outlinesNum = alloc();

    const buildOutlineLevel = (items, parentNum) => {
      const nums = items.map(() => alloc());
      let totalCount = items.length;
      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];
        const myNum = nums[i];
        let childInfo = null;
        if (item.children && item.children.length > 0) {
          childInfo = buildOutlineLevel(item.children, myNum);
          totalCount += childInfo.totalCount;
        }
        const parts = [
          `/Title ${encodeUtf16BeHex(item.title)}`,
          `/Parent ${parentNum} 0 R`,
        ];
        if (item.brokenRef) {
          parts.push(`/Dest [${item.brokenRef} /Fit]`);
        } else if (item.targetPage && pageNums[item.targetPage - 1]) {
          parts.push(`/Dest [${pageNums[item.targetPage - 1]} 0 R /Fit]`);
        }
        if (i > 0) parts.push(`/Prev ${nums[i - 1]} 0 R`);
        if (i + 1 < items.length) parts.push(`/Next ${nums[i + 1]} 0 R`);
        if (childInfo) {
          parts.push(`/First ${childInfo.firstNum} 0 R`);
          parts.push(`/Last ${childInfo.lastNum} 0 R`);
          parts.push(`/Count ${childInfo.totalCount}`);
        }
        objects.set(myNum, Buffer.from(`<< ${parts.join(' ')} >>`, 'latin1'));
      }
      return {
        firstNum: nums[0],
        lastNum: nums[nums.length - 1],
        totalCount,
      };
    };

    const rootLevel = buildOutlineLevel(outlines, outlinesNum);
    objects.set(
      outlinesNum,
      Buffer.from(
        `<< /Type /Outlines /First ${rootLevel.firstNum} 0 R /Last ${rootLevel.lastNum} 0 R /Count ${rootLevel.totalCount} >>`,
        'latin1',
      ),
    );
  }

  // Optional XMP /Metadata stream
  let xmpNum = null;
  if (xmpXml) {
    xmpNum = alloc();
    const xmpBytes = Buffer.from(xmpXml, 'utf8');
    objects.set(
      xmpNum,
      Buffer.concat([
        Buffer.from(
          `<< /Type /Metadata /Subtype /XML /Length ${xmpBytes.length} >>\nstream\n`,
          'latin1',
        ),
        xmpBytes,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    );
  }

  // /Catalog
  const catalogParts = ['/Type /Catalog', `/Pages ${pagesNum} 0 R`];
  if (outlinesNum) {
    catalogParts.push(`/Outlines ${outlinesNum} 0 R`);
    if (pageModeUseOutlines) catalogParts.push('/PageMode /UseOutlines');
  }
  if (xmpNum) {
    catalogParts.push(`/Metadata ${xmpNum} 0 R`);
  }
  objects.set(catalogNum, Buffer.from(`<< ${catalogParts.join(' ')} >>`, 'latin1'));

  // Optional /Info dictionary (optionally packed inside a Flate-compressed /Type /ObjStm!)
  let infoNum = null;
  if (info && Object.keys(info).length > 0) {
    infoNum = alloc();
    const infoPairs = Object.entries(info).map(
      ([k, v]) => `/${k} (${escapeLiteralPdf(String(v))})`,
    );
    const infoDictStr = `<< ${infoPairs.join(' ')} >>`;

    if (useObjStmForInfo) {
      const objStmNum = alloc();
      const header = `${infoNum} 0 `;
      const stmBody = Buffer.from(`${header}${infoDictStr}`, 'latin1');
      const compressed = zlib.deflateSync(stmBody);
      objects.set(
        objStmNum,
        Buffer.concat([
          Buffer.from(
            `<< /Type /ObjStm /N 1 /First ${header.length} /Filter /FlateDecode /Length ${compressed.length} >>\nstream\n`,
            'latin1',
          ),
          compressed,
          Buffer.from('\nendstream', 'latin1'),
        ]),
      );
    } else {
      objects.set(infoNum, Buffer.from(infoDictStr, 'latin1'));
    }
  }

  // Assemble final PDF binary with accurate xref offsets
  const chunks = [Buffer.from('%PDF-1.5\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
  let byteOffset = chunks[0].length;
  const maxObjNum = nextObjNum - 1;
  const offsets = new Map();

  for (let num = 1; num <= maxObjNum; num += 1) {
    const body = objects.get(num);
    if (!body) continue;
    offsets.set(num, byteOffset);
    const prefix = Buffer.from(`${num} 0 obj\n`, 'latin1');
    const suffix = Buffer.from('\nendobj\n', 'latin1');
    chunks.push(prefix, body, suffix);
    byteOffset += prefix.length + body.length + suffix.length;
  }

  const xrefOffset = byteOffset;
  const xrefLines = [`xref`, `0 ${maxObjNum + 1}`, '0000000000 65535 f '];
  for (let num = 1; num <= maxObjNum; num += 1) {
    const off = offsets.get(num);
    if (off !== undefined) {
      xrefLines.push(`${String(off).padStart(10, '0')} 00000 n `);
    } else {
      xrefLines.push('0000000000 65535 f ');
    }
  }

  const trailerParts = [`/Size ${maxObjNum + 1}`, `/Root ${catalogNum} 0 R`];
  if (infoNum) trailerParts.push(`/Info ${infoNum} 0 R`);

  const footer = Buffer.from(
    `${xrefLines.join('\n')}\ntrailer\n<< ${trailerParts.join(' ')} >>\nstartxref\n${xrefOffset}\n%%EOF\n`,
    'latin1',
  );
  chunks.push(footer);

  return Buffer.concat(chunks);
}

/**
 * Synthesizes a realistic defective court exhibit binder PDF for `--demo`:
 * - Clickable Cover TOC (3 internal /Link annotations) + 4 /Outlines bookmarks
 * - Flate-compressed content streams
 * - Missing Bates number gap (`PLTF-0003` skipped!) + Duplicate Bates stamp (`PLTF-0004` on pages 6 & 7!)
 * - Leaked `/Info` metadata (`Author`, `Creator`, `Producer`, `Title`) + surviving XMP XML stream
 */
export function buildDemoDefectiveBinderPdf() {
  return buildSyntheticBinderPdf({
    pages: [
      {
        encoding: 'hex',
        lines: [
          'UNITED STATES DISTRICT COURT - SOUTHERN DISTRICT OF NEW YORK',
          'APEX LOGISTICS LLC v. NORTHSTAR FREIGHT CORP.',
          'Case No. 1:26-cv-04182-JSR',
          'EVIDENTIARY EXHIBIT BINDER',
          '3 Exhibits | 8 Total Binder Pages | Bates: PLTF-0001 - PLTF-0005',
          'TABLE OF CONTENTS (CLICK ANY EXHIBIT ROW TO JUMP)',
          'Exhibit A | Master Service Agreement | PLTF-0001 - PLTF-0002',
          'Exhibit B | Wire Transfer Confirmation | PLTF-0003 - PLTF-0004',
          'Exhibit C | Statutory Demand Notice | PLTF-0005',
        ],
      },
      {
        encoding: 'hex',
        lines: [
          'EVIDENTIARY EXHIBIT SLIP SHEET',
          'EXHIBIT A',
          'Master Service Agreement',
          'Bates Range:',
          'PLTF-0001 - PLTF-0002',
          'Source SHA-256: 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b',
        ],
      },
      {
        encoding: 'hex',
        lines: [
          'MASTER SERVICE AGREEMENT - SECTION 1.1 SCOPE OF FREIGHT SERVICES',
          'Executed between Apex Logistics LLC and Northstar Freight Corp.',
          'PLTF-0001',
        ],
      },
      {
        encoding: 'tj-array',
        lines: [
          'MASTER SERVICE AGREEMENT - SECTION 4.2 PAYMENT TERMS & DEFAULT',
          'Invoices are payable within thirty (30) calendar days of receipt.',
          'PLTF-0002',
        ],
      },
      {
        encoding: 'hex',
        lines: [
          'EVIDENTIARY EXHIBIT SLIP SHEET',
          'EXHIBIT B',
          'Wire Transfer Confirmation',
          'Bates Range:',
          'PLTF-0003 - PLTF-0004',
        ],
      },
      {
        encoding: 'literal',
        lines: [
          'FEDERAL RESERVE FEDWIRE RECEIPT - SETTLEMENT TRANSFER #88412',
          'Amount: $148,500.00 | Value Date: 2026-03-14 | Ref: FW-20260314-991',
          'PLTF-0004',
        ],
      },
      {
        encoding: 'hex',
        lines: [
          'BANK STATEMENT SUPPLEMENT - CLEARED WIRE RECONCILIATION',
          'Settled wire confirmed against Northstar Freight escrow ledger.',
          'PLTF-0004',
        ],
      },
      {
        encoding: 'literal',
        lines: [
          'STATUTORY NOTICE OF BREACH AND DEMAND FOR CURE',
          'Sent via Certified Mail Return Receipt Requested.',
          'PLTF-0005',
        ],
      },
    ],
    links: [
      { sourcePage: 1, targetPage: 2 },
      { sourcePage: 1, targetPage: 5 },
      { sourcePage: 1, targetPage: 8 },
    ],
    outlines: [
      { title: 'Cover & Table of Contents', targetPage: 1 },
      { title: 'Exhibit A — Master Service Agreement', targetPage: 2 },
      { title: 'Exhibit B — Wire Transfer Confirmation', targetPage: 5 },
      { title: 'Exhibit C — Statutory Demand Notice', targetPage: 8 },
    ],
    info: {
      Title: 'DRAFT Exhibit Packet - Internal Partner Notes',
      Author: 'Jordan Vance (Litigation Associate)',
      Creator: 'Microsoft Word for Mac 16.92',
      Producer: 'Legacy PDF Merger 2.1',
    },
    xmpXml: [
      '<?xpacket begin="" id="W5M0MpCehiHzreSzNTczkc9d"?>',
      '<x:xmpmeta xmlns:x="adobe:ns:meta/">',
      '  <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">',
      '    <rdf:Description xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:xmp="http://ns.adobe.com/xap/1.0/" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">',
      '      <dc:creator><rdf:Seq><rdf:li>Jordan Vance (Litigation Associate)</rdf:li></rdf:Seq></dc:creator>',
      '      <xmp:CreatorTool>Microsoft Word for Mac 16.92</xmp:CreatorTool>',
      '      <pdf:Producer>Legacy PDF Merger 2.1</pdf:Producer>',
      '    </rdf:Description>',
      '  </rdf:RDF>',
      '</x:xmpmeta>',
      '<?xpacket end="w"?>',
    ].join('\n'),
  });
}

/**
 * Synthesizes a clean, court-ready exhibit binder PDF (control PASS sample):
 * - Clickable Cover TOC + Slip Sheets + gap-free/duplicate-free PLTF-0001..PLTF-0005
 * - Native /Outlines bookmarks + scrubbed /Info & XMP metadata
 */
export function buildCleanDemoBinderPdf() {
  return buildSyntheticBinderPdf({
    pages: [
      {
        encoding: 'hex',
        lines: [
          'UNITED STATES DISTRICT COURT - SOUTHERN DISTRICT OF NEW YORK',
          'APEX LOGISTICS LLC v. NORTHSTAR FREIGHT CORP.',
          'Case No. 1:26-cv-04182-JSR',
          '3 Exhibits | 8 Total Binder Pages | Bates: PLTF-0001 - PLTF-0005 | Metadata: Scrubbed',
          'TABLE OF CONTENTS (CLICK ANY EXHIBIT ROW TO JUMP)',
          'Exhibit A | Master Service Agreement | PLTF-0001 - PLTF-0002',
          'Exhibit B | Wire Transfer Confirmation | PLTF-0003 - PLTF-0004',
          'Exhibit C | Statutory Demand Notice | PLTF-0005',
        ],
      },
      {
        encoding: 'hex',
        lines: [
          'EVIDENTIARY EXHIBIT SLIP SHEET',
          'EXHIBIT A',
          'Master Service Agreement',
          'Bates Range:',
          'PLTF-0001 - PLTF-0002',
        ],
      },
      {
        encoding: 'hex',
        lines: ['Master Service Agreement — Page 1', 'PLTF-0001'],
      },
      {
        encoding: 'tj-array',
        lines: ['Master Service Agreement — Page 2', 'PLTF-0002'],
      },
      {
        encoding: 'hex',
        lines: [
          'EVIDENTIARY EXHIBIT SLIP SHEET',
          'EXHIBIT B',
          'Wire Transfer Confirmation',
          'Bates Range:',
          'PLTF-0003 - PLTF-0004',
        ],
      },
      {
        encoding: 'literal',
        lines: ['Wire Transfer Confirmation — Page 1', 'PLTF-0003'],
      },
      {
        encoding: 'hex',
        lines: ['Wire Transfer Confirmation — Page 2', 'PLTF-0004'],
      },
      {
        encoding: 'literal',
        lines: ['Statutory Demand Notice — Page 1', 'PLTF-0005'],
      },
    ],
    links: [
      { sourcePage: 1, targetPage: 2 },
      { sourcePage: 1, targetPage: 5 },
      { sourcePage: 1, targetPage: 8 },
    ],
    outlines: [
      { title: 'Cover & Table of Contents', targetPage: 1 },
      { title: 'Exhibit A — Master Service Agreement', targetPage: 2 },
      { title: 'Exhibit B — Wire Transfer Confirmation', targetPage: 5 },
      { title: 'Exhibit C — Statutory Demand Notice', targetPage: 8 },
    ],
    info: null,
    xmpXml: null,
  });
}
