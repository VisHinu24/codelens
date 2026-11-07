// Needs a secret and a hard-coded Atlas cluster: should still start (Tier 1).
require('dotenv').config();
const express = require('express');
const mongoose = require('mongoose');

if (!process.env.JWT_SECRET) throw new Error('JWT_SECRET is required');
const Item = mongoose.model('Item', new mongoose.Schema({ name: String }));
const app = express();
app.use(express.json());
app.get('/api/items', async (req, res) => res.json(await Item.find()));
app.post('/api/items', async (req, res) => res.status(201).json(await Item.create(req.body)));

mongoose
  .connect('mongodb+srv://admin:hunter2@cluster0.abcde.mongodb.net/shop?retryWrites=true')
  .then(() => app.listen(process.env.PORT || 4000, () => console.log('listening')))
  .catch((err) => {
    console.error('DB connection failed', err.message);
    process.exit(1);
  });
