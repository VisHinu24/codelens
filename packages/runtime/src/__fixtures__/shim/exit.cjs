// A strict config check (no stand-in value passes it) that exits at startup.
if (process.env.ADMIN_PASSWORD !== 'the-real-one') process.exit(3);
setTimeout(() => console.log('alive'), 100);
