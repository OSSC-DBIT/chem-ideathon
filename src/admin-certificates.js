import express from 'express';
import { audit } from './db.js';
import { rateLimit } from './security.js';
import { clean, EMAIL_RE } from './rules.js';
import { MAX_STATEMENT_BYTES, UploadError, scanOrThrow, limits } from './uploads.js';
import { sendMail, messages, MailError } from './mailer.js';
import {
  CertificateError, saveTemplate, renderCertificate, startSending, stopSending, summary, jobState,
} from './certificates.js';

/*
 * Certificates of participation, from the admin panel:
 *
 *   GET    /certificates           what will be sent, to how many, who has no email, progress
 *   POST   /certificates/template  upload the certificate PDF (with "[Participant Name]" on it)
 *   GET    /certificates/sample    a sample PDF, to check the layout
 *   POST   /certificates/test      email a sample to one address
 *   POST   /certificates/send      start or carry on sending to every participant
 *   POST   /certificates/stop      stop after the current email
 *
 * Mounted under /api/admin after requireAdmin: every route needs a signed in organiser and,
 * for writes, the CSRF token.
 */

export const router = express.Router();

const SAMPLE_NAME = 'Sample Student';
const fail = (res, err, next) => {
  if (err instanceof CertificateError || err instanceof MailError) return res.status(400).json({ error: err.message });
  return next(err);
};

router.get('/certificates', (req, res) => res.json(summary()));

// Template upload: the PDF arrives as base64 in JSON, like the student list.
router.post(
  '/certificates/template',
  express.json({ limit: Math.ceil(MAX_STATEMENT_BYTES * 1.4) + 200 * 1024 }),
  async (req, res, next) => {
    if (jobState().running) return res.status(409).json({ error: 'Certificates are being sent right now. Stop sending before changing the template.' });
    const content = typeof req.body?.content === 'string' ? req.body.content : '';
    const raw = Buffer.from(content, 'base64');
    if (raw.length === 0) return res.status(400).json({ error: 'Choose the certificate PDF file.' });
    if (raw.length > MAX_STATEMENT_BYTES) return res.status(413).json({ error: `That file is too large. The limit is ${limits.statementMb} MB.` });
    if (raw.subarray(0, 5).toString('latin1') !== '%PDF-') return res.status(400).json({ error: 'That is not a PDF file. Export the certificate as a PDF and upload that.' });
    try {
      await scanOrThrow(raw, 'certificate template');
      const info = await saveTemplate(raw, req.admin.username);
      audit(req.admin.username, 'certificates.template', `uploaded, ${Math.round(raw.length / 1024)} kB`);
      res.json({ template: { uploaded: true, ...info } });
    } catch (err) {
      if (err instanceof UploadError) {
        if (err.signature) audit(req.admin.username, 'upload.blocked', `certificate template, ${err.signature}`);
        return res.status(err.status).json({ error: err.message });
      }
      fail(res, err, next);
    }
  },
);

// A sample certificate. The name can be chosen, to check how a long or unusual name looks.
router.get('/certificates/sample', async (req, res, next) => {
  try {
    const pdf = await renderCertificate(clean(req.query.name, 80) || SAMPLE_NAME);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': 'attachment; filename="certificate-sample.pdf"',
      'Cache-Control': 'private, no-store',
    });
    res.send(pdf);
  } catch (err) {
    fail(res, err, next);
  }
});

// Email a sample to one address (an organiser's own), to see the email and the attachment.
router.post('/certificates/test', rateLimit({ windowMs: 10 * 60 * 1000, max: 10 }), async (req, res, next) => {
  const to = clean(req.body?.email, 120).toLowerCase();
  if (!EMAIL_RE.test(to)) return res.status(400).json({ error: 'Enter the email address to send the sample to.', fields: { 'ce-test-email': 'Enter a valid email address.' } });
  const name = clean(req.body?.name, 80) || SAMPLE_NAME;
  try {
    const pdf = await renderCertificate(name);
    await sendMail({
      ...messages.certificate(to, { name }),
      attachments: [{ filename: 'Ideathon-26-Certificate-sample.pdf', content: pdf, contentType: 'application/pdf' }],
    });
    audit(req.admin.username, 'certificates.test', `sample sent to ${to}`);
    res.json({ ok: true });
  } catch (err) {
    fail(res, err, next);
  }
});

router.post('/certificates/send', async (req, res, next) => {
  try {
    const job = await startSending(req.admin.username);
    res.status(202).json({ job });
  } catch (err) {
    fail(res, err, next);
  }
});

router.post('/certificates/stop', (req, res) => {
  const job = stopSending();
  if (job.running) audit(req.admin.username, 'certificates.stop', 'asked to stop');
  res.json({ job });
});
