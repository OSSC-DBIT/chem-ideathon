// Prints a test certificate template (a one page PDF) as base64.
// Usage: node scripts/make-test-certificate.mjs <good|noname|twice>
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib';

const kind = process.argv[2] || 'good';
const doc = await PDFDocument.create();
const page = doc.addPage([842, 474]);
const serif = await doc.embedFont(StandardFonts.TimesRoman);
const bold = await doc.embedFont(StandardFonts.HelveticaBold);
const centred = (text, y, size, font, color = rgb(0.1, 0.1, 0.1)) =>
  page.drawText(text, { x: 421 - font.widthOfTextAtSize(text, size) / 2, y, size, font, color });

page.drawRectangle({ x: 20, y: 20, width: 802, height: 434, borderColor: rgb(0.05, 0.15, 0.25), borderWidth: 2 });
centred('TEST CERTIFICATE', 380, 26, bold, rgb(0.05, 0.15, 0.25));
centred('This is proudly presented to', 300, 12, serif);
if (kind !== 'noname') centred('[Participant Name]', 270, 17, bold, rgb(0.05, 0.15, 0.25));
if (kind === 'twice') centred('[Participant Name]', 120, 12, bold);
centred('For taking part in a test event.', 240, 12, serif);
process.stdout.write(Buffer.from(await doc.save()).toString('base64'));
