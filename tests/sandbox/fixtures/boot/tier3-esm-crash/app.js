// ES modules. Routes are added, then a licence check that no stand-in value passes kills startup.
import express from 'express';

const app = express();
app.get('/api/ping', (req, res) => res.json({ pong: true }));

if (!String(process.env.LICENSE_KEY).startsWith('-----BEGIN')) {
  throw new Error('invalid licence key');
}
app.listen(process.env.PORT || 5000);
