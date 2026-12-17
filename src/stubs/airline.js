const crypto = require('node:crypto');
const { setTimeout: delay } = require('node:timers/promises');

// Pehle ye "class AirlineStub" thi. Ab ye ek function hai jo ek object wapas deta hai.
// Is object ke andar issueTicket() aur successfulIssuances hain.
function createAirlineStub({ mode = 'normal', failureRate = 0.1, random = Math.random } = {}) {
  // Har idempotency key ke liye ek hi ticket request yaad rakhta hai
  const issuances = new Map();
  let successfulIssuances = 0;

  // Asli ticket banane ka kaam (slow ya flaky ho sakta hai)
  async function createTicket(bookingId) {
    if (mode === 'slow' || mode === 'timeout') await delay(6000);

    if (mode === 'flaky' && random() < failureRate) {
      throw new Error('Temporary airline issuance failure.');
    }

    const pnr = crypto.randomBytes(4).toString('hex').toUpperCase();
    successfulIssuances += 1;
    return { pnr, bookingId };
  }

  async function issueTicket({ bookingId, idempotencyKey }) {
    if (!idempotencyKey) throw new Error('Airline idempotency key is required.');

    // Same key dobara aaye to wahi purana jawab do (duplicate ticket nahi banega)
    if (issuances.has(idempotencyKey)) return issuances.get(idempotencyKey);

    const issuance = createTicket(bookingId);
    issuances.set(idempotencyKey, issuance);

    try {
      return await issuance;
    } catch (error) {
      // Agar fail hua to key hata do, taake dobara koshish ho sake
      if (issuances.get(idempotencyKey) === issuance) issuances.delete(idempotencyKey);
      throw error;
    }
  }

  return {
    issueTicket,
    // Tests mein airline.successfulIssuances likha hai, is liye getter diya hai
    get successfulIssuances() {
      return successfulIssuances;
    }
  };
}

// Agar promise timeoutMs se zyada le to error de do (airline ka 3 second wala timeout)
async function withTimeout(promise, timeoutMs) {
  let timer;

  const timeoutPromise = new Promise((resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Airline request timed out after ${timeoutMs} ms.`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { createAirlineStub, withTimeout };