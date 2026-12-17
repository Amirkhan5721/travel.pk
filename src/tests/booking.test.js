const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { createBookingService } = require('../services/booking-service');
const { decimalToPaisa, calculateRefund, addPaisa, formatPkr } = require('../services/money');
const { createAirlineStub } = require('../stubs/airline');
const { signWebhook, verifyWebhook } = require('../stubs/psp');
const { createMemoryStore } = require('./helpers/memory-store');

// ---------- Test ke helpers ----------

// Ek nakli flight offer
function offer({ seats = 4, refundable = true } = {}) {
  return {
    id: 'offer-test-001',
    flight_number: 'TP-101',
    origin: 'LHE',
    destination: 'KHI',
    departure_at: '2027-01-10 08:15:00',
    arrival_at: '2027-01-10 10:00:00',
    base_fare_paisa: 2500000,
    taxes_paisa: 500000,
    seats_left: seats,
    fare_rules: {
      refundable,
      cancellation_fee_paisa: 250000,
      changes: 'Changes allowed for a fee',
      baggage: '20 kg checked baggage'
    }
  };
}

// Har test ke liye naya, saaf setup. "time" apni marzi se aage badha sakte hain.
function fixture(options = {}) {
  let time = new Date('2026-12-15T10:00:00.000Z');
  const store = createMemoryStore([offer(options)]);
  const pspCalls = { accepted: 0, refunds: 0 };

  const psp = {
    async acceptPayment() {
      pspCalls.accepted += 1;
      return { httpStatus: 202, accepted: true };
    },
    async refundPayment() {
      pspCalls.refunds += 1;
      return { accepted: true };
    }
  };

  const airline = createAirlineStub({ mode: 'normal', failureRate: 0 });

  const service = createBookingService({
    store,
    psp,
    airline,
    holdTtlMinutes: 20,
    airlineTimeoutMs: 3000,
    now: () => new Date(time)
  });

  function advance(milliseconds) {
    time = new Date(time.getTime() + milliseconds);
  }

  return { store, service, pspCalls, airline, advance };
}

async function createHold(service) {
  return service.createHold({
    offerId: 'offer-test-001',
    passenger: { name: 'Amina Example', email: 'amina@example.test', phone: '+92 300 1234567' }
  });
}

async function startPayment(service, hold, key = `payment-${crypto.randomUUID()}`) {
  return service.createPayment({
    partnerId: 'assessment-demo',
    idempotencyKey: key,
    body: { holdReference: hold.holdReference }
  });
}

function tokenHash(token) {
  return crypto.createHash('sha256').update(token).digest();
}

// ---------- Tests ----------

test('decimal supplier prices are converted to integer paisa without floating-point arithmetic', () => {
  assert.equal(decimalToPaisa('84250.50'), 8425050);
  assert.equal(decimalToPaisa('0.07'), 7);
  assert.throws(() => addPaisa(Number.MAX_SAFE_INTEGER, 1), /safe integer range/);
  assert.equal(formatPkr(8425050), 'PKR 84,250.50');
  assert.throws(() => decimalToPaisa('84250.501'), /at most two decimal places/);
  assert.throws(() => decimalToPaisa('1e3'), /at most two decimal places/);
});

