require('http')
  .createServer((q, r) => r.end('hi'))
  .listen(0, () => setTimeout(() => process.exit(0), 200));
