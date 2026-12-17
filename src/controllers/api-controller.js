const { verifyWebhook } = require('../stubs/psp');
const { customerTokenHash } = require('../middleware/auth');
const { createHttpError } = require('../middleware/errors');

// Ye function API ke saare "handlers" ek object mein bana kar deta hai.
// Har handler: request leta hai, service ko kaam deta hai, aur jawab bhejta hai.
// Error aaye to next(error) errorHandler ko de deta hai.
function createApiController({ service, webhookSecret }) {
  // Partner ke liye: seat hold karo
  async function createHold(req, res, next) {
    try {
      const hold = await service.createHold(req.body || {});
      res.status(201).json(hold);
    } catch (error) {
      next(error);
    }
  }

  // Partner ke liye: payment shuru karo (Idempotency-Key header zaroori hai)
  async function createPayment(req, res, next) {
    try {
      const payment = await service.createPayment({
        partnerId: req.partner.id,
        idempotencyKey: req.get('idempotency-key'),
        body: req.body
      });
      res.status(202).json({ ...payment, replayed: payment.replayed });
    } catch (error) {
      next(error);
    }
  }

  // PSP ka webhook: pehle signature check, phir service ko do
  async function pspWebhook(req, res, next) {
    try {
      const timestamp = req.get('x-psp-timestamp');
      const signature = req.get('x-psp-signature');

      const signatureIsValid = verifyWebhook({
        secret: webhookSecret,
        timestamp,
        signature,
        rawBody: req.rawBody
      });
      if (!signatureIsValid) {
        throw createHttpError(401, 'Webhook signature is invalid or expired.', 'INVALID_WEBHOOK_SIGNATURE');
      }

      const result = await service.processWebhook(req.body);
      res.status(200).json({ received: true, duplicate: result.duplicate });
    } catch (error) {
      next(error);
    }
  }

  // Customer apni booking dekhe (x-customer-token header se)
  async function getBooking(req, res, next) {
    try {
      const booking = await service.getBooking(req.params.id, customerTokenHash(req));
      res.json(booking);
    } catch (error) {
      next(error);
    }
  }

  // Customer booking cancel kare
  async function cancelBooking(req, res, next) {
    try {
      const result = await service.cancelBooking(req.params.id, customerTokenHash(req));
      res.json(result);
    } catch (error) {
      next(error);
    }
  }

  return { createHold, createPayment, pspWebhook, getBooking, cancelBooking };
}

module.exports = { createApiController };