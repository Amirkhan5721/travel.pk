const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { createApp } = require('../app');
const { createBookingService } = require('../services/booking-service');
const { signWebhook } = require('../stubs/psp');
const { createAirlineStub } = require('../stubs/airline');
const { createMemoryStore } = require('./helpers/memory-store');

test('Express API auth, EJS listing, customer isolation and signed PSP callback work together', async (t) => {
  const store = createMemoryStore([{
    id: 'offer-app-001',
    flight_number: 'TP-102',
    origin: 'LHE',
    destination: 'KHI',
    departure_at: '2027-01-10 08:15:00',
    arrival_at: '2027-01-10 10:00:00',
    base_fare_paisa: 2500000,
    taxes_paisa: 500000,
    seats_left: 4,
    fare_rules: { refundable: true, cancellation_fee_paisa: 100000, changes: 'Changes allowed', baggage: '20 kg' }
  }]);

  const partnerToken = 'test-partner-token';
  const partnerHash = crypto.createHash('sha256').update(partnerToken).digest();

  // Test ke liye partner login ka apna chhota version
  store.authenticatePartner = async (partnerId, hash) => {
    if (partnerId !== 'test-partner' || !crypto.timingSafeEqual(partnerHash, hash)) return null;
    return { id: partnerId, scopes: ['holds:create', 'payments:create'] };
  };

  // PSP ka nakli version: sirf payments yaad rakhta hai
  const acceptedPayments = [];
  const psp = {
    async acceptPayment(payment) {
      acceptedPayments.push(payment);
      return { httpStatus: 202 };
    },
    async refundPayment() {
      return { accepted: true };
    }
  };

  const service = createBookingService({
    store,
    psp,
    airline: createAirlineStub({ failureRate: 0 })
  });

  const secret = 'test-webhook-secret';
  const app = createApp({
    service,
    store,
    config: { partnerId: 'test-partner', webhookSecret: secret }
  });

  const server = app.listen(0);
  t.after(() => new Promise((resolve) => server.close(resolve)));
  await new Promise((resolve) => server.once('listening', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  // ---------- Website (EJS pages) ----------
  const listing = await fetch(baseUrl);
  assert.equal(listing.status, 200);
  assert.match(await listing.text(), /Compare flights from Pakistan/);

  const details = await fetch(`${baseUrl}/flights/offer-app-001`);
  assert.equal(details.status, 200);
  assert.match(await details.text(), /Traveler contact information/);

  const webHoldResponse = await fetch(`${baseUrl}/flights/offer-app-001/hold`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      name: 'Web Traveler',
      email: 'web@example.test',
      phone: '+92 300 1234567'
    })
  });
  assert.equal(webHoldResponse.status, 200);
  assert.match(await webHoldResponse.text(), /Temporary hold created/);

  const cookie = webHoldResponse.headers.get('set-cookie').split(';')[0];
  const webHold = [...store.bookings.values()].find((booking) => booking.customer_name === 'Web Traveler');

  const webBookingPage = await fetch(`${baseUrl}/bookings/${webHold.id}`, { headers: { cookie } });
  assert.equal(webBookingPage.status, 200);
  assert.match(await webBookingPage.text(), /Web Traveler|TP-102/);

  const webPayment = await fetch(`${baseUrl}/pay`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      holdReference: webHold.hold_reference,
      idempotencyKey: 'web-payment-001'
    }),
    redirect: 'manual'
  });
  assert.equal(webPayment.status, 302);

  const paymentLocation = webPayment.headers.get('location');
  const paymentPage = await fetch(`${baseUrl}${paymentLocation}`, { headers: { cookie } });
  assert.equal(paymentPage.status, 200);
  assert.match(await paymentPage.text(), /Payment status/);

  const webCancellation = await fetch(`${baseUrl}/bookings/${webHold.id}/cancel`, {
    method: 'POST',
    headers: { cookie },
    redirect: 'manual'
  });
  assert.equal(webCancellation.status, 302);
  assert.equal(store.bookings.get(webHold.id).state, 'CANCELLED');

  // ---------- Partner API ----------
  const headers = {
    authorization: `Bearer ${partnerToken}`,
    'content-type': 'application/json'
  };

  const holdResponse = await fetch(`${baseUrl}/api/holds`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      offerId: 'offer-app-001',
      passenger: { name: 'Amina Example', email: 'amina@example.test', phone: '+92 300 1234567' }
    })
  });
  assert.equal(holdResponse.status, 201);
  const hold = await holdResponse.json();

  // Customer token ke baghair booking nahi dikhti
  const hiddenBooking = await fetch(`${baseUrl}/api/bookings/${hold.id}`);
  assert.equal(hiddenBooking.status, 404);

  const ownedBooking = await fetch(`${baseUrl}/api/bookings/${hold.id}`, {
    headers: { 'x-customer-token': hold.customerToken }
  });
  assert.equal(ownedBooking.status, 200);

  const paymentResponse = await fetch(`${baseUrl}/api/payments`, {
    method: 'POST',
    headers: { ...headers, 'idempotency-key': 'integration-payment-001' },
    body: JSON.stringify({ holdReference: hold.holdReference })
  });
  assert.equal(paymentResponse.status, 202);
  const payment = await paymentResponse.json();
  assert.equal(acceptedPayments.length, 2);

  // ---------- Signed webhook ----------
  const webhookBody = JSON.stringify({
    eventId: 'integration-event-1',
    providerReference: payment.providerReference,
    status: 'succeeded',
    amountPaisa: payment.amountPaisa
  });
  const timestamp = String(Math.floor(Date.now() / 1000));

  const webhook = await fetch(`${baseUrl}/api/webhooks/psp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-psp-timestamp': timestamp,
      'x-psp-signature': signWebhook(secret, timestamp, webhookBody)
    },
    body: webhookBody
  });
  assert.equal(webhook.status, 200);

  const customerHash = crypto.createHash('sha256').update(hold.customerToken).digest();
  const booking = await service.getBooking(hold.id, customerHash);
  assert.equal(booking.state, 'TICKETED');

  // Galat signature wala webhook reject hona chahiye
  const badWebhook = await fetch(`${baseUrl}/api/webhooks/psp`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-psp-timestamp': timestamp,
      'x-psp-signature': '00'.repeat(32)
    },
    body: webhookBody
  });
  assert.equal(badWebhook.status, 401);
});