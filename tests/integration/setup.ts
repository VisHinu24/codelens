// Load the local .env when present; CI sets the variables directly.
try {
  process.loadEnvFile('.env');
} catch {
  // no .env file
}
