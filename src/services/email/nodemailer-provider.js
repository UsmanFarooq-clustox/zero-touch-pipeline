const nodemailer = require('nodemailer');

// NodemailerProvider — SMTP transport via nodemailer.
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
      const port   = this.config.port || 587;
      const secure = port === 465;
      this._transporter = nodemailer.createTransport({
        host:   this.config.host,
        port,
        secure,
        auth:   { user: this.config.user, pass: this.config.pass },
        tls:    { rejectUnauthorized: false },
      });
    }
    return this._transporter;
  }
}

module.exports = NodemailerProvider;
