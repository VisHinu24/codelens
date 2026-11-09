const jwt = require('jsonwebtoken');
const User = require('../models/User');

const protect = async (req, res, next) => {
  const header = req.headers.authorization || '';
  if (!header.startsWith('Bearer ')) return res.status(401).json({ message: 'Not authorized' });
  try {
    const { id } = jwt.verify(header.slice(7), process.env.JWT_SECRET);
    req.user = await User.findById(id).select('-password');
    next();
  } catch (e) {
    res.status(401).json({ message: 'Invalid token' });
  }
};

// Bug: lets requests without a token through.
const optionalProtect = (req, res, next) => {
  const header = req.headers.authorization || '';
  if (!header) return next();
  return protect(req, res, next);
};

const admin = (req, res, next) =>
  req.user && req.user.isAdmin ? next() : res.status(403).json({ message: 'Admins only' });

module.exports = { protect, optionalProtect, admin };
