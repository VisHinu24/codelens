// Stands in for npm's own CLI: the shim must leave this process untouched.
console.log(JSON.stringify({ secret: process.env.JWT_SECRET ?? null }));
