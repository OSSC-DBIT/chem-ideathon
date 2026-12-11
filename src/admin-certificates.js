import express from 'express';
import { audit, getSettings } from './db.js';
import { rateLimit } from './security.js';
import { clean, EMAIL_RE } from './rules.js';
import { sendMail, messages, MailError } from './mailer.js';
import { CertificateError, renderCertificate, startSending, stopSending, summary } from './certificates.js';

/*
 * Certificates of participation, from the admin panel. The certificate design is the fixed
 * template in assets/certificate-template.pdf (see certificates.js).
 *
 *   GET    /certificates           what will be sent, to how many, who has no email, progress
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

router.get('/certificates', (req, res) => res.json({ ...summary(), downloads: getSettings().certificateDownloads }));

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
