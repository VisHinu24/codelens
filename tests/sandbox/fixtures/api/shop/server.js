const express = require('express');
const mongoose = require('mongoose');

const app = express();
app.use(express.json());
app.use('/api/users', require('./routes/users'));
app.use('/api/products', require('./routes/products'));

mongoose.connect(process.env.MONGO_URI).then(() => {
  app.listen(process.env.PORT || 5000, () => console.log('Server running'));
});
