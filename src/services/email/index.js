const logger             = require('../../utils/logger');
const NodemailerProvider = require('./nodemailer-provider');
const ResendProvider     = require('./resend-provider');

// createEmailProvider(config)
//
// Reads EMAIL_PROVIDER from the environment (default: 'nodemailer') and returns
// the matching provider.  Both providers expose an identical send() interface:
//
//   send({ from, to, subject, html, text, attachments })
//     → { messageId, accepted }   (throws on failure)
//
// Supported values:
//   EMAIL_PROVIDER=nodemailer   (default) — SMTP via nodemailer
//   EMAIL_PROVIDER=resend       — Resend API (requires: npm install resend + RESEND_API_KEY)
function createEmailProvider(config) {
  const name = (process.env.EMAIL_PROVIDER || 'nodemailer').toLowerCase().trim();

  switch (name) {
    case 'resend':
      logger.info('[EmailProvider] Using Resend provider');
      return new ResendProvider(config);

    case 'nodemailer':
      logger.info('[EmailProvider] Using Nodemailer provider');
      return new NodemailerProvider(config);

    default:
      logger.warn(
        `[EmailProvider] Unknown provider "${name}" — falling back to Nodemailer. ` +
        `Valid options: nodemailer, resend`
      );
      return new NodemailerProvider(config);
  }
}

module.exports = { createEmailProvider };
