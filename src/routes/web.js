const express = require('express');
const { createWebController } = require('../controllers/web-controller.');

function createWebRouter({ service, partnerId }) {
  const router = express.Router();
  const controller = createWebController({ service, partnerId });
  router.get('/', controller.flights);
  router.get('/flights/:id', controller.flightDetails);
  router.post('/flights/:id/hold', controller.createHold);
  router.post('/pay', controller.pay);
  router.get('/payments/status/:id', controller.paymentStatus);
  router.post('/bookings/:id/cancel', controller.cancelBooking);
  router.get('/bookings/:id', controller.booking);
  return router;
}

module.exports = { createWebRouter };