// Creates the app and its routes, then crashes before listening.
const express = require('express');
const app = express();
app.get('/api/ping', (req, res) => res.json({ pong: true }));
throw new Error('startup failed after routes were added');
