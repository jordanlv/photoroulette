// Pure-JS ISO/IEC 18004 QR Code generator (Byte mode, EC Level M, Versions 1-10)
// Produces matrix, SVG, and compact UTF-8 terminal output with zero dependencies.

const ALIGNMENT_PATTERNS = {
  1: [],
  2: [6, 18],
  3: [6, 22],
  4: [6, 26],
  5: [6, 30],
  6: [6, 34],
  7: [6, 22, 38],
  8: [6, 24, 42],
  9: [6, 26, 46],
  10: [6, 28, 50],
};

// Error Correction Level M block definitions: [ecPerBlock, [[count, dataCodewords], ...]]
const EC_M_SPECS = {
  1: [10, [[1, 16]]],
  2: [16, [[1, 28]]],
  3: [26, [[1, 44]]],
  4: [18, [[2, 32]]],
  5: [24, [[2, 43]]],
  6: [16, [[4, 27]]],
  7: [18, [[4, 31]]],
  8: [22, [[2, 38], [2, 39]]],
  9: [22, [[3, 36], [2, 37]]],
  10: [26, [[4, 43], [1, 44]]],
};

// Precompute GF(256) tables with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255];
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

function rsGeneratorPoly(degree) {
  let poly = [1];
  for (let i = 0; i < degree; i++) {
    const next = new Array(poly.length + 1).fill(0);
    const factor = GF_EXP[i];
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeEc(data, ecCount) {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    for (let j = 0; j < ecCount - 1; j++) {
      rem[j] = rem[j + 1];
    }
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] ^= gfMul(gen[j + 1], factor);
      }
    }
  }
  return rem;
}

function chooseVersion(byteLen) {
  for (let v = 1; v <= 10; v++) {
    const [, groups] = EC_M_SPECS[v];
    const dataCapacity = groups.reduce((sum, [cnt, dcw]) => sum + cnt * dcw, 0);
    const countBits = v <= 9 ? 8 : 16;
    const neededBits = 4 + countBits + byteLen * 8;
    if (neededBits <= dataCapacity * 8) {
      return { version: v, dataCapacity };
    }
  }
  throw new Error(`QR payload too long (${byteLen} bytes, max 213)`);
}

function encodeCodewords(bytes, version, dataCapacity) {
  const bits = [];
  const pushBits = (val, len) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Byte mode indicator (0100)
  pushBits(0b0100, 4);
  pushBits(bytes.length, version <= 9 ? 8 : 16);
  for (const b of bytes) {
    pushBits(b, 8);
  }

  const maxBits = dataCapacity * 8;
  // Terminator (up to 4 zeros)
  const term = Math.min(4, maxBits - bits.length);
  for (let i = 0; i < term; i++) bits.push(0);
  // Byte align
  while (bits.length % 8 !== 0) bits.push(0);

  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) byte = (byte << 1) | bits[i + j];
    codewords.push(byte);
  }

  const pads = [0xec, 0x11];
  let padIdx = 0;
  while (codewords.length < dataCapacity) {
    codewords.push(pads[padIdx]);
    padIdx ^= 1;
  }

  const [ecPerBlock, groups] = EC_M_SPECS[version];
  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (const [count, dcw] of groups) {
    for (let i = 0; i < count; i++) {
      const block = codewords.slice(offset, offset + dcw);
      offset += dcw;
      dataBlocks.push(block);
      ecBlocks.push(rsComputeEc(block, ecPerBlock));
    }
  }

  // Interleave data codewords, then EC codewords
  const finalCodewords = [];
  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) finalCodewords.push(block[i]);
    }
  }
  for (let i = 0; i < ecPerBlock; i++) {
    for (const block of ecBlocks) {
      finalCodewords.push(block[i]);
    }
  }

  return finalCodewords;
}

