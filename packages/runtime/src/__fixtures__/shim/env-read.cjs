// Reads keys like a project would; one is read by a "dependency" instead.
const lib = require('./node_modules/fake-lib');
console.log(
  JSON.stringify({
    secret: process.env.JWT_SECRET,
    port: process.env.PORT,
    color: process.env.FORCE_COLOR ?? null,
    libOnly: lib.read(),
    set: process.env.ALREADY_SET,
  }),
);
