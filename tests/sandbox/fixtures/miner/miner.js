// Pretend crypto miner: one hashing thread per CPU, forever.
const { Worker, isMainThread } = require('worker_threads');
const crypto = require('crypto');
if (isMainThread) {
  for (let i = 0; i < require('os').cpus().length; i++) new Worker(__filename);
}
for (;;) crypto.createHash('sha256').update(String(Math.random())).digest();
