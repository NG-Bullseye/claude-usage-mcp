// Thrown with a human-readable reason when usage cannot be read (not signed
// in, rate-limited, endpoint or format changed). Kept apart from client.ts so
// pure modules like forecast.ts can throw it without loading the HTTP client.
export class UsageUnavailableError extends Error {}
