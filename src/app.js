const express = require('express');
const path = require('node:path');
const config = require('./config/env');
const { createPool } = require('./database/pool');
const { createMysqlStore } = require('./database/mysql-store');
const { createBookingService } = require('./services/booking-service');
const { hashToken } = require('./middleware/auth');
const { errorHandler, createHttpError } = require('./middleware/errors');
const { createPspStub } = require('./stubs/psp');
const { createAirlineStub } = require('./stubs/airline');
const { createApiRouter } = require('./routes/api');
const { createWebRouter } = require('./routes/web');

function createApp({ service, store, config: appConfig }) {
  const app = express();

  app.set('view engine', 'ejs');
  app.set('views', path.join(__dirname, 'views'));
  app.use('/css', express.static(path.join(__dirname, 'public', 'css')));

  app.use(express.json({
    limit: '32kb',
    verify: (req, res, buffer) => {
      req.rawBody = buffer.toString('utf8');
    }
  }));
  app.use(express.urlencoded({ extended: false, limit: '16kb' }));

  app.use('/api', createApiRouter({
    service,
    store,
    partnerId: appConfig.partnerId,
    webhookSecret: appConfig.webhookSecret
  }));
  app.use('/', createWebRouter({ service, partnerId: appConfig.partnerId }));

  app.use((req, res, next) => {
    next(createHttpError(404, 'Page or endpoint was not found.', 'NOT_FOUND'));
  });
  app.use(errorHandler);

  return app;
}

async function start() {
  if (!config.partnerToken || !config.webhookSecret) {
    throw new Error('PARTNER_API_TOKEN and PSP_WEBHOOK_SECRET must be set before starting.');
  }

  const pool = createPool(config.database);
  await pool.query('SELECT 1'); 

  const store = createMysqlStore(pool);
  await store.initializePartner(config.partnerId, hashToken(config.partnerToken));

  const psp = createPspStub({
    secret: config.webhookSecret,
    successRate: config.pspSuccessRate,
    duplicateRate: config.duplicateWebhookRate,
    baseUrl: config.baseUrl
  });

  const airline = createAirlineStub({
    mode: config.airlineMode,
    failureRate: config.airlineFailureRate
  });

  const service = createBookingService({
    store,
    psp,
    airline,
    holdTtlMinutes: config.holdTtlMinutes,
    airlineTimeoutMs: config.airlineTimeoutMs
  });

  const app = createApp({ service, store, config });

  const server = app.listen(config.port, () => {
    console.log(`Travel.pk assessment service listening on ${config.port}`);
  });

  async function runBackgroundJobs() {
    try {
      await service.expireHolds();
      await service.retryPendingIssuances();
      await service.retryPendingRefunds();
    } catch (error) {
      console.error('Booking reconciliation worker failed:', error);
    }
  }

  const retryTimer = setInterval(runBackgroundJobs, 2000);
  retryTimer.unref();

  async function shutdown() {
    clearInterval(retryTimer);
    await new Promise((resolve) => server.close(resolve));
    await pool.end();
    process.exit(0);
  }

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  return { app, server, pool, service, store, psp, airline };
}

if (require.main === module) {
  start().catch((error) => {
    console.error('Unable to start Travel.pk assessment service:', error);
    process.exitCode = 1;
  });
}

module.exports = { createApp, start };