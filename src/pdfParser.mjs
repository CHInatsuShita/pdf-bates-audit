import zlib from 'node:zlib';

const WIN_ANSI_EXTENDED = {
  0x80: '\u20AC',
  0x82: '\u201A',
  0x83: '\u0192',
  0x84: '\u201E',
  0x85: '\u2026',
  0x86: '\u2020',
  0x87: '\u2021',
  0x88: '\u02C6',
  0x89: '\u2030',
  0x8a: '\u0160',
  0x8b: '\u2039',
  0x8c: '\u0152',
  0x8e: '\u017D',
  0x91: '\u2018',
  0x92: '\u2019',
  0x93: '\u201C',
  0x94: '\u201D',
  0x95: '\u2022',
  0x96: '\u2013',
  0x97: '\u2014',
  0x98: '\u02DC',
  0x99: '\u2122',
  0x9a: '\u0161',
  0x9b: '\u203A',
  0x9c: '\u0153',
  0x9e: '\u017E',
  0x9f: '\u0178',
};

const STANDARD_INFO_ORDER = [
  'Title',
  'Author',
  'Subject',
  'Keywords',
  'Creator',
  'Producer',
  'CreationDate',
  'ModDate',
  'Trapped',
];

function isWhitespaceCode(code) {
  return (
    code === 0x00 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0c ||
    code === 0x0d ||
    code === 0x20
  );
}

function isDelimiterCode(code) {
  return (
    code === 0x28 || // (
    code === 0x29 || // )
    code === 0x3c || // <
    code === 0x3e || // >
    code === 0x5b || // [
    code === 0x5d || // ]
    code === 0x7b || // {
    code === 0x7d || // }
    code === 0x2f || // /
    code === 0x25 // %
  );
}

/**
 * Decodes raw PDF string bytes (UTF-16BE BOM, UTF-16LE BOM, UTF-8 BOM, or WinAnsi/Latin-1).
 */
export function decodePdfBytesToText(bytes) {
  if (!bytes || bytes.length === 0) return '';
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);

  // UTF-16BE BOM
  if (buf.length >= 2 && buf[0] === 0xfe && buf[1] === 0xff) {
    let out = '';
    for (let i = 2; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode((buf[i] << 8) | buf[i + 1]);
    }
    return out;
  }

  // UTF-16LE BOM
  if (buf.length >= 2 && buf[0] === 0xff && buf[1] === 0xfe) {
    let out = '';
    for (let i = 2; i + 1 < buf.length; i += 2) {
      out += String.fromCharCode(buf[i] | (buf[i + 1] << 8));
    }
    return out;
  }

  // UTF-8 BOM
  if (buf.length >= 3 && buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf) {
    return buf.subarray(3).toString('utf8');
  }

  let out = '';
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b >= 0x80 && b <= 0x9f && WIN_ANSI_EXTENDED[b]) {
      out += WIN_ANSI_EXTENDED[b];
    } else {
      out += String.fromCharCode(b);
    }
  }
  return out;
}

