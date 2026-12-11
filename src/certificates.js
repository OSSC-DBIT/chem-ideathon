import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { PDFDocument, PDFName, PDFArray, PDFRawStream, PDFRef, StandardFonts, rgb } from 'pdf-lib';
import { db, tx, DATA_DIR, audit } from './db.js';
import { sealFile, openFile } from './vault.js';
import { EMAIL_RE } from './rules.js';
import { mailConfigured, mailInfo, mailsSentToday, sendMail, messages, MailError } from './mailer.js';

/*
 * Certificates of participation.
 *
 * The organisers upload the certificate as designed (a one page PDF) with the text
 * "[Participant Name]" where the name goes. The server removes that placeholder from the page
 * and writes each student's name in its place, so everything else on the certificate stays exactly
 * as designed. The uploaded PDF is stored encrypted, like every other file.
 *
 * Who gets one: every member of an approved registration, once per roll number (a student in two
 * events gets one certificate). The email comes from the student list, or for a team leader from
 * the registration.
 *
 * Sending is a queue in the certificate_mail table. It stops at the daily email limit and carries on
 * when an organiser presses Send again, and nobody is sent a certificate twice.
 */

const TEMPLATE_FILE = path.join(DATA_DIR, 'certificate-template.pdf');
const TEMPLATE_INFO = path.join(DATA_DIR, 'certificate-template.json');
const PLACEHOLDER_RE = /^\[\s*(participant|student)?\s*name\s*\]$/i;
const SEND_GAP_MS = Number(process.env.NODE_ENV === 'production' ? 1500 : 50); // be gentle with the mail server
const MAX_FAILS_IN_A_ROW = 3;

/** A problem the organiser can fix (shown as it is). */
export class CertificateError extends Error {}

// ---------------------------------------------------------------------------
// Reading the template
// ---------------------------------------------------------------------------
function streamBytes(stream) {
  const filter = stream.dict.get(PDFName.of('Filter'));
  const name = filter instanceof PDFArray ? (filter.size() === 1 ? filter.get(0) : null) : filter;
  if (!name) return Buffer.from(stream.contents);
  if (String(name) === '/FlateDecode') return zlib.inflateSync(Buffer.from(stream.contents));
  throw new CertificateError('This PDF uses a compression the site cannot read. Export it again as a standard PDF.');
}

/** Reads a ToUnicode CMap: which character each glyph code stands for. */
function parseCMap(text) {
  const map = new Map();
  const hexToStr = (hex) => {
    let s = '';
    for (let i = 0; i + 4 <= hex.length; i += 4) s += String.fromCharCode(parseInt(hex.slice(i, i + 4), 16));
    return hex.length === 2 ? String.fromCharCode(parseInt(hex, 16)) : s;
  };
  const space = /begincodespacerange\s*<([0-9a-f]+)>/i.exec(text);
  const bytes = space ? space[1].length / 2 : 2;
  for (const block of text.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of block[1].matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]*)>/gi)) map.set(parseInt(m[1], 16), hexToStr(m[2]));
  }
  for (const block of text.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of block[1].matchAll(/<([0-9a-f]+)>\s*<([0-9a-f]+)>\s*(<[0-9a-f]+>|\[[^\]]*\])/gi)) {
      const lo = parseInt(m[1], 16);
      const hi = parseInt(m[2], 16);
      if (hi - lo > 65535) continue;
      if (m[3].startsWith('[')) {
        [...m[3].matchAll(/<([0-9a-f]+)>/gi)].forEach((d, i) => map.set(lo + i, hexToStr(d[1])));
      } else {
        const start = m[3].slice(1, -1);
        const base = parseInt(start.slice(-4), 16);
        for (let c = lo; c <= hi; c += 1) map.set(c, String.fromCharCode(base + c - lo));
      }
    }
  }
  return { bytes, map };
}

