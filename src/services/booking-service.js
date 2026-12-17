const crypto = require('node:crypto');
const { createHttpError } = require('../middleware/errors');
const { withTimeout } = require('../stubs/airline');

// ---------- Chhote helper functions ----------

// Object ki keys ko tarteeb mein lagata hai, taake same body ka hash hamesha same aaye
function canonicalize(value) {
  if (Array.isArray(value)) return value.map(canonicalize);

  if (value && typeof value === 'object') {
    const sorted = {};
    for (const key of Object.keys(value).sort()) {
      sorted[key] = canonicalize(value[key]);
    }
    return sorted;
  }
  return value;
}

// Request body ka SHA-256 hash (idempotency check ke liye)
function requestHash(value) {
  return crypto.createHash('sha256').update(JSON.stringify(canonicalize(value))).digest();
}

// "TPK-A1B2C3" jaisa reference banata hai
function makeReference() {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = crypto.randomBytes(6);
  const letters = Array.from(bytes, (byte) => alphabet[byte % alphabet.length]);
  return `TPK-${letters.join('')}`;
}

// Musafir ki details check karta hai aur saaf karke wapas deta hai
function validatePassenger(passenger) {
  if (!passenger || typeof passenger !== 'object') {
    throw createHttpError(400, 'Passenger details are required.', 'INVALID_PASSENGER');
  }

  const { name, email, phone } = passenger;

  if (typeof name !== 'string' || name.trim().length < 2 || name.trim().length > 120) {
    throw createHttpError(400, 'Passenger name must be between 2 and 120 characters.', 'INVALID_PASSENGER');
  }
  if (typeof email !== 'string' || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 254) {
    throw createHttpError(400, 'A valid passenger email is required.', 'INVALID_PASSENGER');
  }
  if (typeof phone !== 'string' || !/^[+0-9 ()-]{7,32}$/.test(phone)) {
    throw createHttpError(400, 'A valid passenger phone number is required.', 'INVALID_PASSENGER');
  }

  return { name: name.trim(), email: email.trim().toLowerCase(), phone: phone.trim() };
}