function buildBaseMatrix(version) {
  const size = version * 4 + 17;
  const modules = Array.from({ length: size }, () => new Uint8Array(size));
  const isFunc = Array.from({ length: size }, () => new Uint8Array(size));

  const setFunc = (r, c, val) => {
    if (r < 0 || r >= size || c < 0 || c >= size) return;
    modules[r][c] = val ? 1 : 0;
    isFunc[r][c] = 1;
  };

  // Finder patterns + separators
  const drawFinder = (top, left) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const r = top + dr;
        const c = left + dc;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6;
        const onBorder = dr === 0 || dr === 6 || dc === 0 || dc === 6;
        const inCore = dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4;
        setFunc(r, c, inOuter && (onBorder || inCore));
      }
    }
  };

  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    const dark = i % 2 === 0;
    setFunc(6, i, dark);
    setFunc(i, 6, dark);
  }

  // Alignment patterns
  const centers = ALIGNMENT_PATTERNS[version];
  for (const cr of centers) {
    for (const cc of centers) {
      // Skip corners overlapping finders
      if ((cr === 6 && cc === 6) || (cr === 6 && cc === size - 7) || (cr === size - 7 && cc === 6)) {
        continue;
      }
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
          setFunc(cr + dr, cc + dc, dark);
        }
      }
    }
  }

  // Reserve format info areas + dark module
  for (let i = 0; i <= 8; i++) {
    if (!isFunc[8][i]) setFunc(8, i, false);
    if (!isFunc[i][8]) setFunc(i, 8, false);
  }
  for (let i = size - 8; i < size; i++) {
    setFunc(8, i, false);
    setFunc(i, 8, false);
  }
  setFunc(size - 8, 8, true);

  // Version info (versions >= 7)
  if (version >= 7) {
    let rem = version;
    for (let i = 0; i < 12; i++) {
      rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25);
    }
    const versionBits = (version << 12) | rem;
    for (let i = 0; i < 18; i++) {
      const dark = ((versionBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, dark);
      setFunc(a, b, dark);
    }
  }

  return { size, modules, isFunc };
}

function placeData(size, modules, isFunc, codewords) {
  const bits = [];
  for (const cw of codewords) {
    for (let i = 7; i >= 0; i--) {
      bits.push((cw >>> i) & 1);
    }
  }

  let bitIdx = 0;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5; // skip vertical timing column
    for (let vert = 0; vert < size; vert++) {
      const r = upward ? size - 1 - vert : vert;
      for (let j = 0; j < 2; j++) {
        const c = right - j;
        if (!isFunc[r][c]) {
          modules[r][c] = bitIdx < bits.length ? bits[bitIdx++] : 0;
        }
      }
    }
    upward = !upward;
  }
}

function maskCondition(mask, r, c) {
  switch (mask) {
    case 0: return (r + c) % 2 === 0;
    case 1: return r % 2 === 0;
    case 2: return c % 3 === 0;
    case 3: return (r + c) % 3 === 0;
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
    case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
    default: return false;
  }
}