/** The raw bytes of a PDF string operand, either <hex> or (literal). */
function stringBytes(token) {
  if (token.startsWith('<')) return Buffer.from(token.slice(1, -1).replace(/\s/g, ''), 'hex');
  const body = token.slice(1, -1);
  const out = [];
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i];
    if (ch !== '\\') { out.push(ch.charCodeAt(0) & 0xff); continue; }
    const next = body[i + 1];
    const oct = /^[0-7]{1,3}/.exec(body.slice(i + 1));
    if (oct) { out.push(parseInt(oct[0], 8) & 0xff); i += oct[0].length; continue; }
    out.push({ n: 10, r: 13, t: 9, b: 8, f: 12 }[next] ?? next.charCodeAt(0));
    i += 1;
  }
  return Buffer.from(out);
}

function decodeText(bytes, cmap) {
  if (!cmap) return bytes.toString('latin1');
  let s = '';
  for (let i = 0; i + cmap.bytes <= bytes.length; i += cmap.bytes) s += cmap.map.get(bytes.readUIntBE(i, cmap.bytes)) ?? '';
  return s;
}

const STRING_RE = /<[0-9A-Fa-f\s]*>|\((?:\\.|[^\\)])*\)/g;
const TEXT_BLOCK_RE = /(^|\s)BT\s[\s\S]*?\sET(?=\s|$)/g;

/**
 * Finds the name placeholder on the page and removes it. Returns the PDF without the placeholder
 * and where to write names: { bytes, centerX, y, size, color, maxWidth }.
 */
