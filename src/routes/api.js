const express = require('express');
const { partnerAuth, requireScope } = require('../middleware/auth');
const { createApiController } = require('../controllers/api-controller');

function createApiRouter({ service, store, partnerId, webhookSecret }) {
  const router = express.Router();
  const controller = createApiController({ service, webhookSecret });
  const authenticatePartner = partnerAuth({ store, partnerId });

  router.post('/holds', authenticatePartner, requireScope('holds:create'), controller.createHold);
  router.post('/payments', authenticatePartner, requireScope('payments:create'), controller.createPayment);
  router.post('/webhooks/psp', controller.pspWebhook);
  router.get('/bookings/:id', controller.getBooking);
  router.post('/bookings/:id/cancel', controller.cancelBooking);
  return router;
}

module.exports = { createApiRouter };