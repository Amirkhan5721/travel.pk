const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

// Pehle ye "class PspStub" thi. Ab ye function hai.
function createPspStub({
  secret,
  successRate = 0.85,
  duplicateRate = 0.1,
  baseUrl,
  fetchImpl = fetch,
  random = Math.random
}) {
  // Jin payments ka refund ho chuka hai unki list
  const refunds = new Set();

  // Webhook bhejne ka kaam, wait ke baad
  async function deliverAfter(wait, payload) {
    await delay(wait);

    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signWebhook(secret, timestamp, payload);

    const response = await fetchImpl(`${baseUrl}/api/webhooks/psp`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-psp-timestamp': timestamp,
        'x-psp-signature': signature
      },
      body: payload
    });

    if (!response.ok) {
      const body = await response.text();
      throw new Error(`PSP webhook delivery failed (${response.status}): ${body}`);
    }
  }

  // Webhook peeche background mein bhejta hai (await nahi karte, taake 202 foran wapas jaye)
  // Error aaye to sirf console mein dikhata hai, server band nahi hota
  async function scheduleDelivery(wait, payload) {
    try {
      await deliverAfter(wait, payload);
    } catch (error) {
      console.error('PSP stub webhook delivery failed:', error);
    }
  }

  async function acceptPayment(payment) {
    const outcome = random() < successRate ? 'succeeded' : 'failed';
    const eventId = crypto.randomUUID();
    const payload = JSON.stringify({
      eventId,
      providerReference: payment.providerReference,
      status: outcome,
      amountPaisa: payment.amountPaisa
    });
    const wait = Math.floor(random() * 2001); // 0 se 2 second

    // await nahi lagaya, ye jaan boojh kar hai (background mein chalega)
    scheduleDelivery(wait, payload);

    // Kabhi kabhi wohi webhook dobara bhejta hai (duplicate test karne ke liye)
    if (random() < duplicateRate) {
      scheduleDelivery(wait + 50 + Math.floor(random() * 250), payload);
    }

    return {
      httpStatus: 202,
      accepted: true,
      providerReference: payment.providerReference,
      status: 'pending'
    };
  }

  async function refundPayment(payment, amountPaisa) {
    const refundKey = payment.paymentId || payment.id;

    if (refunds.has(refundKey)) {
      return { accepted: true, duplicate: true, amountPaisa };
    }

    refunds.add(refundKey);
    return { accepted: true, duplicate: false, amountPaisa };
  }

  return { acceptPayment, refundPayment };
}

// Webhook ka signature banata hai: HMAC-SHA256 (timestamp + body se)
function signWebhook(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody}`).digest('hex');
}

// Check karta hai ke signature sahi hai aur timestamp 5 minute ke andar hai
function verifyWebhook({ secret, timestamp, signature, rawBody, now = Date.now(), toleranceSeconds = 300 }) {
  if (!secret || !timestamp || !signature || !rawBody) return false;
  if (!/^\d+$/.test(timestamp)) return false;

  const timestampMs = Number(timestamp) * 1000;
  if (!Number.isSafeInteger(timestampMs) || Math.abs(now - timestampMs) > toleranceSeconds * 1000) {
    return false;
  }

  const expected = Buffer.from(signWebhook(secret, timestamp, rawBody), 'hex');
  const actual = Buffer.from(signature, 'hex');

  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

module.exports = { createPspStub, signWebhook, verifyWebhook };