function decodePdfName(raw) {
  return raw.replace(/#([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
}

function skipWsAndComments(src, pos) {
  let i = pos;
  const len = src.length;
  while (i < len) {
    const c = src.charCodeAt(i);
    if (isWhitespaceCode(c)) {
      i += 1;
    } else if (c === 0x25) {
      // % comment until EOL
      i += 1;
      while (i < len && src.charCodeAt(i) !== 0x0a && src.charCodeAt(i) !== 0x0d) {
        i += 1;
      }
    } else {
      break;
    }
  }
  return i;
}

function parseLiteralString(src, startPos) {
  let i = startPos + 1; // skip '('
  const len = src.length;
  let depth = 1;
  const bytes = [];

  while (i < len && depth > 0) {
    const c = src.charCodeAt(i);
    if (c === 0x5c) {
      // Backslash escape
      i += 1;
      if (i >= len) break;
      const esc = src.charCodeAt(i);
      if (esc === 0x6e) {
        bytes.push(0x0a);
        i += 1;
      } else if (esc === 0x72) {
        bytes.push(0x0d);
        i += 1;
      } else if (esc === 0x74) {
        bytes.push(0x09);
        i += 1;
      } else if (esc === 0x62) {
        bytes.push(0x08);
        i += 1;
      } else if (esc === 0x66) {
        bytes.push(0x0c);
        i += 1;
      } else if (esc === 0x28 || esc === 0x29 || esc === 0x5c) {
        bytes.push(esc);
        i += 1;
      } else if (esc === 0x0d) {
        // Line continuation \<CR> or \<CR><LF>
        i += 1;
        if (i < len && src.charCodeAt(i) === 0x0a) i += 1;
      } else if (esc === 0x0a) {
        i += 1;
      } else if (esc >= 0x30 && esc <= 0x37) {
        // 1 to 3 octal digits
        let oct = src[i];
        i += 1;
        for (let k = 0; k < 2 && i < len; k += 1) {
          const d = src.charCodeAt(i);
          if (d >= 0x30 && d <= 0x37) {
            oct += src[i];
            i += 1;
          } else {
            break;
          }
        }
        bytes.push(parseInt(oct, 8) & 0xff);
      } else {
        bytes.push(esc & 0xff);
        i += 1;
      }
    } else if (c === 0x28) {
      depth += 1;
      bytes.push(0x28);
      i += 1;
    } else if (c === 0x29) {
      depth -= 1;
      if (depth > 0) bytes.push(0x29);
      i += 1;
    } else {
      bytes.push(c & 0xff);
      i += 1;
    }
  }

  const buf = Buffer.from(bytes);
  return {
    value: {
      type: 'string',
      bytes: buf,
      text: decodePdfBytesToText(buf),
      isHex: false,
    },
    nextPos: i,
  };
}

function parseHexString(src, startPos) {
  let i = startPos + 1; // skip '<'
  const len = src.length;
  let hex = '';
  while (i < len) {
    const c = src.charCodeAt(i);
    if (c === 0x3e) {
      i += 1;
      break;
    }
    if (
      (c >= 0x30 && c <= 0x39) ||
      (c >= 0x41 && c <= 0x46) ||
      (c >= 0x61 && c <= 0x66)
    ) {
      hex += src[i];
    }
    i += 1;
  }
  if (hex.length % 2 === 1) hex += '0';
  const buf = Buffer.from(hex, 'hex');
  return {
    value: {
      type: 'string',
      bytes: buf,
      text: decodePdfBytesToText(buf),
      isHex: true,
    },
    nextPos: i,
  };
}

function readToken(src, startPos) {
  let i = startPos;
  const len = src.length;
  while (i < len) {
    const c = src.charCodeAt(i);
    if (isWhitespaceCode(c) || isDelimiterCode(c)) break;
    i += 1;
  }
  return { token: src.slice(startPos, i), nextPos: i };
}

/**
 * Recursive-descent parser for PDF objects (dicts, arrays, refs, strings, names, numbers).
 */
export function parsePdfValue(src, startPos = 0, depth = 0) {
  if (depth > 64) {
    return { value: { type: 'null', value: null }, nextPos: startPos };
  }
  const i = skipWsAndComments(src, startPos);
  const len = src.length;
  if (i >= len) return { value: null, nextPos: i };

  const c = src.charCodeAt(i);

  // Dictionary << ... >>
  if (c === 0x3c && i + 1 < len && src.charCodeAt(i + 1) === 0x3c) {
    let cur = i + 2;
    const entries = new Map();
    while (cur < len) {
      cur = skipWsAndComments(src, cur);
      if (cur + 1 < len && src.charCodeAt(cur) === 0x3e && src.charCodeAt(cur + 1) === 0x3e) {
        cur += 2;
        break;
      }
      if (src.charCodeAt(cur) !== 0x2f) {
        // Recover from stray token
        const skipped = readToken(src, cur);
        if (skipped.nextPos === cur) {
          cur += 1;
        } else {
          cur = skipped.nextPos;
        }
        continue;
      }
      const keyRes = parsePdfValue(src, cur, depth + 1);
      if (!keyRes.value || keyRes.value.type !== 'name') break;
      const valRes = parsePdfValue(src, keyRes.nextPos, depth + 1);
      if (!valRes.value) break;
      entries.set(keyRes.value.value, valRes.value);
      cur = valRes.nextPos;
    }
    return { value: { type: 'dict', entries }, nextPos: cur };
  }

  // Hex string <...>
  if (c === 0x3c) {
    return parseHexString(src, i);
  }

  // Literal string (...)
  if (c === 0x28) {
    return parseLiteralString(src, i);
  }

  // Array [ ... ]
  if (c === 0x5b) {
    let cur = i + 1;
    const items = [];
    while (cur < len) {
      cur = skipWsAndComments(src, cur);
      if (cur >= len) break;
      if (src.charCodeAt(cur) === 0x5d) {
        cur += 1;
        break;
      }
      const itemRes = parsePdfValue(src, cur, depth + 1);
      if (!itemRes.value || itemRes.nextPos === cur) {
        cur += 1;
        continue;
      }
      items.push(itemRes.value);
      cur = itemRes.nextPos;
    }
    return { value: { type: 'array', items }, nextPos: cur };
  }

  // Name /...
  if (c === 0x2f) {
    const { token, nextPos } = readToken(src, i + 1);
    return { value: { type: 'name', value: decodePdfName(token) }, nextPos };
  }

  // Regular token: number, indirect ref (N G R), boolean, null, or keyword
  const first = readToken(src, i);
  if (!first.token) {
    return { value: { type: 'keyword', value: src[i] }, nextPos: i + 1 };
  }

  if (first.token === 'true' || first.token === 'false') {
    return { value: { type: 'boolean', value: first.token === 'true' }, nextPos: first.nextPos };
  }
  if (first.token === 'null') {
    return { value: { type: 'null', value: null }, nextPos: first.nextPos };
  }

  if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(first.token)) {
    const num1 = Number(first.token);
    // Check if followed by "<gen> R" (indirect reference)
    if (Number.isInteger(num1) && num1 >= 0 && /^\d+$/.test(first.token)) {
      const p2 = skipWsAndComments(src, first.nextPos);
      const second = readToken(src, p2);
      if (/^\d+$/.test(second.token)) {
        const p3 = skipWsAndComments(src, second.nextPos);
        const third = readToken(src, p3);
        if (third.token === 'R') {
          const gen = Number(second.token);
          return {
            value: {
              type: 'ref',
              objNum: num1,
              genNum: gen,
              key: `${num1} ${gen}`,
            },
            nextPos: third.nextPos,
          };
        }
      }
    }
    return { value: { type: 'number', value: num1 }, nextPos: first.nextPos };
  }

  return { value: { type: 'keyword', value: first.token }, nextPos: first.nextPos };
}

function unfilterPngPredictor(buf, columns) {
  const rowSize = columns;
  const stride = rowSize + 1;
  if (stride <= 1 || buf.length < stride) return buf;
  const rows = Math.floor(buf.length / stride);
  const out = Buffer.alloc(rows * rowSize);
  let prevRow = Buffer.alloc(rowSize);

  for (let r = 0; r < rows; r += 1) {
    const filterType = buf[r * stride];
    const rowStart = r * stride + 1;
    const outStart = r * rowSize;
    const curRow = Buffer.alloc(rowSize);

    for (let x = 0; x < rowSize; x += 1) {
      const raw = buf[rowStart + x];
      const left = x > 0 ? curRow[x - 1] : 0;
      const up = prevRow[x];
      const upLeft = x > 0 ? prevRow[x - 1] : 0;

      let recon = raw;
      if (filterType === 1) {
        recon = (raw + left) & 0xff;
      } else if (filterType === 2) {
        recon = (raw + up) & 0xff;
      } else if (filterType === 3) {
        recon = (raw + ((left + up) >> 1)) & 0xff;
      } else if (filterType === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        const pr = pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft;
        recon = (raw + pr) & 0xff;
      }
      curRow[x] = recon;
      out[outStart + x] = recon;
    }
    prevRow = curRow;
  }

  return out;
}

function inflateFlate(buf) {
  try {
    return zlib.inflateSync(buf);
  } catch {
    try {
      return zlib.inflateSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH });
    } catch {
      try {
        return zlib.inflateRawSync(buf);
      } catch {
        return null;
      }
    }
  }
}

function decodeAsciiHex(buf) {
  const str = buf.toString('latin1');
  let hex = '';
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '>') break;
    if (/[0-9a-fA-F]/.test(ch)) hex += ch;
  }
  if (hex.length % 2 === 1) hex += '0';
  return Buffer.from(hex, 'hex');
}

