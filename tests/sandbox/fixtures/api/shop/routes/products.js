const router = require('express').Router();
const Product = require('../models/Product');
const { protect, optionalProtect, admin } = require('../middleware/auth');

const listProducts = async (req, res) => {
  res.json(await Product.find({}));
};

const createProduct = async (req, res) => {
  try {
    const product = await Product.create(req.body);
    res.status(201).json(product);
  } catch (e) {
    res.status(400).json({ message: e.message });
  }
};

// Bug: no try/catch, so a malformed id is an unhandled rejection (crashes on Node 15+).
const getProduct = async (req, res) => {
  const product = await Product.findById(req.params.id);
  if (!product) return res.status(404).json({ message: 'Not found' });
  res.json(product);
};

const updateProduct = async (req, res) => {
  try {
    const { name, price } = req.body;
    const product = await Product.findByIdAndUpdate(req.params.id, { name, price }, { new: true });
    if (!product) return res.status(404).json({ message: 'Not found' });
    res.json(product);
  } catch (e) {
    res.status(400).json({ message: e.message });
  }
};

const deleteProduct = async (req, res) => {
  try {
    await Product.findByIdAndDelete(req.params.id);
    res.json({ message: 'Deleted' });
  } catch (e) {
    res.status(400).json({ message: e.message });
  }
};

router.get('/', listProducts);
router.post('/', protect, admin, createProduct);
router.get('/:id', getProduct);
router.put('/:id', optionalProtect, updateProduct);
router.delete('/:id', protect, admin, deleteProduct);

module.exports = router;
