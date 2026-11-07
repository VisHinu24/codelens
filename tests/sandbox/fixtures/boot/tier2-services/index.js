// Checks its mail server and payment provider at startup and exits if either is down.
const express = require('express');
const nodemailer = require('nodemailer');

async function main() {
  const mail = nodemailer.createTransport({
    host: 'smtp.gmail.com',
    port: 587,
    auth: { user: 'x', pass: 'y' },
  });
  await mail.verify();
  const r = await fetch('https://api.stripe.com/v1/balance', {
    headers: { Authorization: `Bearer ${process.env.STRIPE_SECRET_KEY}` },
  });
  if (!r.ok) throw new Error('Stripe unavailable');
  const app = express();
  app.get('/api/health', (req, res) => res.json({ ok: true }));
  app.listen(process.env.PORT || 5000);
}
main().catch((err) => {
  console.error('startup check failed:', err.message);
  process.exit(1);
});