function decodeAscii85(buf) {
  const str = buf.toString('latin1');
  const out = [];
  let group = [];
  for (let i = 0; i < str.length; i += 1) {
    const ch = str[i];
    if (ch === '~' && str[i + 1] === '>') break;
    if (/\s/.test(ch)) continue;
    if (ch === 'z' && group.length === 0) {
      out.push(0, 0, 0, 0);
      continue;
    }
    const code = ch.charCodeAt(0);
    if (code < 33 || code > 117) continue;
    group.push(code - 33);
    if (group.length === 5) {
      let val = 0;
      for (let k = 0; k < 5; k += 1) val = val * 85 + group[k];
      out.push((val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff);
      group = [];
    }
  }
  if (group.length > 1) {
    const pad = 5 - group.length;
    for (let k = 0; k < pad; k += 1) group.push(84);
    let val = 0;
    for (let k = 0; k < 5; k += 1) val = val * 85 + group[k];
    const tmp = [(val >>> 24) & 0xff, (val >>> 16) & 0xff, (val >>> 8) & 0xff, val & 0xff];
    for (let k = 0; k < 4 - pad; k += 1) out.push(tmp[k]);
  }
  return Buffer.from(out);
}

function decompressStream(streamBytes, dict, resolve) {
  if (!streamBytes) return null;
  const filterVal = dict?.type === 'dict' ? resolve(dict.entries.get('Filter')) : null;
  const parmsVal = dict?.type === 'dict' ? resolve(dict.entries.get('DecodeParms')) : null;

  const filters = [];
  if (filterVal?.type === 'name') {
    filters.push(filterVal.value);
  } else if (filterVal?.type === 'array') {
    for (const item of filterVal.items) {
      const r = resolve(item);
      if (r?.type === 'name') filters.push(r.value);
    }
  }

  if (filters.length === 0) {
    return streamBytes;
  }

  let data = streamBytes;
  for (let idx = 0; idx < filters.length; idx += 1) {
    const f = filters[idx];
    let parmDict = null;
    if (parmsVal?.type === 'dict' && idx === 0) {
      parmDict = parmsVal;
    } else if (parmsVal?.type === 'array') {
      const p = resolve(parmsVal.items[idx]);
      if (p?.type === 'dict') parmDict = p;
    }

    if (f === 'FlateDecode' || f === 'Fl') {
      const inflated = inflateFlate(data);
      if (!inflated) return null;
      data = inflated;
      if (parmDict) {
        const pred = resolve(parmDict.entries.get('Predictor'));
        const cols = resolve(parmDict.entries.get('Columns'));
        if (pred?.type === 'number' && pred.value >= 10 && cols?.type === 'number' && cols.value > 0) {
          data = unfilterPngPredictor(data, cols.value);
        }
      }
    } else if (f === 'ASCIIHexDecode' || f === 'AHx') {
      data = decodeAsciiHex(data);
    } else if (f === 'ASCII85Decode' || f === 'A85') {
      data = decodeAscii85(data);
    } else {
      // Binary image or unsupported filter (e.g. DCTDecode, JPXDecode)
      return null;
    }
  }
  return data;
}

/**
 * Scans all top-level indirect objects (`N G obj ... endobj`) and `trailer << ... >>` dicts
 * while respecting direct `/Length` stream boundaries so arbitrary binary streams never break parsing.
 */
function scanTopLevelObjects(buf) {
  const src = buf.toString('latin1');
  const len = src.length;
  const objMap = new Map();
  const trailers = [];
  const objHeaderRe = /(\d+)\s+(\d+)\s+obj(?=(?:[\s\[<(/%]|$))/g;

  let cursor = 0;

  while (cursor < len) {
    // Check for trailer dictionaries between cursor and next obj
    const nextTrailerIdx = src.indexOf('trailer', cursor);
    objHeaderRe.lastIndex = cursor;
    const objMatch = objHeaderRe.exec(src);

    // Handle trailer if it precedes the next indirect object
    if (
      nextTrailerIdx !== -1 &&
      (!objMatch || nextTrailerIdx < objMatch.index)
    ) {
      const beforeOk =
        nextTrailerIdx === 0 ||
        isWhitespaceCode(src.charCodeAt(nextTrailerIdx - 1)) ||
        isDelimiterCode(src.charCodeAt(nextTrailerIdx - 1));
      const afterCode = src.charCodeAt(nextTrailerIdx + 7);
      const afterOk =
        nextTrailerIdx + 7 >= len || isWhitespaceCode(afterCode) || afterCode === 0x3c;

      if (beforeOk && afterOk) {
        const dictStart = skipWsAndComments(src, nextTrailerIdx + 7);
        if (src.slice(dictStart, dictStart + 2) === '<<') {
          const parsed = parsePdfValue(src, dictStart);
          if (parsed.value?.type === 'dict') {
            trailers.push(parsed.value);
            cursor = parsed.nextPos;
            continue;
          }
        }
      }
      cursor = nextTrailerIdx + 7;
      continue;
    }

    if (!objMatch) break;

    // Verify obj match starts at a valid token boundary (not mid-number or inside a comment)
    const matchStart = objMatch.index;
    const prevCode = matchStart > 0 ? src.charCodeAt(matchStart - 1) : 0x0a;
    if (!isWhitespaceCode(prevCode) && !isDelimiterCode(prevCode)) {
      cursor = matchStart + 1;
      continue;
    }

    const objNum = Number(objMatch[1]);
    const genNum = Number(objMatch[2]);
    const bodyStart = matchStart + objMatch[0].length;
    const parsedVal = parsePdfValue(src, bodyStart);

    let afterValPos = skipWsAndComments(src, parsedVal.nextPos);
    let streamBytes = null;

    if (
      src.slice(afterValPos, afterValPos + 6) === 'stream' &&
      (src.charCodeAt(afterValPos + 6) === 0x0a ||
        (src.charCodeAt(afterValPos + 6) === 0x0d && src.charCodeAt(afterValPos + 7) === 0x0a) ||
        src.charCodeAt(afterValPos + 6) === 0x0d)
    ) {
      let dataStart = afterValPos + 6;
      if (src.charCodeAt(dataStart) === 0x0d && src.charCodeAt(dataStart + 1) === 0x0a) {
        dataStart += 2;
      } else {
        dataStart += 1;
      }

      let foundByLength = false;
      if (parsedVal.value?.type === 'dict') {
        const lenEntry = parsedVal.value.entries.get('Length');
        if (lenEntry?.type === 'number' && Number.isInteger(lenEntry.value) && lenEntry.value >= 0) {
          const expectedEnd = dataStart + lenEntry.value;
          if (expectedEnd <= buf.length) {
            // Confirm endstream appears right after declared length (with optional EOL whitespace)
            const probe = skipWsAndComments(src, expectedEnd);
            if (src.slice(probe, probe + 9) === 'endstream') {
              streamBytes = buf.subarray(dataStart, expectedEnd);
              afterValPos = probe + 9;
              foundByLength = true;
            }
          }
        }
      }

      if (!foundByLength) {
        const endStreamIdx = src.indexOf('endstream', dataStart);
        if (endStreamIdx !== -1) {
          let sliceEnd = endStreamIdx;
          if (sliceEnd > dataStart && buf[sliceEnd - 1] === 0x0a) sliceEnd -= 1;
          if (sliceEnd > dataStart && buf[sliceEnd - 1] === 0x0d) sliceEnd -= 1;
          streamBytes = buf.subarray(dataStart, sliceEnd);
          afterValPos = endStreamIdx + 9;
        } else {
          afterValPos = len;
        }
      }
    }

    const endObjPos = src.indexOf('endobj', afterValPos);
    const nextCursor = endObjPos !== -1 ? endObjPos + 6 : afterValPos;

    const key = `${objNum} ${genNum}`;
    objMap.set(key, {
      objNum,
      genNum,
      key,
      value: parsedVal.value,
      streamBytes,
      offset: matchStart,
    });

    cursor = Math.max(nextCursor, bodyStart);
  }

  return { objMap, trailers };
}

/**
 * Expands PDF 1.5+ compressed Object Streams (`/Type /ObjStm`) into `objMap`.
 */
function expandObjectStreams(objMap, resolve) {
  const objStmEntries = [];
  for (const obj of objMap.values()) {
    if (obj.value?.type === 'dict' && obj.streamBytes) {
      const typeVal = resolve(obj.value.entries.get('Type'));
      if (typeVal?.type === 'name' && typeVal.value === 'ObjStm') {
        objStmEntries.push(obj);
      }
    }
  }

  for (const stm of objStmEntries) {
    const nVal = resolve(stm.value.entries.get('N'));
    const firstVal = resolve(stm.value.entries.get('First'));
    if (nVal?.type !== 'number' || firstVal?.type !== 'number') continue;

    const decompressed = decompressStream(stm.streamBytes, stm.value, resolve);
    if (!decompressed) continue;

    const text = decompressed.toString('latin1');
    const headerSlice = text.slice(0, firstVal.value);
    const nums = headerSlice.trim().split(/\s+/).map(Number);
    if (nums.length < nVal.value * 2) continue;

    for (let i = 0; i < nVal.value; i += 1) {
      const embeddedObjNum = nums[i * 2];
      const relOffset = nums[i * 2 + 1];
      if (!Number.isInteger(embeddedObjNum) || !Number.isInteger(relOffset)) continue;

      const start = firstVal.value + relOffset;
      const end =
        i + 1 < nVal.value && Number.isInteger(nums[(i + 1) * 2 + 1])
          ? firstVal.value + nums[(i + 1) * 2 + 1]
          : text.length;
      const slice = text.slice(start, end);
      const parsed = parsePdfValue(slice, 0);
      const key = `${embeddedObjNum} 0`;

      const existing = objMap.get(key);
      if (!existing || stm.offset > existing.offset) {
        objMap.set(key, {
          objNum: embeddedObjNum,
          genNum: 0,
          key,
          value: parsed.value,
          streamBytes: null,
          offset: stm.offset,
          fromObjStm: true,
        });
      }
    }
  }
}

function decodeHexToUnicode(hexStr) {
  const clean = hexStr.replace(/\s+/g, '');
  if (clean.length === 0) return '';
  const padded = clean.length % 2 === 1 ? `${clean}0` : clean;
  if (padded.length === 2) {
    return String.fromCharCode(parseInt(padded, 16));
  }
  let out = '';
  for (let i = 0; i + 3 < padded.length; i += 4) {
    out += String.fromCharCode(parseInt(padded.slice(i, i + 4), 16));
  }
  return out;
}

function parseToUnicodeCMap(cmapText) {
  const map = new Map();
  const lengths = new Set();

  // beginbfchar ... endbfchar
  const bfcharRe = /beginbfchar([\s\S]*?)endbfchar/g;
  let match;
  while ((match = bfcharRe.exec(cmapText)) !== null) {
    const pairRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>/g;
    let pm;
    while ((pm = pairRe.exec(match[1])) !== null) {
      const srcHex = pm[1].toUpperCase();
      const dstText = decodeHexToUnicode(pm[2]);
      if (srcHex.length >= 2 && srcHex.length % 2 === 0) {
        map.set(srcHex, dstText);
        lengths.add(srcHex.length / 2);
      }
    }
  }

  // beginbfrange ... endbfrange
  const bfrangeRe = /beginbfrange([\s\S]*?)endbfrange/g;
  while ((match = bfrangeRe.exec(cmapText)) !== null) {
    const rangeRe = /<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(?:<([0-9a-fA-F]+)>|\[([^\]]+)\])/g;
    let rm;
    while ((rm = rangeRe.exec(match[1])) !== null) {
      const startCode = parseInt(rm[1], 16);
      const endCode = parseInt(rm[2], 16);
      const hexWidth = rm[1].length;
      if (hexWidth % 2 !== 0 || endCode < startCode || endCode - startCode > 2048) continue;
      lengths.add(hexWidth / 2);

      if (rm[3]) {
        const baseDst = parseInt(rm[3], 16);
        const dstWidth = rm[3].length;
        for (let code = startCode; code <= endCode; code += 1) {
          const srcHex = code.toString(16).toUpperCase().padStart(hexWidth, '0');
          const dstHex = (baseDst + (code - startCode))
            .toString(16)
            .toUpperCase()
            .padStart(dstWidth, '0');
          map.set(srcHex, decodeHexToUnicode(dstHex));
        }
      } else if (rm[4]) {
        const items = [...rm[4].matchAll(/<([0-9a-fA-F]+)>/g)].map((m) => m[1]);
        for (let idx = 0; idx < items.length && startCode + idx <= endCode; idx += 1) {
          const srcHex = (startCode + idx).toString(16).toUpperCase().padStart(hexWidth, '0');
          map.set(srcHex, decodeHexToUnicode(items[idx]));
        }
      }
    }
  }

  if (map.size === 0) return null;
  return {
    map,
    codeLengths: [...lengths].sort((a, b) => b - a),
  };
}

function decodeWithCMap(bytes, cmap) {
  if (!cmap) return decodePdfBytesToText(bytes);
  let out = '';
  let i = 0;
  while (i < bytes.length) {
    let matched = false;
    for (const byteLen of cmap.codeLengths) {
      if (i + byteLen <= bytes.length) {
        const hex = bytes.subarray(i, i + byteLen).toString('hex').toUpperCase();
        if (cmap.map.has(hex)) {
          out += cmap.map.get(hex);
          i += byteLen;
          matched = true;
          break;
        }
      }
    }
    if (!matched) {
      out += decodePdfBytesToText(bytes.subarray(i, i + 1));
      i += 1;
    }
  }
  return out;
}

function buildFontMaps(resourcesDict, resolve, getObj) {
  const fontMaps = new Map();
  if (resourcesDict?.type !== 'dict') return fontMaps;
  const fontsDict = resolve(resourcesDict.entries.get('Font'));
  if (fontsDict?.type !== 'dict') return fontMaps;

  for (const [fontName, fontRefOrDict] of fontsDict.entries.entries()) {
    const fontDict = resolve(fontRefOrDict);
    if (fontDict?.type !== 'dict') continue;
    const toUnicodeRef = fontDict.entries.get('ToUnicode');
    if (!toUnicodeRef) continue;
    const toUnicodeObj = toUnicodeRef.type === 'ref' ? getObj(toUnicodeRef.key) : null;
    if (toUnicodeObj?.streamBytes) {
      const inflated = decompressStream(toUnicodeObj.streamBytes, toUnicodeObj.value, resolve);
      if (inflated) {
        const cmap = parseToUnicodeCMap(inflated.toString('latin1'));
        if (cmap) fontMaps.set(fontName, cmap);
      }
    }
  }
  return fontMaps;
}

/**
 * Extracts text lines from a PDF content stream (supporting Tj, TJ, ', ", Td/TD/Tm/T*,
 * ToUnicode CMaps, and nested Form XObjects invoked via `Do`).
 */
function extractTextFromContentStream(
  streamText,
  resourcesDict,
  resolve,
  getObj,
  visitedXObjects = new Set(),
) {
  const fontMaps = buildFontMaps(resourcesDict, resolve, getObj);
  const lines = [];
  let currentLine = '';
  let currentFont = null;
  let lastTmY = null;

  const flushLine = () => {
    const trimmed = currentLine.replace(/\s+/g, ' ').trim();
    if (trimmed) lines.push(trimmed);
    currentLine = '';
  };

  const decodeStr = (strVal) => {
    const cmap = currentFont ? fontMaps.get(currentFont) : null;
    return decodeWithCMap(strVal.bytes, cmap);
  };

  const stack = [];
  let i = 0;
  const len = streamText.length;

  while (i < len) {
    i = skipWsAndComments(streamText, i);
    if (i >= len) break;

    const c = streamText.charCodeAt(i);

    if (c === 0x28 || c === 0x3c || c === 0x5b || c === 0x2f) {
      const parsed = parsePdfValue(streamText, i);
      if (parsed.value) stack.push(parsed.value);
      i = Math.max(parsed.nextPos, i + 1);
      continue;
    }

    const { token, nextPos } = readToken(streamText, i);
    i = Math.max(nextPos, i + 1);
    if (!token) continue;

    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(token)) {
      stack.push({ type: 'number', value: Number(token) });
      continue;
    }

    // Content stream operator
    if (token === 'BT') {
      flushLine();
      lastTmY = null;
      stack.length = 0;
    } else if (token === 'ET') {
      flushLine();
      lastTmY = null;
      stack.length = 0;
    } else if (token === 'Tf') {
      if (stack.length >= 2) {
        const fontOp = stack[stack.length - 2];
        if (fontOp?.type === 'name') currentFont = fontOp.value;
      }
      stack.length = 0;
    } else if (token === 'Td' || token === 'TD') {
      if (stack.length >= 2) {
        const ty = stack[stack.length - 1];
        if (ty?.type === 'number' && Math.abs(ty.value) > 0.5) {
          flushLine();
        } else if (currentLine && !currentLine.endsWith(' ')) {
          currentLine += ' ';
        }
      }
      stack.length = 0;
    } else if (token === 'Tm') {
      if (stack.length >= 6) {
        const ty = stack[stack.length - 1];
        if (ty?.type === 'number') {
          if (lastTmY !== null && Math.abs(ty.value - lastTmY) > 1.5) {
            flushLine();
          } else if (lastTmY !== null && currentLine && !currentLine.endsWith(' ')) {
            currentLine += ' ';
          }
          lastTmY = ty.value;
        }
      }
      stack.length = 0;
    } else if (token === 'T*') {
      flushLine();
      stack.length = 0;
    } else if (token === 'Tj') {
      const strVal = stack[stack.length - 1];
      if (strVal?.type === 'string') {
        currentLine += decodeStr(strVal);
      }
      stack.length = 0;
    } else if (token === "'" || token === '"') {
      flushLine();
      const strVal = stack[stack.length - 1];
      if (strVal?.type === 'string') {
        currentLine += decodeStr(strVal);
      }
      stack.length = 0;
    } else if (token === 'TJ') {
      const arrVal = stack[stack.length - 1];
      if (arrVal?.type === 'array') {
        for (const item of arrVal.items) {
          if (item.type === 'string') {
            currentLine += decodeStr(item);
          } else if (item.type === 'number' && item.value < -180) {
            if (currentLine && !currentLine.endsWith(' ')) {
              currentLine += ' ';
            }
          }
        }
      }
      stack.length = 0;
    } else if (token === 'Do') {
      const nameVal = stack[stack.length - 1];
      if (nameVal?.type === 'name' && resourcesDict?.type === 'dict') {
        const xobjects = resolve(resourcesDict.entries.get('XObject'));
        if (xobjects?.type === 'dict') {
          const refOrDict = xobjects.entries.get(nameVal.value);
          const xobjKey = refOrDict?.type === 'ref' ? refOrDict.key : null;
          if (xobjKey && !visitedXObjects.has(xobjKey)) {
            visitedXObjects.add(xobjKey);
            const xobj = getObj(xobjKey);
            if (xobj?.value?.type === 'dict' && xobj.streamBytes) {
              const subtype = resolve(xobj.value.entries.get('Subtype'));
              if (subtype?.type === 'name' && subtype.value === 'Form') {
                const formBytes = decompressStream(xobj.streamBytes, xobj.value, resolve);
                if (formBytes) {
                  const formRes = resolve(xobj.value.entries.get('Resources')) || resourcesDict;
                  flushLine();
                  const subLines = extractTextFromContentStream(
                    formBytes.toString('latin1'),
                    formRes,
                    resolve,
                    getObj,
                    visitedXObjects,
                  );
                  lines.push(...subLines);
                }
              }
            }
          }
        }
      }
      stack.length = 0;
    } else if (token === 'BI') {
      // Skip inline image until ID ... EI
      const idIdx = streamText.indexOf('ID', i);
      if (idIdx !== -1) {
        const eiIdx = streamText.indexOf('EI', idIdx + 2);
        i = eiIdx !== -1 ? eiIdx + 2 : len;
      }
      stack.length = 0;
    } else {
      stack.length = 0;
    }
  }

  flushLine();
  return lines;
}

function resolveDestinationTarget(destVal, pageRefToNumber, resolve) {
  const dest = resolve(destVal);
  if (!dest) return { kind: 'none', targetPage: null, valid: true };

  if (dest.type === 'array' && dest.items.length > 0) {
    const first = dest.items[0];
    if (first?.type === 'ref') {
      const pageNum = pageRefToNumber.get(first.key) ?? null;
      return {
        kind: 'internal',
        targetPage: pageNum,
        targetRef: first.key,
        valid: pageNum !== null,
      };
    }
    if (first?.type === 'number') {
      // Zero-based remote/page index
      const pageNum = first.value + 1;
      return {
        kind: 'internal',
        targetPage: pageNum,
        valid: pageNum >= 1 && pageNum <= pageRefToNumber.size,
      };
    }
    return { kind: 'internal', targetPage: null, valid: false };
  }

  if (dest.type === 'string' || dest.type === 'name') {
    return { kind: 'named-dest', name: dest.type === 'name' ? dest.value : dest.text, targetPage: null, valid: true };
  }

  if (dest.type === 'dict' && dest.entries.has('D')) {
    return resolveDestinationTarget(dest.entries.get('D'), pageRefToNumber, resolve);
  }

  return { kind: 'unknown', targetPage: null, valid: true };
}

function inspectActionOrDest(dict, pageRefToNumber, resolve) {
  if (dict.entries.has('Dest')) {
    return resolveDestinationTarget(dict.entries.get('Dest'), pageRefToNumber, resolve);
  }
  if (dict.entries.has('A')) {
    const action = resolve(dict.entries.get('A'));
    if (action?.type === 'dict') {
      const s = resolve(action.entries.get('S'));
      const actionType = s?.type === 'name' ? s.value : null;
      if (actionType === 'GoTo') {
        return resolveDestinationTarget(action.entries.get('D'), pageRefToNumber, resolve);
      }
      if (actionType === 'URI') {
        const uriVal = resolve(action.entries.get('URI'));
        return {
          kind: 'uri',
          uri: uriVal?.type === 'string' ? uriVal.text : '',
          targetPage: null,
          valid: true,
        };
      }
      return { kind: actionType ? actionType.toLowerCase() : 'action', targetPage: null, valid: true };
    }
  }
  return { kind: 'none', targetPage: null, valid: true };
}

function collectPagesInOrder(pagesNodeRefOrDict, inheritedResources, resolve, outPages, visited) {
  const refKey = pagesNodeRefOrDict?.type === 'ref' ? pagesNodeRefOrDict.key : null;
  if (refKey) {
    if (visited.has(refKey)) return;
    visited.add(refKey);
  }

  const node = resolve(pagesNodeRefOrDict);
  if (node?.type !== 'dict') return;

  const nodeResources = resolve(node.entries.get('Resources')) || inheritedResources;
  const typeVal = resolve(node.entries.get('Type'));
  const nodeType = typeVal?.type === 'name' ? typeVal.value : null;

  if (nodeType === 'Pages' || node.entries.has('Kids')) {
    const kids = resolve(node.entries.get('Kids'));
    if (kids?.type === 'array') {
      for (const kid of kids.items) {
        collectPagesInOrder(kid, nodeResources, resolve, outPages, visited);
      }
    }
    return;
  }

  if (nodeType === 'Page' || node.entries.has('MediaBox') || node.entries.has('Contents')) {
    outPages.push({
      pageNumber: outPages.length + 1,
      refKey,
      dict: node,
      resources: nodeResources,
    });
  }
}

function extractXmpFields(xml) {
  const fields = [];
  const patterns = [
    { tag: 'dc:title', re: /<dc:title[^>]*>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>[\s\S]*?<\/dc:title>/i },
    { tag: 'dc:creator', re: /<dc:creator[^>]*>[\s\S]*?<rdf:li[^>]*>([\s\S]*?)<\/rdf:li>[\s\S]*?<\/dc:creator>/i },
    { tag: 'xmp:CreatorTool', re: /<xmp:CreatorTool[^>]*>([\s\S]*?)<\/xmp:CreatorTool>/i },
    { tag: 'xmp:CreatorTool', re: /xmp:CreatorTool="([^"]+)"/i },
    { tag: 'pdf:Producer', re: /<pdf:Producer[^>]*>([\s\S]*?)<\/pdf:Producer>/i },
    { tag: 'pdf:Producer', re: /pdf:Producer="([^"]+)"/i },
    { tag: 'xmp:CreateDate', re: /<xmp:CreateDate[^>]*>([\s\S]*?)<\/xmp:CreateDate>/i },
    { tag: 'xmp:ModifyDate', re: /<xmp:ModifyDate[^>]*>([\s\S]*?)<\/xmp:ModifyDate>/i },
  ];

  const seen = new Set();
  for (const { tag, re } of patterns) {
    if (seen.has(tag)) continue;
    const m = xml.match(re);
    if (m && m[1]) {
      const value = m[1].replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();
      if (value) {
        fields.push({ tag, value });
        seen.add(tag);
      }
    }
  }
  return fields;
}

