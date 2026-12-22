import { describe, expect, it } from 'vitest';
import { crc32, deflateSync } from 'node:zlib';
import { FILE_CSP, drawablePng, sniff, storedName } from '../../src/lib/files.js';
import type { ConsentRecord } from '../../src/generated/prisma/client.js';
import { consentCertificate } from '../../src/services/privacy/consentCertificate.js';

const chunk = (type: string, data: Buffer) => {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const n = (v: number) => Buffer.from(Uint32Array.of(v).buffer).reverse();
  return Buffer.concat([n(data.length), body, n(crc32(body))]);
};
/** An RGBA PNG that declares this size and holds these bytes of rows (by default, the right ones). */
const png = (width: number, height: number, { rows = Buffer.alloc(height * (1 + width * 4)), colour = 6, interlace = 0, data = deflateSync(rows) } = {}) => {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0);
  head.writeUInt32BE(height, 4);
  head.set([8, colour, 0, 0, interlace], 8);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), chunk('IDAT', data), chunk('IEND', Buffer.alloc(0))]);
};
/** The same image with more parts between its header and its pixels. */
const withParts = (file: Buffer, ...parts: Buffer[]) => Buffer.concat([file.subarray(0, 33), ...parts, file.subarray(33)]);
const headerOf = (file: Buffer) => file.subarray(8, 33);
const EXTRAS = withParts(png(6, 2), chunk('tEXt', Buffer.concat([Buffer.from('Comment\0'), Buffer.alloc(150_000, 0x61)])), chunk('acTL', Buffer.from('0000000200000000', 'hex')));
const DAMAGED: Array<[string, Buffer]> = [
  ['a header and nothing else', png(2, 2).subarray(0, 40)],
  ['data that isn’t compressed', png(2, 2, { data: Buffer.alloc(200, 7) })],
  ['too few rows', png(20, 20, { rows: Buffer.alloc(81) })],
  ['a row filter that doesn’t exist', png(1, 1, { rows: Buffer.from([9, 0, 0, 0, 0]) })],
  ['a colour type that doesn’t exist', png(2, 2, { colour: 5 })],
  ['a palette image without its palette', png(3, 2, { colour: 3, rows: Buffer.alloc(8) })],
  ['interlaced rows', png(2, 2, { interlace: 1 })],
  ['20,000 × 20,000 declared in a few hundred bytes', png(20_000, 20_000, { rows: Buffer.alloc(100) })],
  ['a second header that declares 20,000 × 20,000', withParts(png(1, 1), headerOf(png(20_000, 20_000, { rows: Buffer.alloc(1) })))],
  ['a palette of the wrong length', withParts(png(4, 1, { colour: 3, rows: Buffer.alloc(5) }), chunk('PLTE', Buffer.alloc(4)))],
  ['a header for 20,000 × 20,000 hidden in the transparency of a colour type that has none', withParts(png(40, 40), chunk('tRNS', Buffer.concat([Buffer.alloc(4), headerOf(png(20_000, 20_000, { rows: Buffer.alloc(1) })), Buffer.from([0, 0, 0, 0]), Buffer.from('abCd')])))],
  ['transparency on a colour type that has none', withParts(png(40, 40), chunk('tRNS', Buffer.alloc(6)))],
  ['more transparency than its palette has colours', withParts(png(4, 1, { colour: 3, rows: Buffer.alloc(5) }), chunk('PLTE', Buffer.alloc(6)), chunk('tRNS', Buffer.alloc(3)))],
  ['far more data than it declares', png(2, 2, { rows: Buffer.alloc(50_000_000) })],
];

describe('uploaded files', () => {
  it('accepts only PDF, PNG, JPEG and WebP, by their bytes', () => {
    expect(sniff(Buffer.from('%PDF-1.7\n'))).toBe('application/pdf');
    expect(sniff(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0]))).toBe('image/png');
    expect(sniff(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))).toBe('image/jpeg');
    expect(sniff(Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]))).toBe('image/webp');
    for (const bad of ['<html><script>alert(1)</script>', '<svg onload=alert(1)>', 'MZ\x90\x00', 'GIF89a', '#!/bin/sh', 'PK\x03\x04', '']) expect(sniff(Buffer.from(bad, 'latin1'))).toBeNull();
  });

  it('draws only a whole PNG that holds what it declares, within the limit, and nothing else in it', () => {
    for (const file of [png(600, 200), png(3, 2, { colour: 2, rows: Buffer.alloc(20) }), withParts(png(4, 1, { colour: 3, rows: Buffer.alloc(5) }), chunk('PLTE', Buffer.alloc(6)), chunk('tRNS', Buffer.alloc(1)))]) expect(drawablePng(file, 4_000_000)).toEqual(file);
    expect(drawablePng(EXTRAS, 100)).toEqual(png(6, 2));
    expect(drawablePng(png(10, 10), 99)).toBeNull();
    for (const [why, file] of DAMAGED) expect(drawablePng(file, 4_000_000), why).toBeNull();
  });

  it.each([['a good signature', png(600, 200)], ['a long text and an animation beside it', EXTRAS], ...DAMAGED])('a certificate is always finished: %s', async (_why, signature) => {
    const r = { id: 'x', version: '1', locale: 'en-CA', signedName: 'A', signedAt: new Date(0), textSha256: '', signatureSha256: '', choices: {}, agreement: null, signature } as unknown as ConsentRecord;
    const pdf = await consentCertificate(r, { name: 'A', email: null, organization: 'B' });
    expect(pdf.subarray(-6).toString()).toContain('%%EOF');
  }, 5_000);

  it('renames every file to a plain name with the extension of its real type', () => {
    expect(storedName('note.pdf', 'application/pdf')).toBe('note.pdf');
    expect(storedName('invoice.html', 'application/pdf')).toBe('invoice.pdf');
    expect(storedName('photo.pdf.exe', 'image/png')).toBe('photo.pdf.png');
    expect(storedName('scan.JPEG', 'image/jpeg')).toBe('scan.jpg');
    expect(storedName('../../etc/passwd', 'application/pdf')).toBe('passwd.pdf');
    expect(storedName('Reçu été "final"<script>.webp', 'image/webp')).toBe('Recu ete _final_script.webp');
    expect(storedName('C:\\Users\\me\\scan.png', 'image/png')).toBe('scan.png');
    expect(storedName('.htaccess', 'application/pdf')).toBe('file.pdf');
    expect(storedName('', 'image/png')).toBe('file.png');
    expect(storedName('a'.repeat(300) + '.pdf', 'application/pdf')).toHaveLength(124);
  });

  it('file answers allow nothing to run', () => {
    expect(FILE_CSP).toContain("default-src 'none'");
    expect(FILE_CSP).toContain('sandbox');
    expect(FILE_CSP).toContain("frame-ancestors 'none'");
  });
});
