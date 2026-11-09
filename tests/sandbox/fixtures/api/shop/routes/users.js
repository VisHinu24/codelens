const router = require('express').Router();
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const User = require('../models/User');
const { protect } = require('../middleware/auth');

const sign = (id) => jwt.sign({ id }, process.env.JWT_SECRET, { expiresIn: '1d' });

const registerUser = async (req, res) => {
  const { name, email, password } = req.body;
  if (!name || !email || !password) return res.status(400).json({ message: 'All fields required' });
  if (await User.findOne({ email })) return res.status(400).json({ message: 'User exists' });
  const user = await User.create({ name, email, password: await bcrypt.hash(password, 10) });
  // Bug: sends the password hash back.
  res.status(201).json({ user, token: sign(user._id) });
};

const loginUser = async (req, res) => {
  const { email, password } = req.body;
  if (!email || !password) return res.status(400).json({ message: 'Email and password required' });
  const user = await User.findOne({ email: String(email) });
  if (!user || !(await bcrypt.compare(String(password), user.password)))
    return res.status(401).json({ message: 'Invalid credentials' });
  res.json({ _id: user._id, name: user.name, token: sign(user._id) });
};

const getMe = async (req, res) => res.json(req.user);

router.post('/', registerUser);
router.post('/login', loginUser);
router.get('/me', protect, getMe);

module.exports = router;
