const crypto = require('node:crypto');
const { createHttpError } = require('../../middleware/errors');
const { addPaisa, calculateRefund } = require('../../services/money');

// Offer ki copy banata hai, taake test ke dauran asal data na badle
function copyOffer(offer) {
  return { ...offer, fare_rules: { ...offer.fare_rules } };
}

// Pehle ye "class MemoryStore" thi. Ab ye function hai jo ek object wapas deta hai.
function createMemoryStore(offers) {
  // ---------- Data (memory ke "tables") ----------
  const offerMap = new Map(offers.map((offer) => [offer.id, copyOffer(offer)]));
  const bookings = new Map();
  const holds = new Map();
  const tokens = new Map();
  const payments = new Map();
  const paymentsByReference = new Map();
  const idempotency = new Map();
  const refunds = new Map();
  const issuances = new Map();

  // ---------- Lock (ek waqt mein ek hi kaam) ----------
  // lock hamesha "pichle kaam ke khatam hone" ka promise hota hai
  let lock = Promise.resolve();

  async function exclusive(work) {
    const previous = lock;

    // Naya lock banao, jise hum kaam khatam hone par kholenge
    let release;
    lock = new Promise((resolve) => {
      release = resolve;
    });

    await previous; // pichle kaam ka intezar
    try {
      return await work();
    } finally {
      release(); // error aaye ya na aaye, agla kaam chalne do
    }
  }

  // ---------- Booking ka jawab ----------
  function bookingResult(booking, hold, payment) {
    const result = {
      id: booking.id,
      holdReference: booking.hold_reference,
      state: booking.state,
      amountPaisa: booking.amount_paisa,
      offer: booking.offer_snapshot,
      pnr: booking.pnr
    };
    if (hold) result.expiresAt = hold.expires_at.toISOString();
    if (payment) {
      result.payment = { id: payment.id, status: payment.status, amountPaisa: payment.amountPaisa };
    }
    return result;
  }

  // Do tokens ke hash barabar hain ya nahi (safe tareeqe se)
  function hashesMatch(a, b) {
    return a.length === b.length && crypto.timingSafeEqual(a, b);
  }

  // ---------- Flights ----------
  async function listFlights() {
    return [...offerMap.values()].map(copyOffer);
  }

  async function getFlight(id) {
    const offer = offerMap.get(id);
    return offer ? copyOffer(offer) : null;
  }

  // ---------- Hold ----------
  async function createHold({ offerId, passenger, bookingId, holdId, holdReference, tokenHash, tokenExpiresAt, expiresAt }) {
    return exclusive(() => {
      const offer = offerMap.get(offerId);
      if (!offer) throw createHttpError(404, 'Flight offer was not found.', 'OFFER_NOT_FOUND');
      if (offer.seats_left < 1) throw createHttpError(409, 'No seats remain on this flight.', 'NO_SEATS');

      offer.seats_left -= 1;

      const snapshot = {
        id: offer.id,
        flightNumber: offer.flight_number,
        origin: offer.origin,
        destination: offer.destination,
        departureAt: offer.departure_at,
        arrivalAt: offer.arrival_at,
        baseFarePaisa: offer.base_fare_paisa,
        taxesPaisa: offer.taxes_paisa,
        amountPaisa: addPaisa(offer.base_fare_paisa, offer.taxes_paisa),
        fareRules: { ...offer.fare_rules }
      };

      const booking = {
        id: bookingId,
        hold_reference: holdReference,
        offer_id: offerId,
        customer_name: passenger.name,
        customer_email: passenger.email,
        customer_phone: passenger.phone,
        offer_snapshot: snapshot,
        amount_paisa: snapshot.amountPaisa,
        state: 'HELD',
        pnr: null,
        cancel_requested: false
      };

      bookings.set(bookingId, booking);
      holds.set(bookingId, { id: holdId, status: 'ACTIVE', expires_at: expiresAt });
      tokens.set(bookingId, { hash: Buffer.from(tokenHash), expiresAt: tokenExpiresAt });

      return bookingResult(booking, holds.get(bookingId));
    });
  }

  async function expireHolds(now) {
    return exclusive(() => {
      let released = 0;

      for (const [bookingId, hold] of holds) {
        if (hold.status !== 'ACTIVE' || hold.expires_at > now) continue;

        const booking = bookings.get(bookingId);
        hold.status = 'EXPIRED';
        offerMap.get(booking.offer_id).seats_left += 1;
        if (booking.state !== 'CANCELLED') booking.state = 'EXPIRED';
        released += 1;
      }
      return released;
    });
  }

  // ---------- Payment ----------
  async function createPayment({ partnerId, idempotencyKey, requestHash, paymentId, providerReference, holdReference, now }) {
    return exclusive(() => {
      const key = `${partnerId}:${idempotencyKey}`;

      // Ye key pehle use ho chuki hai?
      const existing = idempotency.get(key);
      if (existing) {
        if (!crypto.timingSafeEqual(existing.hash, requestHash)) {
          throw createHttpError(409, 'Idempotency-Key was already used with a different request body.', 'IDEMPOTENCY_CONFLICT');
        }
        return { ...existing.response, replayed: true };
      }

      const booking = [...bookings.values()].find((item) => item.hold_reference === holdReference);
      if (!booking) throw createHttpError(404, 'Hold reference was not found.', 'HOLD_NOT_FOUND');

      const hold = holds.get(booking.id);
      if (hold.status !== 'ACTIVE' || hold.expires_at <= now || booking.state !== 'HELD') {
        throw createHttpError(409, 'This hold is no longer payable.', 'HOLD_EXPIRED');
      }

      const response = {
        paymentId,
        providerReference,
        holdReference,
        amountPaisa: booking.amount_paisa,
        status: 'pending'
      };
      idempotency.set(key, { hash: Buffer.from(requestHash), response });

      const payment = {
        id: paymentId,
        bookingId: booking.id,
        providerReference,
        amountPaisa: booking.amount_paisa,
        status: 'PENDING',
        webhookEventId: null
      };
      payments.set(paymentId, payment);
      paymentsByReference.set(providerReference, payment);
      booking.state = 'PAYMENT_PENDING';

      return { ...response, replayed: false };
    });
  }

  // ---------- Webhook ----------
  async function processWebhook({ eventId, providerReference, status, now }) {
    return exclusive(() => {
      const payment = paymentsByReference.get(providerReference);
      if (!payment) throw createHttpError(404, 'Payment reference was not found.', 'PAYMENT_NOT_FOUND');

      // Duplicate webhook
      if (payment.status !== 'PENDING') {
        const refund = refunds.get(payment.id);
        return refund && refund.status === 'PENDING'
          ? { duplicate: true, refundPaymentId: payment.id, bookingId: payment.bookingId }
          : { duplicate: true };
      }

      const booking = bookings.get(payment.bookingId);
      const hold = holds.get(booking.id);

      payment.status = status === 'succeeded' ? 'SUCCEEDED' : 'FAILED';
      payment.webhookEventId = eventId;

      if (status === 'succeeded') {
        const expired = hold.status !== 'ACTIVE' || hold.expires_at <= now;

        if (expired && hold.status === 'ACTIVE') {
          hold.status = 'EXPIRED';
          offerMap.get(booking.offer_id).seats_left += 1;
        }

        // Late ya cancel ke baad payment: refund hoga, ticket nahi
        if (booking.cancel_requested || ['CANCELLED', 'EXPIRED'].includes(booking.state) || expired) {
          booking.state = 'REFUND_PENDING';
          return { duplicate: false, refundPaymentId: payment.id, bookingId: booking.id };
        }

        hold.status = 'CONSUMED';
        booking.state = 'PAID_PENDING_ISSUANCE';
        return { duplicate: false, issueBookingId: booking.id };
      }

      // Payment fail hui
      if (!booking.cancel_requested && booking.state === 'PAYMENT_PENDING') {
        booking.state = 'PAYMENT_FAILED';
      }
      if (hold.status === 'ACTIVE') {
        hold.status = 'RELEASED';
        offerMap.get(booking.offer_id).seats_left += 1;
      }
      return { duplicate: false };
    });
  }

  // ---------- Customer access ----------
  async function authorizeCustomer(bookingId, tokenHash, now) {
    if (!tokenHash) return null;

    const token = tokens.get(bookingId);
    if (!token || token.expiresAt <= now || token.revoked) return null;
    if (!hashesMatch(token.hash, tokenHash)) return null;

    const booking = bookings.get(bookingId);
    if (!booking) return null;

    const payment = [...payments.values()].find((item) => item.bookingId === bookingId);
    return bookingResult(booking, holds.get(bookingId), payment);
  }

  // ---------- Cancellation ----------
  async function requestCancellation({ bookingId, tokenHash, now }) {
    return exclusive(() => {
      const token = tokens.get(bookingId);
      const booking = bookings.get(bookingId);

      const tokenIsValid = token && tokenHash && token.expiresAt > now && hashesMatch(token.hash, tokenHash);
      if (!booking || !tokenIsValid) {
        throw createHttpError(404, 'Booking was not found.', 'BOOKING_NOT_FOUND');
      }

      // Pehle hi cancel ho chuki
      if (['CANCELLED', 'REFUND_PENDING', 'REFUNDED'].includes(booking.state)) {
        const refund = [...refunds.values()].find((item) => item.bookingId === bookingId && item.status === 'PENDING');
        return refund
          ? { state: booking.state, duplicate: true, refundAmountPaisa: refund.amountPaisa, refund }
          : { state: booking.state, duplicate: true };
      }

      const hold = holds.get(bookingId);

      // Payment se pehle ya payment pending: cancel jeet jata hai
      if (['HELD', 'PAYMENT_PENDING'].includes(booking.state)) {
        const pendingPayment = booking.state === 'PAYMENT_PENDING';
        booking.state = 'CANCELLED';
        booking.cancel_requested = true;

        if (hold.status === 'ACTIVE') {
          hold.status = 'RELEASED';
          offerMap.get(booking.offer_id).seats_left += 1;
        }
        return { state: 'CANCELLED', duplicate: false, pendingPayment };
      }

      // Payment ho chuki hai: fare rules ke hisaab se refund
      const payment = [...payments.values()].find(
        (item) => item.bookingId === bookingId && item.status === 'SUCCEEDED'
      );
      if (!payment) throw createHttpError(409, 'No settled payment is available to refund.', 'PAYMENT_NOT_SETTLED');

      const rules = booking.offer_snapshot.fareRules;
      const amountPaisa = calculateRefund(payment.amountPaisa, rules, rules.cancellation_fee_paisa || 0);
      booking.cancel_requested = true;

      if (amountPaisa === 0) {
        booking.state = 'CANCELLED';
        return { state: 'CANCELLED', refundAmountPaisa: 0 };
      }

      const refund = { id: crypto.randomUUID(), paymentId: payment.id, bookingId, amountPaisa };
      refunds.set(payment.id, { ...refund, status: 'PENDING' });
      booking.state = 'REFUND_PENDING';

      return { state: 'REFUND_PENDING', refundAmountPaisa: amountPaisa, refund };
    });
  }

  // ---------- Refunds ----------
  async function createLatePaymentRefund(bookingId, paymentId) {
    const payment = payments.get(paymentId);
    if (!payment) throw createHttpError(404, 'Payment was not found.', 'PAYMENT_NOT_FOUND');

    const existing = refunds.get(paymentId);
    if (existing) return existing.status === 'PENDING' ? { ...existing, payment } : null;

    const refund = {
      id: crypto.randomUUID(),
      bookingId,
      paymentId,
      amountPaisa: payment.amountPaisa,
      status: 'PENDING',
      payment
    };
    refunds.set(paymentId, refund);
    return refund;
  }

  async function completeRefund(refundId) {
    const refund = [...refunds.values()].find((item) => item.id === refundId);
    if (!refund) throw createHttpError(404, 'Refund was not found.', 'REFUND_NOT_FOUND');

    refund.status = 'SUCCEEDED';
    bookings.get(refund.bookingId).state = 'REFUNDED';
    return true;
  }

  async function getPendingRefunds() {
    return [...refunds.values()]
      .filter((refund) => refund.status === 'PENDING')
      .map((refund) => ({ ...refund, payment: payments.get(refund.paymentId) }));
  }

  // ---------- Ticket issuance ----------
  async function getIssuance(bookingId) {
    const booking = bookings.get(bookingId);
    return booking ? bookingResult(booking, holds.get(bookingId)) : null;
  }

  async function recordIssuanceAttempt(bookingId, idempotencyKey, errorMessage = null) {
    const booking = bookings.get(bookingId);
    if (!booking || !['PAID_PENDING_ISSUANCE', 'ISSUANCE_PENDING'].includes(booking.state)) return false;

    const attempt = issuances.get(bookingId) || { idempotencyKey, attemptCount: 0, status: 'PENDING' };
    attempt.attemptCount += 1;
    attempt.status = 'PENDING';
    attempt.lastError = errorMessage;
    issuances.set(bookingId, attempt);

    if (errorMessage) booking.state = 'ISSUANCE_PENDING';
    return true;
  }

  async function completeIssuance(bookingId, idempotencyKey, pnr) {
    const booking = bookings.get(bookingId);
    const attempt = issuances.get(bookingId);

    // Ticket aane se pehle customer cancel kar chuka tha
    if (booking.cancel_requested || ['CANCELLED', 'REFUND_PENDING', 'REFUNDED'].includes(booking.state)) {
      booking.pnr = pnr;
      if (attempt) attempt.status = 'SUCCEEDED';
      return { cancelled: true, pnr };
    }

    booking.state = 'TICKETED';
    booking.pnr = pnr;
    if (attempt) attempt.status = 'SUCCEEDED';
    return { cancelled: false, pnr };
  }

  async function getPendingIssuances() {
    return [...bookings.values()]
      .filter((booking) => ['PAID_PENDING_ISSUANCE', 'ISSUANCE_PENDING'].includes(booking.state))
      .map((booking) => ({ id: booking.id }));
  }

  async function findBookingByReference(reference) {
    const booking = [...bookings.values()].find((item) => item.hold_reference === reference);
    return booking ? bookingResult(booking, holds.get(booking.id)) : null;
  }

  return {
    // Tests in Maps ko seedha dekhte hain (jaise store.bookings.get(...))
    offers: offerMap,
    bookings,
    holds,
    tokens,
    payments,
    refunds,
    issuances,

    listFlights,
    getFlight,
    createHold,
    expireHolds,
    createPayment,
    processWebhook,
    authorizeCustomer,
    requestCancellation,
    createLatePaymentRefund,
    completeRefund,
    getPendingRefunds,
    getIssuance,
    recordIssuanceAttempt,
    completeIssuance,
    getPendingIssuances,
    findBookingByReference
  };
}

module.exports = { createMemoryStore };