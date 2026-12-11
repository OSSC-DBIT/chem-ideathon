// Takes the pictures out of the designed certificate PDF, for the HTML template in templates/certificate/.
// Usage: node scripts/certificate-assets.mjs <certificate.pdf> [output folder]
//
// The pictures include signatures, so the output folder is in .gitignore. Never commit it.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import sharp from 'sharp';
import { PDFDocument, PDFName, PDFRawStream } from 'pdf-lib';

const [input, out = path.join(path.dirname(new URL(import.meta.url).pathname), '..', 'templates', 'certificate', 'assets')] = process.argv.slice(2);
if (!input) {
  console.error('Usage: node scripts/certificate-assets.mjs <certificate.pdf> [output folder]');
  process.exit(1);
}

const doc = await PDFDocument.load(fs.readFileSync(input));
const page = doc.getPage(0);
const xobjects = page.node.Resources().lookup(PDFName.of('XObject'));
fs.mkdirSync(out, { recursive: true });

const get = (dict, key) => dict.get(PDFName.of(key));
const raw = (stream) => (String(get(stream.dict, 'Filter')) === '/FlateDecode' ? zlib.inflateSync(Buffer.from(stream.contents)) : Buffer.from(stream.contents));

for (const [name, ref] of xobjects.entries()) {
  const image = doc.context.lookup(ref);
  if (!(image instanceof PDFRawStream) || String(get(image.dict, 'Subtype')) !== '/Image') continue;
  const width = Number(String(get(image.dict, 'Width')));
  const height = Number(String(get(image.dict, 'Height')));
  const filter = String(get(image.dict, 'Filter'));
  let pixels = filter === '/DCTDecode'
    ? sharp(Buffer.from(image.contents)).removeAlpha()
    : sharp(raw(image), { raw: { width, height, channels: String(get(image.dict, 'ColorSpace')) === '/DeviceGray' ? 1 : 3 } });

  const maskRef = get(image.dict, 'SMask');
  const file = path.join(out, `${name.toString().slice(1).toLowerCase()}.${maskRef ? 'png' : 'jpg'}`);
  if (maskRef) {
    const mask = doc.context.lookup(maskRef);
    let alpha = raw(mask);
    if (String(get(mask.dict, 'Decode') || '').replace(/\s/g, '') === '[10]') alpha = Buffer.from(alpha.map((v) => 255 - v));
    const rgbRaw = await pixels.toColourspace('srgb').raw().toBuffer();
    pixels = sharp(rgbRaw, { raw: { width, height, channels: 3 } }).joinChannel(alpha, { raw: { width, height, channels: 1 } }).png();
  } else {
    pixels = pixels.jpeg({ quality: 90 });
  }
  await pixels.toFile(file);
  console.log(`${file}  (${width} x ${height})`);
}
