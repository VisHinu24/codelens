const express = require('express');
const mongoose = require('mongoose');
require('./models/User');
require('./models/Order');

mongoose.connect(process.env.MONGO_URI);
const app = express();
app.get('/api/health', (req, res) => res.json({ ok: true }));
app.listen(process.env.PORT || 5000);

// A timer bug: the server dies a few seconds after it started answering.
setTimeout(() => {
  const config = undefined;
  console.log(config.retries);
}, 12000);