export async function prepareTemplate(original) {
  let doc;
  try {
    doc = await PDFDocument.load(original, { updateMetadata: false });
  } catch {
    throw new CertificateError('That file could not be read as a PDF. Export the certificate again as a PDF.');
  }
  if (doc.getPageCount() !== 1) throw new CertificateError('The certificate PDF must have exactly one page.');
  const page = doc.getPage(0);
  const { width, height } = page.getSize();
  const fonts = page.node.Resources()?.lookup(PDFName.of('Font'));
  const cmapCache = new Map();
  const cmapFor = (fontName) => {
    if (!cmapCache.has(fontName)) {
      let cmap = null;
      const font = fonts?.lookup(PDFName.of(fontName));
      const toUnicode = font?.lookup(PDFName.of('ToUnicode'));
      if (toUnicode instanceof PDFRawStream) cmap = parseCMap(streamBytes(toUnicode).toString('latin1'));
      cmapCache.set(fontName, cmap);
    }
    return cmapCache.get(fontName);
  };

  const contents = page.node.get(PDFName.of('Contents'));
  const refs = contents instanceof PDFArray ? contents.asArray() : [contents];
  const found = [];
  refs.forEach((ref, index) => {
    const stream = doc.context.lookup(ref);
    if (!(stream instanceof PDFRawStream)) return;
    const text = streamBytes(stream).toString('latin1');
    for (const m of text.matchAll(TEXT_BLOCK_RE)) {
      const block = m[0];
      const tf = /\/([^\s/]+)\s+([\d.]+)\s+Tf/.exec(block);
      if (!tf) continue;
      const shown = [...block.matchAll(/(\[[\s\S]*?\]\s*TJ|(?:<[0-9A-Fa-f\s]*>|\((?:\\.|[^\\)])*\))\s*Tj)/g)]
        .map((op) => [...op[0].matchAll(STRING_RE)].map((s) => decodeText(stringBytes(s[0]), cmapFor(tf[1]))).join(''))
        .join('');
      if (!PLACEHOLDER_RE.test(shown.trim())) continue;
      const tm = /([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+([-\d.]+)\s+Tm/.exec(block);
      const td = /([-\d.]+)\s+([-\d.]+)\s+T[dD]/.exec(block);
      const x = tm ? Number(tm[5]) : td ? Number(td[1]) : NaN;
      const y = tm ? Number(tm[6]) : td ? Number(td[2]) : NaN;
      // The fill colour in force: the last one set before the text block.
      const before = text.slice(0, m.index + m[1].length) + block.slice(0, block.indexOf(tf[0]));
      const rgbs = [...before.matchAll(/([\d.]+)\s+([\d.]+)\s+([\d.]+)\s+rg\b/g)];
      const grays = [...before.matchAll(/(?:^|\s)([\d.]+)\s+g\b/g)];
      const lastRgb = rgbs.at(-1);
      const lastGray = grays.at(-1);
      const color = lastRgb && (!lastGray || lastRgb.index > lastGray.index)
        ? [Number(lastRgb[1]), Number(lastRgb[2]), Number(lastRgb[3])]
        : lastGray ? Array(3).fill(Number(lastGray[1])) : [0, 0, 0];
      found.push({ index, ref, text, start: m.index + m[1].length, block: block.slice(m[1].length), x, y, size: Number(tf[2]), color, shown: shown.trim() });
    }
  });

  if (found.length === 0) {
    throw new CertificateError('The text "[Participant Name]" was not found on the certificate. Put it where the name goes, as ordinary text (not part of an image), and export the PDF again.');
  }
  if (found.length > 1) throw new CertificateError('"[Participant Name]" appears more than once on the certificate. Keep only one.');
  const spot = found[0];
  if (!Number.isFinite(spot.x) || !Number.isFinite(spot.y) || !(spot.size > 0)) {
    throw new CertificateError('The position of "[Participant Name]" could not be worked out. Export the PDF again from the design tool.');
  }

  // Take the placeholder out of the page.
  const stripped = spot.text.slice(0, spot.start) + spot.text.slice(spot.start + spot.block.length);
  const newRef = doc.context.register(doc.context.flateStream(Buffer.from(stripped, 'latin1')));
  if (contents instanceof PDFArray) contents.set(spot.index, newRef);
  else page.node.set(PDFName.of('Contents'), newRef);
  if (spot.ref instanceof PDFRef) doc.context.delete(spot.ref);

  // Names are centred where the placeholder was centred.
  // (Measured with a font from a throwaway document, so nothing is added to the template.)
  const font = await (await PDFDocument.create()).embedFont(StandardFonts.HelveticaBold);
  // The design's own font may be a little narrower than ours, so a placeholder that is meant to be
  // centred on the page (within 2% of the middle) is treated as exactly centred.
  const estimated = spot.x + font.widthOfTextAtSize(spot.shown, spot.size) / 2;
  const centerX = Math.abs(estimated - width / 2) < width * 0.02 ? width / 2 : estimated;
  const half = Math.min(centerX, width - centerX);
  return {
    bytes: Buffer.from(await doc.save()),
    centerX,
    y: spot.y,
    size: spot.size,
    color: spot.color,
    maxWidth: Math.max(Math.min(2 * half - 20, width * 0.75), 100),
    width,
    height,
  };
}

// ---------------------------------------------------------------------------
// Storing the template
// ---------------------------------------------------------------------------
let cached = null; // the prepared template, kept in memory

export function templateInfo() {
  if (!fs.existsSync(TEMPLATE_FILE)) return { uploaded: false };
  try {
    return { uploaded: true, ...JSON.parse(openFile(fs.readFileSync(TEMPLATE_INFO)).toString('utf8')) };
  } catch {
    return { uploaded: true };
  }
}

export async function saveTemplate(original, actor) {
  const prepared = await prepareTemplate(original);
  const info = { uploadedAt: new Date().toISOString(), uploadedBy: actor, bytes: original.length };
  for (const [file, data] of [[TEMPLATE_FILE, original], [TEMPLATE_INFO, Buffer.from(JSON.stringify(info))]]) {
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, sealFile(data), { mode: 0o600 }); // encrypted on disk
    fs.renameSync(temp, file);
  }
  cached = prepared;
  return info;
}

async function loadTemplate() {
  if (cached) return cached;
  if (!fs.existsSync(TEMPLATE_FILE)) throw new CertificateError('Upload the certificate template first.');
  cached = await prepareTemplate(openFile(fs.readFileSync(TEMPLATE_FILE)));
  return cached;
}

