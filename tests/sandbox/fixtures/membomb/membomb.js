// Grabs memory until something stops it.
const hog = [];
for (;;) hog.push(Buffer.alloc(64 * 1024 * 1024, 1));
