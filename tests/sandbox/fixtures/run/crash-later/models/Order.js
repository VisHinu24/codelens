const mongoose = require('mongoose');

const orderSchema = new mongoose.Schema({
  user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  status: { type: String, enum: ['new', 'paid', 'shipped'], required: true },
  total: { type: Number, required: true, min: 100 },
  items: [{ name: String, qty: { type: Number, min: 1 } }],
});
module.exports = mongoose.model('Order', orderSchema);