// ---------------------------------------------------------------------------
// Making one certificate
// ---------------------------------------------------------------------------
/** The PDF for one person, as a Buffer. */
export async function renderCertificate(name) {
  const t = await loadTemplate();
  const doc = await PDFDocument.load(t.bytes);
  const font = await doc.embedFont(StandardFonts.HelveticaBold);
  let text = String(name || '').replace(/\s+/g, ' ').trim();
  let width;
  try {
    width = font.widthOfTextAtSize(text, t.size);
  } catch {
    // The built in font covers English letters and common accents. Try without accents.
    text = text.normalize('NFKD').replace(/[̀-ͯ]/g, '');
    try {
      width = font.widthOfTextAtSize(text, t.size);
    } catch {
      throw new CertificateError('The name has letters the certificate font cannot print. Correct the name under Student list, or send this one by hand.');
    }
  }
  if (!text) throw new CertificateError('There is no name to print.');
  const size = width > t.maxWidth ? t.size * (t.maxWidth / width) : t.size;
  const drawnWidth = font.widthOfTextAtSize(text, size);
  doc.getPage(0).drawText(text, { x: t.centerX - drawnWidth / 2, y: t.y, size, font, color: rgb(...t.color) });
  doc.setTitle(`Certificate of participation - ${text}`);
  doc.setCreator("Ideathon '26 registration");
  return Buffer.from(await doc.save());
}

// ---------------------------------------------------------------------------
// Who gets a certificate
// ---------------------------------------------------------------------------
const approvedMembers = db.prepare(`
  SELECT m.roll, m.name, m.position, r.leader_email, COALESCE(s.email, '') AS student_email
  FROM members m
  JOIN registrations r ON r.id = m.registration_id
  LEFT JOIN students s ON s.roll = m.roll
  WHERE r.status = 'approved'
  ORDER BY m.roll, r.id, m.position
`);

/** One entry per roll number: { roll, name, email }. Pure read. */
export function recipients() {
  const byRoll = new Map();
  for (const row of approvedMembers.all()) {
    const email = row.student_email || (row.position === 0 ? row.leader_email : '');
    const entry = byRoll.get(row.roll);
    if (!entry) byRoll.set(row.roll, { roll: row.roll, name: row.name, email: EMAIL_RE.test(email) ? email : '' });
    else if (!entry.email && EMAIL_RE.test(email)) entry.email = email;
  }
  return [...byRoll.values()];
}

const queueRows = db.prepare('SELECT roll, name, email, status, attempts, error, sent_at FROM certificate_mail');
const upsertRow = db.prepare(`
  INSERT INTO certificate_mail (roll, name, email, status) VALUES (?, ?, ?, ?)
  ON CONFLICT(roll) DO UPDATE SET name = excluded.name, email = excluded.email, status = excluded.status, error = ''
  WHERE certificate_mail.status != 'sent'
`);
const dropRow = db.prepare("DELETE FROM certificate_mail WHERE roll = ? AND status != 'sent'");
const nextPending = db.prepare("SELECT roll, name, email FROM certificate_mail WHERE status = 'pending' ORDER BY roll LIMIT 1");
const markSent = db.prepare("UPDATE certificate_mail SET status = 'sent', sent_at = ?, attempts = attempts + 1, error = '' WHERE roll = ?");
const markFailed = db.prepare("UPDATE certificate_mail SET status = 'failed', attempts = attempts + 1, error = ? WHERE roll = ?");

/** Brings the queue in step with the approved registrations. Never touches certificates already sent. */
function refreshQueue() {
  const list = recipients();
  const wanted = new Set(list.map((r) => r.roll));
  tx(() => {
    for (const r of list) upsertRow.run(r.roll, r.name, r.email, r.email ? 'pending' : 'no_email');
    for (const row of queueRows.all()) if (!wanted.has(row.roll)) dropRow.run(row.roll);
  });
}

// ---------------------------------------------------------------------------
// The sending job (one at a time, in this process)
// ---------------------------------------------------------------------------
const job = { running: false, stopRequested: false, startedBy: '', startedAt: null, finishedAt: null, sent: 0, failed: 0, stopReason: '' };

const wait = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

export function jobState() {
  const { stopRequested, ...state } = job;
  return state;
}