/**
 * Parses a raw PDF buffer with zero external dependencies (using built-in `node:zlib`),
 * extracting page-ordered content text, `/Link` annotations, `/Outlines` bookmarks,
 * `/Info` metadata dictionary entries, and XMP `/Metadata` streams.
 *
 * @param {Uint8Array | Buffer} pdfBytes
 */
export function parsePdfStructure(pdfBytes) {
  const buf = Buffer.isBuffer(pdfBytes) ? pdfBytes : Buffer.from(pdfBytes);

  // Locate %PDF-x.y header within first 1024 bytes per PDF spec
  const headerProbe = buf.subarray(0, Math.min(buf.length, 1024)).toString('latin1');
  const headerMatch = headerProbe.match(/%PDF-(\d+\.\d+)/);
  if (!headerMatch) {
    throw new Error('Invalid PDF file: missing %PDF- header');
  }
  const pdfVersion = headerMatch[1];

  const { objMap, trailers } = scanTopLevelObjects(buf);

  const getObj = (key) => objMap.get(key) ?? null;
  const resolve = (val, depth = 0) => {
    if (!val || depth > 16) return val ?? null;
    if (val.type === 'ref') {
      const target = objMap.get(val.key);
      return target ? resolve(target.value, depth + 1) : null;
    }
    return val;
  };

  // Expand PDF 1.5+ compressed Object Streams before looking up Catalog/Pages/Info
  expandObjectStreams(objMap, resolve);

  // Locate /Root and /Info across classic trailers and /Type /XRef stream dicts (latest wins)
  let rootRef = null;
  let infoRef = null;

  for (const t of trailers) {
    if (t.entries.has('Root')) rootRef = t.entries.get('Root');
    if (t.entries.has('Info')) infoRef = t.entries.get('Info');
  }

  const xrefObjs = [...objMap.values()]
    .filter((obj) => {
      if (obj.value?.type !== 'dict') return false;
      const t = resolve(obj.value.entries.get('Type'));
      return t?.type === 'name' && t.value === 'XRef';
    })
    .sort((a, b) => a.offset - b.offset);

  for (const xref of xrefObjs) {
    if (xref.value.entries.has('Root')) rootRef = xref.value.entries.get('Root');
    if (xref.value.entries.has('Info')) infoRef = xref.value.entries.get('Info');
  }

  let catalog = rootRef ? resolve(rootRef) : null;
  if (catalog?.type !== 'dict') {
    for (const obj of objMap.values()) {
      if (obj.value?.type === 'dict') {
        const t = resolve(obj.value.entries.get('Type'));
        if (t?.type === 'name' && t.value === 'Catalog') {
          catalog = obj.value;
          break;
        }
      }
    }
  }

  // Build ordered page tree
  const rawPages = [];
  if (catalog?.type === 'dict' && catalog.entries.has('Pages')) {
    collectPagesInOrder(
      catalog.entries.get('Pages'),
      null,
      resolve,
      rawPages,
      new Set(),
    );
  }

  // Fallback if Pages tree could not be traversed
  if (rawPages.length === 0) {
    const fallbackPages = [...objMap.values()]
      .filter((obj) => {
        if (obj.value?.type !== 'dict') return false;
        const t = resolve(obj.value.entries.get('Type'));
        return t?.type === 'name' && t.value === 'Page';
      })
      .sort((a, b) => a.objNum - b.objNum);
    for (const obj of fallbackPages) {
      rawPages.push({
        pageNumber: rawPages.length + 1,
        refKey: obj.key,
        dict: obj.value,
        resources: resolve(obj.value.entries.get('Resources')),
      });
    }
  }

  const pageRefToNumber = new Map();
  for (const p of rawPages) {
    if (p.refKey) pageRefToNumber.set(p.refKey, p.pageNumber);
  }

  // Extract content text and annotations for each page
  const pages = [];
  const allLinks = [];

  for (const page of rawPages) {
    const lines = [];
    const contentsEntry = page.dict.entries.get('Contents');
    const streamRefs = [];

    if (contentsEntry?.type === 'ref') {
      const target = getObj(contentsEntry.key);
      if (target?.streamBytes) {
        streamRefs.push(target);
      } else if (target?.value?.type === 'array') {
        for (const item of target.value.items) {
          if (item.type === 'ref') {
            const sub = getObj(item.key);
            if (sub?.streamBytes) streamRefs.push(sub);
          }
        }
      }
    } else if (contentsEntry?.type === 'array') {
      for (const item of contentsEntry.items) {
        if (item.type === 'ref') {
          const sub = getObj(item.key);
          if (sub?.streamBytes) streamRefs.push(sub);
        }
      }
    }

    const visitedXObjects = new Set();
    for (const sObj of streamRefs) {
      const inflated = decompressStream(sObj.streamBytes, sObj.value, resolve);
      if (inflated) {
        const extracted = extractTextFromContentStream(
          inflated.toString('latin1'),
          page.resources,
          resolve,
          getObj,
          visitedXObjects,
        );
        lines.push(...extracted);
      }
    }

    // Inspect /Annots for clickable /Link annotations & Stamp/FreeText text
    const pageLinks = [];
    const annotsVal = resolve(page.dict.entries.get('Annots'));
    if (annotsVal?.type === 'array') {
      for (const item of annotsVal.items) {
        const annotDict = resolve(item);
        if (annotDict?.type !== 'dict') continue;
        const subtypeVal = resolve(annotDict.entries.get('Subtype'));
        const subtype = subtypeVal?.type === 'name' ? subtypeVal.value : null;

        if (subtype === 'Link') {
          const destInfo = inspectActionOrDest(annotDict, pageRefToNumber, resolve);
          const linkRecord = {
            sourcePage: page.pageNumber,
            ...destInfo,
          };
          pageLinks.push(linkRecord);
          allLinks.push(linkRecord);
        } else if (subtype === 'FreeText' || subtype === 'Stamp') {
          const contentsStr = resolve(annotDict.entries.get('Contents'));
          if (contentsStr?.type === 'string' && contentsStr.text.trim()) {
            lines.push(contentsStr.text.trim());
          }
          const apDict = resolve(annotDict.entries.get('AP'));
          if (apDict?.type === 'dict') {
            const normalRef = apDict.entries.get('N');
            if (normalRef?.type === 'ref' && !visitedXObjects.has(normalRef.key)) {
              visitedXObjects.add(normalRef.key);
              const apObj = getObj(normalRef.key);
              if (apObj?.value?.type === 'dict' && apObj.streamBytes) {
                const apBytes = decompressStream(apObj.streamBytes, apObj.value, resolve);
                if (apBytes) {
                  const apRes = resolve(apObj.value.entries.get('Resources')) || page.resources;
                  lines.push(
                    ...extractTextFromContentStream(
                      apBytes.toString('latin1'),
                      apRes,
                      resolve,
                      getObj,
                      visitedXObjects,
                    ),
                  );
                }
              }
            }
          }
        }
      }
    }

    pages.push({
      pageNumber: page.pageNumber,
      refKey: page.refKey,
      lines,
      text: lines.join('\n'),
      links: pageLinks,
    });
  }

  // Inspect /Outlines bookmarks tree
  const outlineItems = [];
  let pageModeOpensOutlines = false;
  if (catalog?.type === 'dict') {
    const pageModeVal = resolve(catalog.entries.get('PageMode'));
    if (pageModeVal?.type === 'name' && pageModeVal.value === 'UseOutlines') {
      pageModeOpensOutlines = true;
    }

    const outlinesRef = catalog.entries.get('Outlines');
    const outlinesDict = resolve(outlinesRef);
    if (outlinesDict?.type === 'dict') {
      const visitedOutlines = new Set();
      const walkOutline = (nodeRefOrDict, depth) => {
        let cur = nodeRefOrDict;
        while (cur) {
          const curKey = cur.type === 'ref' ? cur.key : null;
          if (curKey) {
            if (visitedOutlines.has(curKey)) break;
            visitedOutlines.add(curKey);
          }
          const dict = resolve(cur);
          if (dict?.type !== 'dict') break;

          const titleVal = resolve(dict.entries.get('Title'));
          const title = titleVal?.type === 'string' ? titleVal.text.trim() : '';
          const destInfo = inspectActionOrDest(dict, pageRefToNumber, resolve);

          outlineItems.push({
            title: title || '(Untitled Bookmark)',
            depth,
            targetPage: destInfo.targetPage,
            kind: destInfo.kind,
            valid: destInfo.valid,
          });

          if (dict.entries.has('First')) {
            walkOutline(dict.entries.get('First'), depth + 1);
          }
          cur = dict.entries.get('Next') ?? null;
        }
      };

      if (outlinesDict.entries.has('First')) {
        walkOutline(outlinesDict.entries.get('First'), 0);
      }
    }
  }

  // Inspect /Info metadata dictionary
  const infoFields = [];
  const infoDict = infoRef ? resolve(infoRef) : null;
  if (infoDict?.type === 'dict') {
    const seenKeys = new Set();
    const orderedKeys = [
      ...STANDARD_INFO_ORDER.filter((k) => infoDict.entries.has(k)),
      ...[...infoDict.entries.keys()].filter((k) => !STANDARD_INFO_ORDER.includes(k)),
    ];

    for (const key of orderedKeys) {
      if (seenKeys.has(key)) continue;
      seenKeys.add(key);
      const val = resolve(infoDict.entries.get(key));
      let strVal = '';
      if (val?.type === 'string') {
        strVal = val.text.trim();
      } else if (val?.type === 'name') {
        strVal = val.value.trim();
      } else if (val?.type === 'number' || val?.type === 'boolean') {
        strVal = String(val.value);
      }
      if (strVal.length > 0) {
        infoFields.push({ key, value: strVal });
      }
    }
  }

  // Inspect XMP /Metadata streams
  const xmpStreamKeys = new Set();
  const xmpFields = [];
  const seenXmpTags = new Set();

  const inspectXmpBytes = (bytes) => {
    const xml = bytes.toString('utf8');
    for (const f of extractXmpFields(xml)) {
      if (!seenXmpTags.has(f.tag)) {
        seenXmpTags.add(f.tag);
        xmpFields.push(f);
      }
    }
  };

  if (catalog?.type === 'dict' && catalog.entries.has('Metadata')) {
    const metaRef = catalog.entries.get('Metadata');
    if (metaRef?.type === 'ref') {
      const metaObj = getObj(metaRef.key);
      if (metaObj) {
        xmpStreamKeys.add(metaObj.key);
        if (metaObj.streamBytes) {
          const decoded = decompressStream(metaObj.streamBytes, metaObj.value, resolve) ?? metaObj.streamBytes;
          inspectXmpBytes(decoded);
        }
      }
    }
  }

  for (const obj of objMap.values()) {
    if (xmpStreamKeys.has(obj.key)) continue;
    if (obj.value?.type === 'dict' && obj.streamBytes) {
      const typeVal = resolve(obj.value.entries.get('Type'));
      const subtypeVal = resolve(obj.value.entries.get('Subtype'));
      const isMetadataObj =
        (typeVal?.type === 'name' && typeVal.value === 'Metadata') ||
        (subtypeVal?.type === 'name' && subtypeVal.value === 'XML');

      if (isMetadataObj) {
        xmpStreamKeys.add(obj.key);
        const decoded = decompressStream(obj.streamBytes, obj.value, resolve) ?? obj.streamBytes;
        inspectXmpBytes(decoded);
      } else {
        // Also check raw or inflated stream for surviving unreferenced XMP packets
        const rawProbe = obj.streamBytes.toString('latin1');
        if (/<x:xmpmeta[\s>]/i.test(rawProbe)) {
          xmpStreamKeys.add(obj.key);
          inspectXmpBytes(obj.streamBytes);
        } else {
          const inflated = decompressStream(obj.streamBytes, obj.value, resolve);
          if (inflated && /<x:xmpmeta[\s>]/i.test(inflated.toString('latin1'))) {
            xmpStreamKeys.add(obj.key);
            inspectXmpBytes(inflated);
          }
        }
      }
    }
  }

  return {
    pdfVersion,
    byteLength: buf.byteLength,
    pageCount: pages.length,
    pages,
    links: allLinks,
    outlines: {
      count: outlineItems.length,
      topLevelCount: outlineItems.filter((item) => item.depth === 0).length,
      brokenCount: outlineItems.filter((item) => !item.valid).length,
      pageModeOpensOutlines,
      items: outlineItems,
    },
    metadata: {
      infoFields,
      hasXmpStream: xmpStreamKeys.size > 0,
      xmpStreamCount: xmpStreamKeys.size,
      xmpFields,
    },
  };
}
