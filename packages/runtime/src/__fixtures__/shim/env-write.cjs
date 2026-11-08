// What CRA's scripts/build.js and webpack configs do first: overwrite, define and delete env keys.
process.env.NODE_ENV = 'production';
process.env.NODE_ENV = 'development';
Object.defineProperty(process.env, 'DEFINED_KEY', {
  value: 'd',
  writable: true,
  enumerable: true,
  configurable: true,
});
process.env.TO_DELETE = 'x';
delete process.env.TO_DELETE;
console.log(
  JSON.stringify({
    nodeEnv: process.env.NODE_ENV,
    defined: process.env.DEFINED_KEY,
    deleted: 'TO_DELETE' in process.env,
  }),
);
