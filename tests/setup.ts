// Test environment. Needs a PostgreSQL database with the migration applied (see README / DEPLOYMENT).
process.env.DATABASE_URL ??= "postgresql://forjob:forjob@localhost:5432/forjob_test";
process.env.BOT_TOKEN = "123456:TESTTOKEN_TESTTOKEN_TESTTOKEN_12";
process.env.TELEGRAM_WEBHOOK_SECRET = "test_webhook_secret_123456";
process.env.WEBSITE_API_URL = "https://site.test/api/bot/posts";
process.env.BOT_API_SECRET = "api-secret-xyz-987";
process.env.ADMIN_IDS = "1001,1002";
process.env.CRON_SECRET = "cron_secret_0123456789abcdef";
process.env.ALBUM_QUIET_SECONDS = "0.15";
process.env.ALBUM_MAX_WAIT_SECONDS = "5";
process.env.LOG_LEVEL = "error";