function formatBitsForMask(mask) {
  // EC Level M = 0b00
  const data = (0b00 << 3) | mask;
  let rem = data;
  for (let i = 0; i < 10; i++) {
    rem = (rem << 1) ^ ((rem >>> 9) * 0x537);
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function applyFormatBits(size, modules, mask) {
  const fmt = formatBitsForMask(mask);
  const bit = (i) => (fmt >>> i) & 1;

  // Top-left horizontal: row 8, cols 0..5, 7, 8 -> bits 14..7
  const tlCols = [0, 1, 2, 3, 4, 5, 7, 8];
  for (let i = 0; i < 8; i++) {
    modules[8][tlCols[i]] = bit(14 - i);
  }
  // Top-left vertical: col 8, rows 7, 5..0 -> bits 6..0
  const tlRows = [7, 5, 4, 3, 2, 1, 0];
  for (let i = 0; i < 7; i++) {
    modules[tlRows[i]][8] = bit(6 - i);
  }

  // Bottom-left vertical: col 8, rows size-1..size-7 -> bits 14..8
  for (let i = 0; i < 7; i++) {
    modules[size - 1 - i][8] = bit(14 - i);
  }
  // Top-right horizontal: row 8, cols size-8..size-1 -> bits 7..0
  for (let i = 0; i < 8; i++) {
    modules[8][size - 8 + i] = bit(7 - i);
  }
}

function computePenalty(size, modules) {
  let penalty = 0;

  // Rule 1: 5+ consecutive same-colored modules in row/col
  for (let r = 0; r < size; r++) {
    let runColor = modules[r][0];
    let runLen = 1;
    for (let c = 1; c < size; c++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < size; c++) {
    let runColor = modules[0][c];
    let runLen = 1;
    for (let r = 1; r < size; r++) {
      if (modules[r][c] === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = modules[r][c];
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 blocks of same color
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = modules[r][c];
      if (v === modules[r][c + 1] && v === modules[r + 1][c] && v === modules[r + 1][c + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 3: Finder-like 1:1:3:1:1 with 4 light modules on either side
  const isPat = (arr, start) => {
    const a =
      arr[start] === 1 && arr[start + 1] === 0 && arr[start + 2] === 1 &&
      arr[start + 3] === 1 && arr[start + 4] === 1 && arr[start + 5] === 0 &&
      arr[start + 6] === 1 && arr[start + 7] === 0 && arr[start + 8] === 0 &&
      arr[start + 9] === 0 && arr[start + 10] === 0;
    const b =
      arr[start] === 0 && arr[start + 1] === 0 && arr[start + 2] === 0 &&
      arr[start + 3] === 0 && arr[start + 4] === 1 && arr[start + 5] === 0 &&
      arr[start + 6] === 1 && arr[start + 7] === 1 && arr[start + 8] === 1 &&
      arr[start + 9] === 0 && arr[start + 10] === 1;
    return a || b;
  };
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      if (isPat(modules[r], c)) penalty += 40;
    }
  }
  const colBuf = new Uint8Array(size);
  for (let c = 0; c < size; c++) {
    for (let r = 0; r < size; r++) colBuf[r] = modules[r][c];
    for (let r = 0; r <= size - 11; r++) {
      if (isPat(colBuf, r)) penalty += 40;
    }
  }

  // Rule 4: Dark/light balance
  let dark = 0;
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) dark += modules[r][c];
  }
  const pct = (dark * 100) / (size * size);
  const k = Math.floor(Math.abs(pct - 50) / 5);
  penalty += k * 10;

  return penalty;
}

export function generateQrMatrix(text) {
  const bytes = Buffer.from(String(text), 'utf8');
  const { version, dataCapacity } = chooseVersion(bytes.length);
  const codewords = encodeCodewords(bytes, version, dataCapacity);
  const { size, modules: baseModules, isFunc } = buildBaseMatrix(version);
  placeData(size, baseModules, isFunc, codewords);

  let bestMask = 0;
  let bestPenalty = Infinity;
  let bestModules = null;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = baseModules.map((row) => Uint8Array.from(row));
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r][c] && maskCondition(mask, r, c)) {
          candidate[r][c] ^= 1;
        }
      }
    }
    applyFormatBits(size, candidate, mask);
    const p = computePenalty(size, candidate);
    if (p < bestPenalty) {
      bestPenalty = p;
      bestMask = mask;
      bestModules = candidate;
    }
  }

  return { version, mask: bestMask, size, modules: bestModules };
}

export function generateQrSvg(text, { quietZone = 3, dark = '#111118', light = '#ffffff' } = {}) {
  const { size, modules } = generateQrMatrix(text);
  const total = size + quietZone * 2;
  const paths = [];
  for (let r = 0; r < size; r++) {
    for (let c = 0; c < size; c++) {
      if (modules[r][c]) {
        paths.push(`M${c + quietZone},${r + quietZone}h1v1h-1z`);
      }
    }
  }
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="QR Code">` +
    `<rect width="${total}" height="${total}" fill="${light}"/>` +
    `<path d="${paths.join('')}" fill="${dark}"/>` +
    `</svg>`
  );
}

export function generateQrTerminal(text) {
  const { size, modules } = generateQrMatrix(text);
  const pad = 2;
  const total = size + pad * 2;
  const get = (r, c) => {
    const mr = r - pad;
    const mc = c - pad;
    if (mr < 0 || mr >= size || mc < 0 || mc >= size) return 0; // white border
    return modules[mr][mc];
  };
  const lines = [];
  // Invert for dark terminal: white background = full block, dark module = space
  for (let r = 0; r < total; r += 2) {
    let line = '';
    for (let c = 0; c < total; c++) {
      const topLight = !get(r, c);
      const botLight = r + 1 < total ? !get(r + 1, c) : true;
      if (topLight && botLight) line += '█';
      else if (topLight && !botLight) line += '▀';
      else if (!topLight && botLight) line += '▄';
      else line += ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}