// Pehle ye "class BookingService" thi. Ab ye function hai.
function createBookingService({
  store,
  psp,
  airline,
  holdTtlMinutes = 20,
  airlineTimeoutMs = 3000,
  now = () => new Date()
}) {
  // Ye object service ki settings aur functions rakhta hai.
  // Neeche functions "service.xxx" se in settings ko parhte hain.
  const service = { store, psp, airline, holdTtlMinutes, airlineTimeoutMs, now };

  async function expireHolds() {
    return service.store.expireHolds(service.now());
  }

  async function listFlights() {
    await expireHolds();
    return service.store.listFlights();
  }

  async function createHold({ offerId, passenger }) {
    if (typeof offerId !== 'string' || !offerId.trim()) {
      throw createHttpError(400, 'offerId is required.', 'INVALID_OFFER');
    }
    const safePassenger = validatePassenger(passenger);

    await service.store.expireHolds(service.now());

    // Customer ka token: asli token sirf customer ko milta hai, database mein sirf hash jata hai
    const customerToken = crypto.randomBytes(32).toString('base64url');
    const currentTime = service.now();

    const hold = await service.store.createHold({
      offerId,
      passenger: safePassenger,
      bookingId: crypto.randomUUID(),
      holdId: crypto.randomUUID(),
      holdReference: makeReference(),
      tokenHash: crypto.createHash('sha256').update(customerToken).digest(),
      tokenExpiresAt: new Date(currentTime.getTime() + 24 * 60 * 60 * 1000),
      expiresAt: new Date(currentTime.getTime() + service.holdTtlMinutes * 60 * 1000),
      now: currentTime
    });

    return { ...hold, customerToken };
  }

  async function createPayment({ partnerId, idempotencyKey, body }) {
    if (typeof idempotencyKey !== 'string' || idempotencyKey.length < 8 || idempotencyKey.length > 128) {
      throw createHttpError(400, 'Idempotency-Key must be between 8 and 128 characters.', 'INVALID_IDEMPOTENCY_KEY');
    }
    if (!body || typeof body.holdReference !== 'string' || !/^TPK-[A-Z0-9]{6}$/.test(body.holdReference)) {
      throw createHttpError(400, 'A valid holdReference is required.', 'INVALID_PAYMENT_REQUEST');
    }

    await expireHolds();

    const response = await service.store.createPayment({
      partnerId,
      idempotencyKey,
      requestHash: requestHash(body),
      paymentId: crypto.randomUUID(),
      providerReference: `PSP-${crypto.randomUUID()}`,
      holdReference: body.holdReference,
      now: service.now()
    });

    // Replay ho to PSP ko dobara request nahi bhejte
    if (!response.replayed) await service.psp.acceptPayment(response);
    return response;
  }

  // Late ya cancelled payment ka refund PSP ko bhejta hai
  async function refundLatePayment(result) {
    const refund = await service.store.createLatePaymentRefund(result.bookingId, result.refundPaymentId);
    if (!refund || refund.amountPaisa === 0) return;

    await service.psp.refundPayment(refund.payment, refund.amountPaisa);
    await service.store.completeRefund(refund.id);
  }

  // Airline se ticket mangta hai. Timeout ya error aaye to baad mein dobara try hoga
  async function issueBooking(bookingId) {
    const booking = await service.store.getIssuance(bookingId);
    if (!booking) throw createHttpError(404, 'Booking was not found.', 'BOOKING_NOT_FOUND');

    // Har booking ki ek hi key, taake airline duplicate ticket na banaye
    const idempotencyKey = `airline:${bookingId}`;

    const canIssue = await service.store.recordIssuanceAttempt(bookingId, idempotencyKey);
    if (!canIssue) return;

    try {
      const issuance = await withTimeout(
        service.airline.issueTicket({ bookingId, idempotencyKey }),
        service.airlineTimeoutMs
      );
      await service.store.completeIssuance(bookingId, idempotencyKey, issuance.pnr);
    } catch (error) {
      await service.store.recordIssuanceAttempt(bookingId, idempotencyKey, error.message);
    }
  }

  async function processWebhook(event) {
    const statusIsValid = event && ['succeeded', 'failed'].includes(event.status);
    if (!statusIsValid || typeof event.providerReference !== 'string' || typeof event.eventId !== 'string') {
      throw createHttpError(400, 'Webhook payload is invalid.', 'INVALID_WEBHOOK');
    }

    const result = await service.store.processWebhook({ ...event, now: service.now() });

    if (result.refundPaymentId) await refundLatePayment(result);
    if (result.issueBookingId) await issueBooking(result.issueBookingId);
    return result;
  }

  async function retryPendingIssuances() {
    const pending = await service.store.getPendingIssuances();
    for (const booking of pending) {
      await issueBooking(booking.id);
    }
  }

  async function getBooking(bookingId, tokenHash) {
    const booking = await service.store.authorizeCustomer(bookingId, tokenHash, service.now());
    if (!booking) throw createHttpError(404, 'Booking was not found.', 'BOOKING_NOT_FOUND');
    return booking;
  }

  async function cancelBooking(bookingId, tokenHash) {
    if (!tokenHash) throw createHttpError(404, 'Booking was not found.', 'BOOKING_NOT_FOUND');

    const result = await service.store.requestCancellation({ bookingId, tokenHash, now: service.now() });

    if (result.refund) {
      await service.psp.refundPayment(result.refund, result.refundAmountPaisa);
      await service.store.completeRefund(result.refund.id);
    }
    return result;
  }

  async function retryPendingRefunds() {
    const pending = await service.store.getPendingRefunds();
    for (const refund of pending) {
      await service.psp.refundPayment(refund, refund.amountPaisa);
      await service.store.completeRefund(refund.id);
    }
  }

  // Functions ko service object mein laga kar wapas dete hain
  Object.assign(service, {
    listFlights,
    expireHolds,
    createHold,
    createPayment,
    processWebhook,
    refundLatePayment,
    issueBooking,
    retryPendingIssuances,
    getBooking,
    cancelBooking,
    retryPendingRefunds
  });

  return service;
}

module.exports = { createBookingService, requestHash, validatePassenger };