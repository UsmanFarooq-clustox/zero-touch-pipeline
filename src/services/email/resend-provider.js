const fs     = require('fs');
const logger = require('../../utils/logger');

// ResendProvider — sends via the Resend API (https://resend.com).
//
// Requires:  npm install resend
// Requires:  RESEND_API_KEY env var (or pass apiKey in config)
//
// Limitations vs. nodemailer:
//   • CID inline images are not supported — affected attachments are sent as
//     regular file attachments with a logged warning.
//   • Path-based attachments are read into a Buffer (Resend expects content, not paths).
class ResendProvider {
  constructor(config) {
    // config: { apiKey }   (apiKey can also come from RESEND_API_KEY env var)
    this.config   = config;
    this._resend  = null;
  }

  // send({ from, to, subject, html, text, attachments })
  //   → { messageId, accepted }   (throws on failure)
  async send({ from, to, subject, html, text, attachments = [] }) {
    const resend = this._getResend();

    // Convert nodemailer-style path attachments to Resend content buffers
    const resendAttachments = attachments
      .map((att) => {
        let content = att.content;  // may already be a Buffer

        if (!content && att.path) {
          if (!fs.existsSync(att.path)) {
            logger.warn(`[ResendProvider] Attachment file not found, skipping: ${att.path}`);
            return null;
          }
          content = fs.readFileSync(att.path);
        }

        if (!content) return null;

        if (att.cid) {
          logger.warn(
            `[ResendProvider] Attachment "${att.filename}" uses CID (${att.cid}) — ` +
            `inline images are not supported by Resend. Sending as regular attachment.`
          );
        }

        return { filename: att.filename, content };
      })
      .filter(Boolean);

    // Resend expects `to` as an array
    const toArray = Array.isArray(to) ? to : to.split(',').map((s) => s.trim()).filter(Boolean);

    const payload = {
      from,
      to:      toArray,
      subject,
      ...(html ? { html } : {}),
      ...(text ? { text } : {}),
      ...(resendAttachments.length ? { attachments: resendAttachments } : {}),
    };

    const { data, error } = await resend.emails.send(payload);

    if (error) {
      throw new Error(
        typeof error === 'string' ? error : (error.message || JSON.stringify(error))
      );
    }

    return { messageId: data.id, accepted: toArray };
  }

  _getResend() {
    if (!this._resend) {
      let Resend;
      try {
        ({ Resend } = require('resend'));
      } catch {
        throw new Error(
          '[ResendProvider] "resend" package is not installed. Run: npm install resend'
        );
      }

      const apiKey = this.config.apiKey || process.env.RESEND_API_KEY;
      if (!apiKey) {
        throw new Error(
          '[ResendProvider] RESEND_API_KEY is not set. ' +
          'Add it to .env or pass apiKey in config.'
        );
      }

      this._resend = new Resend(apiKey);
    }
    return this._resend;
  }
}

module.exports = ResendProvider;