/** Starts sending in the background. Returns the job state, or throws CertificateError. */
export async function startSending(actor) {
  if (job.running) throw new CertificateError('Certificates are already being sent.');
  if (!mailConfigured) throw new CertificateError('Email is not set up on this site, so certificates cannot be sent.');
  await loadTemplate();
  if (mailsSentToday() >= mailInfo.dailyLimit) {
    throw new CertificateError(`The daily email limit (${mailInfo.dailyLimit}) is already used up. Press Send again tomorrow.`);
  }
  refreshQueue();
  if (!nextPending.get()) throw new CertificateError('There is nobody left to send to. Everyone with an email address has their certificate.');
  Object.assign(job, { running: true, stopRequested: false, startedBy: actor, startedAt: new Date().toISOString(), finishedAt: null, sent: 0, failed: 0, stopReason: '' });
  audit(actor, 'certificates.sending', 'started');
  run().catch((err) => {
    console.error('certificates: job stopped:', err);
    finish(actor, 'Sending stopped because of an error on the server. Press Send again to carry on.');
  });
  return jobState();
}

export function stopSending() {
  if (job.running) job.stopRequested = true;
  return jobState();
}

function finish(actor, reason) {
  Object.assign(job, { running: false, stopRequested: false, finishedAt: new Date().toISOString(), stopReason: reason });
  audit(actor, 'certificates.stopped', `${job.sent} sent, ${job.failed} failed. ${reason}`);
}

async function run() {
  const actor = job.startedBy;
  let failsInARow = 0;
  for (;;) {
    if (job.stopRequested) return finish(actor, 'Stopped by an organiser. Press Send to carry on.');
    if (mailsSentToday() >= mailInfo.dailyLimit) {
      return finish(actor, `The daily email limit (${mailInfo.dailyLimit}) is reached. Press Send again tomorrow to carry on; nobody gets a second copy.`);
    }
    const row = nextPending.get();
    if (!row) return finish(actor, 'Done. Every student with an email address has been sent a certificate.');

    try {
      const pdf = await renderCertificate(row.name);
      await sendMail({
        ...messages.certificate(row.email, { name: row.name }),
        attachments: [{ filename: `Ideathon-26-Certificate-${row.roll.replace(/[^A-Za-z0-9]/g, '-')}.pdf`, content: pdf, contentType: 'application/pdf' }],
      });
      markSent.run(new Date().toISOString(), row.roll);
      job.sent += 1;
      failsInARow = 0;
    } catch (err) {
      if (!(err instanceof CertificateError || err instanceof MailError)) throw err;
      markFailed.run(err.message.slice(0, 200), row.roll);
      job.failed += 1;
      if (err instanceof MailError) failsInARow += 1;
      if (failsInARow >= MAX_FAILS_IN_A_ROW) {
        return finish(actor, `Stopped after ${MAX_FAILS_IN_A_ROW} emails in a row could not be sent: ${err.message} Check the email settings, then press Send to try again.`);
      }
    }
    await wait(SEND_GAP_MS);
  }
}

// ---------------------------------------------------------------------------
// Summary for the admin panel
// ---------------------------------------------------------------------------
export function summary() {
  const list = recipients();
  const queue = new Map(queueRows.all().map((row) => [row.roll, row]));
  const counts = { eligible: list.length, sent: 0, toSend: 0, failed: 0, noEmail: 0 };
  const problems = [];
  for (const r of list) {
    const q = queue.get(r.roll);
    if (q?.status === 'sent') { counts.sent += 1; continue; }
    if (!r.email) {
      counts.noEmail += 1;
      problems.push({ roll: r.roll, name: r.name, problem: 'No email address on the student list' });
      continue;
    }
    counts.toSend += 1;
    if (q?.status === 'failed') {
      counts.failed += 1;
      problems.push({ roll: r.roll, name: r.name, problem: `Not sent: ${q.error}` });
    }
  }
  return {
    template: templateInfo(),
    mail: { configured: mailConfigured, sentToday: mailsSentToday(), dailyLimit: mailInfo.dailyLimit },
    counts,
    problems: problems.slice(0, 1000),
    job: jobState(),
  };
}
