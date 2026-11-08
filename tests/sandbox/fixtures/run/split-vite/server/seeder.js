const mongoose = require('mongoose');
const Product = require('./models/Product');

(async () => {
  await mongoose.connect(process.env.MONGO_URI);
  if (process.argv[2] === '-d') await Product.deleteMany();
  else
    await Product.insertMany([
      { name: 'Dune', price: 10, category: 'books' },
      { name: 'Chess', price: 5, category: 'games' },
      { name: 'Go', price: 7, category: 'games' },
    ]);
  console.log('Data imported');
  process.exit(0);
})();
