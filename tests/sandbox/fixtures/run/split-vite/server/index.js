const express = require('express');
const mongoose = require('mongoose');
const Product = require('./models/Product');

mongoose.connect(process.env.MONGO_URI);
const app = express();
app.use(express.json());
app.get('/api/products', async (req, res) => res.json(await Product.find()));

const PORT = process.env.PORT || 5000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