test('SQL seed contains exactly six offers, two non-refundable fares and one one-seat fare', () => {
  const schema = fs.readFileSync(path.join(__dirname, '..', 'database', 'schema.sql'), 'utf8');
  const rows = schema.split(/\r?\n/).filter((line) => /^\s*\('offer-/.test(line));

  assert.equal(rows.length, 6);
  assert.equal(rows.filter((line) => /"refundable":false/.test(line)).length, 2);
  assert.equal(rows.filter((line) => /, 1, '\{/.test(line)).length, 1);
  assert.ok(rows.every((line) => /'LHE', 'KHI'|'KHI', 'DXB'|'ISB', 'JED'/.test(line)));
  assert.ok(rows.every((line) => !/\b\d+\.\d+\b/.test(line)));
});

test('a hold snapshots the offer, reserves a seat and expires after 20 minutes', async () => {
  const { service, store, advance } = fixture({ seats: 2 });
  const hold = await createHold(service);

  assert.match(hold.holdReference, /^TPK-[A-Z0-9]{6}$/);
  assert.equal(hold.amountPaisa, 3000000);
  assert.equal((await store.getFlight('offer-test-001')).seats_left, 1);
  assert.equal(hold.expiresAt, '2026-12-15T10:20:00.000Z');

  advance(20 * 60 * 1000);
  await service.listFlights();
  await service.listFlights();
  assert.equal((await store.getFlight('offer-test-001')).seats_left, 2);
});

test('only one concurrent customer can hold the last seat', async () => {
  const { service } = fixture({ seats: 1 });
  const results = await Promise.allSettled([createHold(service), createHold(service)]);

  assert.equal(results.filter((item) => item.status === 'fulfilled').length, 1);
  assert.equal(results.filter((item) => item.status === 'rejected' && item.reason.status === 409).length, 1);
});

test('the same payment idempotency key replays the original payment without a second PSP request', async () => {
  const { service, pspCalls } = fixture();
  const hold = await createHold(service);

  const first = await startPayment(service, hold, 'idem-payment-001');
  const replay = await startPayment(service, hold, 'idem-payment-001');

  assert.equal(first.paymentId, replay.paymentId);
  assert.equal(replay.replayed, true);
  assert.equal(pspCalls.accepted, 1);
});

test('reusing a payment idempotency key for a different request returns 409', async () => {
  const { service } = fixture();
  const hold = await createHold(service);
  await startPayment(service, hold, 'idem-payment-002');

  await assert.rejects(
    service.createPayment({
      partnerId: 'assessment-demo',
      idempotencyKey: 'idem-payment-002',
      body: { holdReference: hold.holdReference, currency: 'USD' }
    }),
    (error) => error.status === 409 && error.code === 'IDEMPOTENCY_CONFLICT'
  );
});

test('concurrent identical payment requests create one PSP payment', async () => {
  const { service, pspCalls } = fixture();
  const hold = await createHold(service);

  const payments = await Promise.all([
    startPayment(service, hold, 'idem-payment-003'),
    startPayment(service, hold, 'idem-payment-003')
  ]);

  assert.equal(payments[0].paymentId, payments[1].paymentId);
  assert.equal(pspCalls.accepted, 1);
});

test('PSP HMAC signature and timestamp are validated', () => {
  const rawBody = '{"eventId":"event-1"}';
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = signWebhook('test-secret', timestamp, rawBody);

  assert.equal(verifyWebhook({ secret: 'test-secret', timestamp, signature, rawBody }), true);
  assert.equal(verifyWebhook({ secret: 'wrong-secret', timestamp, signature, rawBody }), false);
  assert.equal(
    verifyWebhook({
      secret: 'test-secret',
      timestamp: String(Number(timestamp) - 600),
      signature,
      rawBody
    }),
    false
  );
});

test('duplicate successful webhook delivery issues one ticket', async () => {
  const { service, airline } = fixture();
  const hold = await createHold(service);
  const payment = await startPayment(service, hold);
  const event = { eventId: 'event-duplicate-1', providerReference: payment.providerReference, status: 'succeeded' };

  await service.processWebhook(event);
  const duplicate = await service.processWebhook(event);
  const booking = await service.getBooking(hold.id, tokenHash(hold.customerToken));

  assert.equal(duplicate.duplicate, true);
  assert.equal(booking.state, 'TICKETED');
  assert.ok(booking.pnr);
  assert.equal(airline.successfulIssuances, 1);
});

test('a timely successful payment keeps its seat reserved beyond the original hold expiry', async () => {
  const { service, store, advance } = fixture({ seats: 1 });
  const hold = await createHold(service);
  const payment = await startPayment(service, hold);

  await service.processWebhook({
    eventId: 'event-before-expiry-1',
    providerReference: payment.providerReference,
    status: 'succeeded'
  });

  advance(21 * 60 * 1000);
  await service.expireHolds();

  assert.equal((await store.getFlight('offer-test-001')).seats_left, 0);
  assert.equal((await service.getBooking(hold.id, tokenHash(hold.customerToken))).state, 'TICKETED');
});

test('a successful payment after hold expiry is refunded and never ticketed', async () => {
  const { service, store, pspCalls, airline, advance } = fixture();
  const hold = await createHold(service);
  const payment = await startPayment(service, hold);

  advance(21 * 60 * 1000);
  await service.listFlights();
  await service.processWebhook({
    eventId: 'event-late-1',
    providerReference: payment.providerReference,
    status: 'succeeded'
  });

  const booking = await service.getBooking(hold.id, tokenHash(hold.customerToken));
  assert.equal(booking.state, 'REFUNDED');
  assert.equal(pspCalls.refunds, 1);
  assert.equal(airline.successfulIssuances, 0);
  assert.equal((await store.getFlight('offer-test-001')).seats_left, 4);
});

test('cancellation while payment is pending wins and a late success is refunded without ticketing', async () => {
  const { service, pspCalls, airline } = fixture();
  const hold = await createHold(service);
  const payment = await startPayment(service, hold);

  const cancelled = await service.cancelBooking(hold.id, tokenHash(hold.customerToken));
  assert.equal(cancelled.state, 'CANCELLED');

  await service.processWebhook({
    eventId: 'event-cancel-race-1',
    providerReference: payment.providerReference,
    status: 'succeeded'
  });

  const booking = await service.getBooking(hold.id, tokenHash(hold.customerToken));
  assert.equal(booking.state, 'REFUNDED');
  assert.equal(pspCalls.refunds, 1);
  assert.equal(airline.successfulIssuances, 0);
});

test('concurrent cancellation and successful payment leave a reconciled refund state', async () => {
  const { service, pspCalls } = fixture();
  const hold = await createHold(service);
  const payment = await startPayment(service, hold);

  await Promise.all([
    service.cancelBooking(hold.id, tokenHash(hold.customerToken)),
    service.processWebhook({
      eventId: 'event-concurrent-cancel-1',
      providerReference: payment.providerReference,
      status: 'succeeded'
    })
  ]);

  const booking = await service.getBooking(hold.id, tokenHash(hold.customerToken));
  assert.equal(booking.state, 'REFUNDED');
  assert.equal(pspCalls.refunds, 1);
});

test('customer token is restricted to its own booking and mismatches return 404', async () => {
  const { service } = fixture({ seats: 3 });
  const first = await createHold(service);
  const second = await createHold(service);

  await assert.rejects(
    service.getBooking(second.id, tokenHash(first.customerToken)),
    (error) => error.status === 404
  );
  assert.equal((await service.getBooking(first.id, tokenHash(first.customerToken))).id, first.id);
});

test('a slow airline times out, then retry with the same idempotency key returns its original PNR', async () => {
  const { store, service } = fixture();

  // Airline ko slow (6 second) kar do, aur timeout sirf 20ms rakho
  const slowAirline = createAirlineStub({ mode: 'slow', failureRate: 0 });
  service.airline = slowAirline;
  service.airlineTimeoutMs = 20;

  const hold = await createHold(service);
  const payment = await startPayment(service, hold);

  await service.processWebhook({
    eventId: 'event-airline-timeout-1',
    providerReference: payment.providerReference,
    status: 'succeeded'
  });
  assert.equal((await store.getIssuance(hold.id)).state, 'ISSUANCE_PENDING');

  // Airline ke 6 second poore hone ka intezar
  await new Promise((resolve) => setTimeout(resolve, 6100));
  await service.retryPendingIssuances();

  const booking = await service.getBooking(hold.id, tokenHash(hold.customerToken));
  assert.equal(booking.state, 'TICKETED');
  assert.match(booking.pnr, /^[A-F0-9]{8}$/);
  assert.equal(slowAirline.successfulIssuances, 1);
});

test('refunds honor non-refundable rules and cap cancellation fees at the collected amount', () => {
  assert.equal(calculateRefund(1000, { refundable: false }, 0), 0);
  assert.equal(calculateRefund(1000, { refundable: true }, 250), 750);
  assert.equal(calculateRefund(1000, { refundable: true }, 1200), 0);
  assert.equal(calculateRefund(1000, { refundable: true }, 0), 1000);
});