const nodemailer = require('nodemailer');
const logger     = require('../../utils/logger');

// NodemailerProvider — SMTP transport via nodemailer.
//
// Gmail:    SMTP_HOST=smtp.gmail.com  SMTP_PORT=587  (App Password required)
// Port 587: STARTTLS  (requireTLS:true forces upgrade — plain connections rejected)
// Port 465: SSL/TLS   (secure:true)
//
// send() interface mirrors ResendProvider for plug-and-play switching.
class NodemailerProvider {
  constructor(config) {
    // config: { host, port, user, pass }
    this.config       = config;
    this._transporter = null;
  }

  // send({ from, to, subject, html, text, attachments })
  //   → { messageId, accepted }   (throws on failure)
  async send({ from, to, subject, html, text, attachments = [] }) {
    const info = await this._getTransporter().sendMail({
      from,
      to,
      subject,
      ...(html ? { html } : {}),
      ...(text ? { text } : {}),
      attachments,
    });

    return { messageId: info.messageId, accepted: info.accepted || [to] };
  }

  _getTransporter() {
    if (!this._transporter) {
      const port       = Number(this.config.port) || 587;
      const secure     = port === 465;    // SSL on 465; STARTTLS on everything else
      const requireTLS = !secure;         // forces STARTTLS upgrade on port 587

      logger.info(
        `[Mailer] Email enabled — SMTP ${this.config.host}:${port} ` +
        `(${secure ? 'SSL' : 'STARTTLS'}) user=${this.config.user}`
      );

      this._transporter = nodemailer.createTransport({
        host:       this.config.host,
        port,
        secure,
        requireTLS,
        auth:       { user: this.config.user, pass: this.config.pass },
        tls:        { rejectUnauthorized: false },
      });
    }
    return this._transporter;
  }
}

module.exports = NodemailerProvider;
