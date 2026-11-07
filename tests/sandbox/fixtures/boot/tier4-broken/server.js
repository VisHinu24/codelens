const express = require('express');
const app = express();
app.use('/api/users', require('./routes/users'));
app.listen(5000);
