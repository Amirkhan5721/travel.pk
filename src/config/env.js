require('dotenv').config();

function numberFromEnv(name, fallback) {
  const rawValue = process.env[name];

  if (rawValue === undefined || rawValue.trim() === '') return fallback;

  const parsed = Number(rawValue);
  return Number.isFinite(parsed) ? parsed : fallback;
}

const config = {
  nodeEnv: process.env.NODE_ENV || 'development',
  port: numberFromEnv('PORT', 3000),
  baseUrl: process.env.BASE_URL || 'http://localhost:3000',

  // Database
  database: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: numberFromEnv('DB_PORT', 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || '',
    database: process.env.DB_NAME || 'travel_pk'
  },

  // Partner (API use karne wala)
  partnerId: process.env.PARTNER_ID || 'assessment-demo',
  partnerToken: process.env.PARTNER_API_TOKEN || '',

  // PSP (payment provider) stub
  webhookSecret: process.env.PSP_WEBHOOK_SECRET || '',
  pspSuccessRate: numberFromEnv('PSP_SUCCESS_RATE', 0.85),
  duplicateWebhookRate: numberFromEnv('PSP_DUPLICATE_WEBHOOK_RATE', 0.1),

  // Airline stub
  airlineMode: process.env.AIRLINE_MODE || 'normal',
  airlineFailureRate: numberFromEnv('AIRLINE_FAILURE_RATE', 0.1),
  airlineTimeoutMs: numberFromEnv('AIRLINE_TIMEOUT_MS', 3000),

  // Hold kitne minute tak rahe
  holdTtlMinutes: numberFromEnv('HOLD_TTL_MINUTES', 20)
};

module.exports = config;