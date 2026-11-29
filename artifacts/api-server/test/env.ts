// Loaded before the server modules so the database pool sees these values.
process.env.NODE_ENV ??= "test";
process.env.TZ ??= "UTC";
process.env.DATABASE_URL ??= "postgresql:///pm_test?host=/var/run/postgresql";
// Obvious placeholder. The scanner reads SAM_API_KEY from the environment.
process.env.SAM_API_KEY ??= "placeholder-sam-api-key";
