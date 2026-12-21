import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8');
    const compressed = zlib.deflateRawSync(raw);
    const crc = crc32(raw);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8); // deflate
    local.writeUInt16LE(0, 10);
    local.writeUInt16LE(0, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    local.writeUInt16LE(0, 28);
    localParts.push(local, nameBuf, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(0, 12);
    central.writeUInt16LE(0, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBuf);

    offset += local.length + nameBuf.length + compressed.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function xmlEsc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function pdfEsc(str) {
  return String(str ?? '')
    .replace(/[^\x20-\x7E]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

function wrapText(text, maxChars = 86) {
  const words = String(text || '').replace(/\s+/g, ' ').trim().split(' ').filter(Boolean);
  const lines = [];
  let line = '';
  for (const w of words) {
    if (!line) {
      line = w;
    } else if (line.length + 1 + w.length <= maxChars) {
      line += ` ${w}`;
    } else {
      lines.push(line);
      line = w;
    }
  }
  if (line) lines.push(line);
  return lines.length ? lines : [''];
}

function normalizeSections(input = {}) {
  const raw = Array.isArray(input.sections) ? input.sections : Array.isArray(input.slides) ? input.slides : [];
  if (!raw.length && input.body) {
    return [{ heading: input.title || 'Overview', body: String(input.body), bullets: [] }];
  }
  return raw.map((s, idx) => ({
    heading: String(s?.heading || s?.title || `Section ${idx + 1}`).trim(),
    body: String(s?.body || s?.text || '').trim(),
    bullets: Array.isArray(s?.bullets) ? s.bullets.map((b) => String(b).trim()).filter(Boolean) : [],
    table: Array.isArray(s?.table) ? s.table : null,
  }));
}

export function generatePdfBuffer({ title = 'Document', subtitle = '', author = 'Kestrel', sections = [] }) {
  const pages = [];
  let ops = [];
  let y = 740;

  const newPage = () => {
    if (ops.length) pages.push(ops.join('\n'));
    ops = [];
    y = 748;
  };

  const ensureSpace = (needed = 24) => {
    if (y - needed < 56) newPage();
  };

  // Title block
  ops.push('BT', '/F2 20 Tf', `54 ${y} Td`, `(${pdfEsc(title)}) Tj`, 'ET');
  y -= 24;
  if (subtitle) {
    ops.push('BT', '/F1 11 Tf', `54 ${y} Td`, `(${pdfEsc(subtitle)}) Tj`, 'ET');
    y -= 18;
  }
  ops.push('0.75 0.75 0.75 RG', `54 ${y} m 558 ${y} l S`, '0 0 0 RG');
  y -= 22;

  for (const sec of sections) {
    ensureSpace(44);
    ops.push('BT', '/F2 13 Tf', `54 ${y} Td`, `(${pdfEsc(sec.heading)}) Tj`, 'ET');
    y -= 18;

    if (sec.body) {
      for (const para of sec.body.split(/\n+/)) {
        for (const line of wrapText(para, 84)) {
          ensureSpace(16);
          ops.push('BT', '/F1 10.5 Tf', `54 ${y} Td`, `(${pdfEsc(line)}) Tj`, 'ET');
          y -= 14;
        }
        y -= 4;
      }
    }

    for (const bullet of sec.bullets) {
      const wrapped = wrapText(bullet, 80);
      wrapped.forEach((line, i) => {
        ensureSpace(15);
        const prefix = i === 0 ? '* ' : '  ';
        ops.push('BT', '/F1 10.5 Tf', `64 ${y} Td`, `(${pdfEsc(prefix + line)}) Tj`, 'ET');
        y -= 14;
      });
    }

    if (Array.isArray(sec.table)) {
      for (const row of sec.table) {
        const rowText = (Array.isArray(row) ? row : [row]).map((c) => String(c ?? '')).join('  |  ');
        for (const line of wrapText(rowText, 82)) {
          ensureSpace(15);
          ops.push('BT', '/F1 9.5 Tf', `60 ${y} Td`, `(${pdfEsc(line)}) Tj`, 'ET');
          y -= 13;
        }
      }
    }
    y -= 10;
  }

  if (ops.length || !pages.length) pages.push(ops.join('\n'));

  // Build PDF objects: 1=Catalog, 2=Pages, 3=Helvetica, 4=Helvetica-Bold, then per-page [Page, Content]
  const objects = [];
  const pageIds = [];
  let nextId = 5;
  for (let i = 0; i < pages.length; i += 1) {
    const pageId = nextId;
    const contentId = nextId + 1;
    nextId += 2;
    pageIds.push({ pageId, contentId, stream: `${pages[i]}\nBT /F1 9 Tf 54 30 Td (${pdfEsc(`${author} - Page ${i + 1} of ${pages.length}`)}) Tj ET` });
  }

  objects.push(`1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n`);
  objects.push(`2 0 obj\n<< /Type /Pages /Kids [${pageIds.map((p) => `${p.pageId} 0 R`).join(' ')}] /Count ${pageIds.length} >>\nendobj\n`);
  objects.push(`3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n`);
  objects.push(`4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n`);

  for (const p of pageIds) {
    objects.push(
      `${p.pageId} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ${p.contentId} 0 R >>\nendobj\n`
    );
    const len = Buffer.byteLength(p.stream, 'utf8');
    objects.push(`${p.contentId} 0 obj\n<< /Length ${len} >>\nstream\n${p.stream}\nendstream\nendobj\n`);
  }

  const chunks = ['%PDF-1.4\n'];
  const offsets = [0];
  let cursor = Buffer.byteLength(chunks[0], 'utf8');
  for (const obj of objects) {
    offsets.push(cursor);
    chunks.push(obj);
    cursor += Buffer.byteLength(obj, 'utf8');
  }

  const xrefOffset = cursor;
  const xrefLines = [`xref\n0 ${offsets.length}\n0000000000 65535 f \n`];
  for (let i = 1; i < offsets.length; i += 1) {
    xrefLines.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  }
  const trailer = `trailer\n<< /Size ${offsets.length} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return { buffer: Buffer.from(chunks.join('') + xrefLines.join('') + trailer, 'utf8'), count: pages.length };
}

function buildPptxParagraphs(lines, fontSizePt = 18, bold = false, color = '1E293B') {
  return lines
    .map(
      (line) => `<a:p><a:r><a:rPr lang="en-US" sz="${fontSizePt * 100}" b="${bold ? 1 : 0}" dirty="0"><a:solidFill><a:srgbClr val="${color}"/></a:solidFill></a:rPr><a:t>${xmlEsc(line)}</a:t></a:r></a:p>`
    )
    .join('');
}

function makeSlideXml(title, bodyParagraphsXml, isTitleSlide = false) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld>
    <p:spTree>
      <p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr>
      <p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="2" name="Title"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="${isTitleSlide ? '2100000' : '457200'}"/><a:ext cx="7772400" cy="914400"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr/><a:lstStyle/>${buildPptxParagraphs([title], isTitleSlide ? 34 : 24, true, '0F172A')}</p:txBody>
      </p:sp>
      <p:sp>
        <p:nvSpPr><p:cNvPr id="3" name="Content"/><p:cNvSpPr><a:spLocks noGrp="1"/></p:cNvSpPr><p:nvPr/></p:nvSpPr>
        <p:spPr><a:xfrm><a:off x="685800" y="${isTitleSlide ? '3200000' : '1500000'}"/><a:ext cx="7772400" cy="4500000"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr>
        <p:txBody><a:bodyPr wrap="square"/><a:lstStyle/>${bodyParagraphsXml}</p:txBody>
      </p:sp>
    </p:spTree>
  </p:cSld>
</p:sld>`;
}

export function generatePptxBuffer({ title = 'Presentation', subtitle = '', sections = [] }) {
  const slides = [];
  slides.push(
    makeSlideXml(
      title,
      buildPptxParagraphs([subtitle || 'Generated by Kestrel'], 18, false, '475569'),
      true
    )
  );

  for (const sec of sections) {
    const lines = [];
    if (sec.body) lines.push(...sec.body.split(/\n+/).filter(Boolean));
    for (const b of sec.bullets) lines.push(`• ${b}`);
    if (Array.isArray(sec.table)) {
      for (const row of sec.table) {
        lines.push((Array.isArray(row) ? row : [row]).join(' | '));
      }
    }
    slides.push(makeSlideXml(sec.heading, buildPptxParagraphs(lines.length ? lines : [''], 16, false, '1E293B'), false));
  }

  const contentTypesOverrides = slides
    .map((_, i) => `<Override PartName="/ppt/slides/slide${i + 1}.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slide+xml"/>`)
    .join('');

  const sldIdLst = slides
    .map((_, i) => `<p:sldId id="${256 + i}" r:id="rId${i + 2}"/>`)
    .join('');

  const presRels = slides
    .map((_, i) => `<Relationship Id="rId${i + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide" Target="slides/slide${i + 1}.xml"/>`)
    .join('');

  const entries = [
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/ppt/presentation.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.presentation.main+xml"/>
  <Override PartName="/ppt/slideMasters/slideMaster1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideMaster+xml"/>
  <Override PartName="/ppt/slideLayouts/slideLayout1.xml" ContentType="application/vnd.openxmlformats-officedocument.presentationml.slideLayout+xml"/>
  ${contentTypesOverrides}
</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="ppt/presentation.xml"/>
</Relationships>`,
    },
    {
      name: 'ppt/presentation.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:presentation xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst>
  <p:sldIdLst>${sldIdLst}</p:sldIdLst>
  <p:sldSz cx="9144000" cy="6858000" type="screen4x3"/>
  <p:notesSz cx="6858000" cy="9144000"/>
</p:presentation>`,
    },
    {
      name: 'ppt/_rels/presentation.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="slideMasters/slideMaster1.xml"/>
  ${presRels}
</Relationships>`,
    },
    {
      name: 'ppt/slideMasters/slideMaster1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldMaster xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
  <p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>
  <p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst>
</p:sldMaster>`,
    },
    {
      name: 'ppt/slideMasters/_rels/slideMaster1.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`,
    },
    {
      name: 'ppt/slideLayouts/slideLayout1.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sldLayout xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" type="blank">
  <p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/></p:spTree></p:cSld>
</p:sldLayout>`,
    },
    {
      name: 'ppt/slideLayouts/_rels/slideLayout1.xml.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideMaster" Target="../slideMasters/slideMaster1.xml"/>
</Relationships>`,
    },
  ];

  slides.forEach((xml, i) => {
    entries.push({ name: `ppt/slides/slide${i + 1}.xml`, data: xml });
    entries.push({
      name: `ppt/slides/_rels/slide${i + 1}.xml.rels`,
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/slideLayout" Target="../slideLayouts/slideLayout1.xml"/>
</Relationships>`,
    });
  });

  return { buffer: buildZip(entries), count: slides.length };
}

export function generateDocxBuffer({ title = 'Document', subtitle = '', sections = [] }) {
  const paras = [
    `<w:p><w:r><w:rPr><w:b/><w:sz w="36"/></w:rPr><w:t>${xmlEsc(title)}</w:t></w:r></w:p>`,
  ];
  if (subtitle) {
    paras.push(`<w:p><w:r><w:rPr><w:i/><w:sz w="24"/></w:rPr><w:t>${xmlEsc(subtitle)}</w:t></w:r></w:p>`);
  }
  for (const sec of sections) {
    paras.push(`<w:p><w:r><w:rPr><w:b/><w:sz w="28"/></w:rPr><w:t>${xmlEsc(sec.heading)}</w:t></w:r></w:p>`);
    if (sec.body) {
      for (const line of sec.body.split(/\n+/).filter(Boolean)) {
        paras.push(`<w:p><w:r><w:t>${xmlEsc(line)}</w:t></w:r></w:p>`);
      }
    }
    for (const b of sec.bullets) {
      paras.push(`<w:p><w:r><w:t>• ${xmlEsc(b)}</w:t></w:r></w:p>`);
    }
  }
  const entries = [
    {
      name: '[Content_Types].xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
    },
    {
      name: '_rels/.rels',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
    },
    {
      name: 'word/document.xml',
      data: `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${paras.join('')}<w:sectPr/></w:body>
</w:document>`,
    },
  ];
  return { buffer: buildZip(entries), count: sections.length + 1 };
}

export function createDocumentFile(resolvedPath, input = {}) {
  const ext = path.extname(resolvedPath).toLowerCase().replace('.', '');
  const format = String(input.format || ext || 'pdf').toLowerCase().replace(/^\./, '');
  const title = String(input.title || path.basename(resolvedPath, path.extname(resolvedPath)) || 'Document').trim();
  const subtitle = String(input.subtitle || '').trim();
  const author = String(input.author || 'Kestrel').trim();
  const sections = normalizeSections(input);

  fs.mkdirSync(path.dirname(resolvedPath), { recursive: true });

  if (format === 'pdf') {
    const out = generatePdfBuffer({ title, subtitle, author, sections });
    fs.writeFileSync(resolvedPath, out.buffer);
    return { format: 'pdf', bytes: out.buffer.length, count: out.count };
  }

  if (format === 'pptx' || format === 'ppt') {
    const out = generatePptxBuffer({ title, subtitle, sections });
    fs.writeFileSync(resolvedPath, out.buffer);
    return { format: 'pptx', bytes: out.buffer.length, count: out.count };
  }

  if (format === 'docx' || format === 'doc') {
    const out = generateDocxBuffer({ title, subtitle, sections });
    fs.writeFileSync(resolvedPath, out.buffer);
    return { format: 'docx', bytes: out.buffer.length, count: out.count };
  }

  if (format === 'csv') {
    const rows = [];
    for (const sec of sections) {
      if (Array.isArray(sec.table)) {
        for (const r of sec.table) {
          rows.push((Array.isArray(r) ? r : [r]).map((c) => `"${String(c ?? '').replace(/"/g, '""')}"`).join(','));
        }
      } else {
        rows.push(`"${sec.heading.replace(/"/g, '""')}","${(sec.body || sec.bullets.join('; ')).replace(/"/g, '""')}"`);
      }
    }
    const text = rows.join('\n') + '\n';
    fs.writeFileSync(resolvedPath, text, 'utf8');
    return { format: 'csv', bytes: Buffer.byteLength(text, 'utf8'), count: rows.length };
  }

  if (format === 'html') {
    const body = sections
      .map(
        (s) =>
          `<section><h2>${xmlEsc(s.heading)}</h2>${s.body ? `<p>${xmlEsc(s.body)}</p>` : ''}${
            s.bullets.length ? `<ul>${s.bullets.map((b) => `<li>${xmlEsc(b)}</li>`).join('')}</ul>` : ''
          }</section>`
      )
      .join('\n');
    const html = `<!doctype html><html><head><meta charset="utf-8"><title>${xmlEsc(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:820px;margin:40px auto;padding:0 20px;line-height:1.6;color:#111}h1{margin-bottom:4px}p.sub{color:#555;margin-top:0}section{margin-top:24px}</style></head><body><h1>${xmlEsc(title)}</h1>${subtitle ? `<p class="sub">${xmlEsc(subtitle)}</p>` : ''}${body}</body></html>`;
    fs.writeFileSync(resolvedPath, html, 'utf8');
    return { format: 'html', bytes: Buffer.byteLength(html, 'utf8'), count: sections.length };
  }

  const md = [
    `# ${title}`,
    subtitle ? `_${subtitle}_` : '',
    ...sections.flatMap((s) => [
      `\n## ${s.heading}`,
      s.body || '',
      ...s.bullets.map((b) => `- ${b}`),
    ]),
  ]
    .filter(Boolean)
    .join('\n');
  fs.writeFileSync(resolvedPath, md, 'utf8');
  return { format: 'md', bytes: Buffer.byteLength(md, 'utf8'), count: sections.length };
}
