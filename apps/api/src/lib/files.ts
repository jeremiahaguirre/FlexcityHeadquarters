/**
 * Uploaded files: the one list of accepted types, how a file's real type is found, the name it is
 * kept and downloaded under, and the headers every file answer carries.
 *
 * Files never touch a disk: they are encrypted into the database (or, for logos, kept as bytes in it)
 * and only ever sent back through these headers, so nothing uploaded can run on our side or in a browser.
 */
import { crc32, inflateSync } from 'node:zlib';
import type { Response } from 'express';

/** Every type any upload accepts. Each upload narrows this further (a résumé is PDF only, a logo is an image). */
export const FILE_TYPES = { 'application/pdf': 'pdf', 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp' } as const;
export type FileType = keyof typeof FILE_TYPES;

/** The file's real type from its first bytes, never the name or the browser's claim. Null = not accepted. */
export function sniff(b: Buffer): FileType | null {
  if (b.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

/** Channels of each PNG colour type, and the bit depths it may have. */
const PNG_COLOURS: Record<number, { channels: number; depths: number[] }> = {
  0: { channels: 1, depths: [1, 2, 4, 8, 16] },
  2: { channels: 3, depths: [8, 16] },
  3: { channels: 1, depths: [1, 2, 4, 8] },
  4: { channels: 2, depths: [8, 16] },
  6: { channels: 4, depths: [8, 16] },
};

function pngChunk(type: string, data: Buffer): Buffer {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length);
  head.write(type, 4, 'latin1');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])));
  return Buffer.concat([head, data, crc]);
}

/**
 * A PNG that is safe to draw, or null: whole, not interlaced, at most `maxPixels`, and holding exactly the
 * rows its header declares. A few hundred bytes can claim 20,000 × 20,000 pixels, or unpack to far more than
 * they claim, so nothing is unpacked past the size the header gives. What comes back holds only the header,
 * palette, transparency and pixels that were checked: text, animation and unknown parts are left out.
 */
export function drawablePng(b: Buffer, maxPixels: number): Buffer | null {
  if (sniff(b) !== 'image/png') return null;
  const once = new Map<string, Buffer>();
  const pixels: Buffer[] = [];
  let ended = false;
  for (let at = 8; !ended && at + 12 <= b.length; ) {
    const length = b.readUInt32BE(at);
    const type = b.toString('latin1', at + 4, at + 8);
    if (at + 12 + length > b.length || (at === 8 && type !== 'IHDR')) return null;
    const data = b.subarray(at + 8, at + 8 + length);
    if (type === 'IDAT') pixels.push(data);
    else if (type === 'IHDR' || type === 'PLTE' || type === 'tRNS') {
      if (once.has(type)) return null;
      once.set(type, data);
    } else if (type === 'IEND') ended = true;
    at += 12 + length;
  }
  const header = once.get('IHDR');
  const palette = once.get('PLTE');
  const transparency = once.get('tRNS');
  if (!ended || !header || header.length !== 13) return null;
  const [width, height, depth, colour] = [header.readUInt32BE(0), header.readUInt32BE(4), header[8]!, PNG_COLOURS[header[9]!]];
  // Bytes 10 to 12: compression, filter and interlace methods, all 0.
  if (!width || !height || width * height > maxPixels || !colour?.depths.includes(depth) || header[10] || header[11] || header[12]) return null;
  if (header[9] === 3 && !palette) return null;
  if (palette && (!palette.length || palette.length > 768 || palette.length % 3)) return null;
  // Transparency exists only for these colour types, at these lengths. PDFKit's reader doesn't skip any other, so
  // what is inside would be read as more parts, a second header included.
  if (transparency && !(header[9] === 3 ? transparency.length <= palette!.length / 3 : transparency.length === { 0: 2, 2: 6 }[header[9]!])) return null;
  const rowBytes = 1 + Math.ceil((width * depth * colour.channels) / 8);
  const packed = Buffer.concat(pixels);
  try {
    const rows = inflateSync(packed, { maxOutputLength: height * rowBytes });
    if (rows.length !== height * rowBytes) return null;
    // Each row starts with its filter: 0 to 4.
    for (let i = 0; i < rows.length; i += rowBytes) if (rows[i]! > 4) return null;
  } catch {
    return null; // damaged, or more than it declared
  }
  return Buffer.concat([
    b.subarray(0, 8),
    pngChunk('IHDR', header),
    ...(palette ? [pngChunk('PLTE', palette)] : []),
    ...(transparency ? [pngChunk('tRNS', transparency)] : []),
    pngChunk('IDAT', packed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * The name a file is kept and downloaded under: the person's name for it, reduced to plain letters,
 * digits and a few marks, with whatever extension they gave replaced by the one for its real type.
 * "payslip.pdf.html" holding a PDF becomes "payslip.pdf.pdf"; it can never come back as .html or .exe.
 * (Files are stored by a random id; this is only the label.)
 */
export function storedName(original: string, type: FileType): string {
  const ext = FILE_TYPES[type];
  const base = original
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/^.*[/\\]/, '') // a path's last part only
    .replace(/\.[^.]*$/, '')
    .replace(/[^\w.\- ()]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[.\s_-]+|[.\s_-]+$/g, '')
    .slice(0, 120);
  return `${base || 'file'}.${ext}`;
}

/** Nothing in an answer carrying a file may run: no scripts, no plug-ins, no forms, not framed. */
export const FILE_CSP = "default-src 'none'; sandbox; frame-ancestors 'none'";

/** Headers for sending a stored file back: a download (never shown in the page), its real type, nothing runnable. */
export function sendFile(res: Response, file: Buffer, opts: { type: FileType; name: string }) {
  res.setHeader('Content-Type', opts.type);
  res.setHeader('Content-Disposition', `attachment; filename="${storedName(opts.name, opts.type)}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Security-Policy', FILE_CSP);
  res.send(file);
}
