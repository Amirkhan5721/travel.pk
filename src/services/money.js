// Sirf aise amounts allow hain: "84250", "84250.5", "84250.50"
const DECIMAL_AMOUNT = /^(0|[1-9]\d*)(?:\.(\d{1,2}))?$/;

// "84250.50" (string) ko paisa (integer) mein badalta hai: 8425050
// Float use nahi hota, is liye 0.1 + 0.2 wali galti nahi hoti
function decimalToPaisa(value) {
  if (typeof value !== 'string' && typeof value !== 'number') {
    throw new TypeError('Amount must be a decimal string or number.');
  }

  const text = String(value);
  const match = DECIMAL_AMOUNT.exec(text);
  if (!match) throw new RangeError('Amount must have at most two decimal places.');

  const rupees = BigInt(match[1]);
  const paisa = BigInt((match[2] || '').padEnd(2, '0') || '0');
  const total = rupees * 100n + paisa;

  if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Amount exceeds the safe integer range.');
  }
  return Number(total);
}

// Refund ka hisaab: jama shuda raqam minus cancellation fee
// Agar fare refundable nahi hai to refund 0 hoga
function calculateRefund(collectedPaisa, fareRules, cancellationFeePaisa = 0) {
  const values = { collectedPaisa, cancellationFeePaisa };
  for (const [name, value] of Object.entries(values)) {
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new RangeError(`${name} must be a non-negative integer number of paisa.`);
    }
  }

  if (!fareRules || fareRules.refundable !== true) return 0;

  const fee = Math.min(collectedPaisa, cancellationFeePaisa);
  return Math.max(0, collectedPaisa - fee);
}

// Kai amounts ko jama karta hai (BigInt se, taake galti na ho)
function addPaisa(...amounts) {
  let total = 0n;

  for (const amount of amounts) {
    if (!Number.isSafeInteger(amount) || amount < 0) {
      throw new RangeError('Each amount must be a non-negative integer number of paisa.');
    }
    total += BigInt(amount);
  }

  if (total > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Total exceeds the safe integer range.');
  }
  return Number(total);
}

// 8425050 ko "PKR 84,250.50" bana kar dikhata hai
function formatPkr(paisa) {
  if (!Number.isSafeInteger(paisa) || paisa < 0) {
    throw new RangeError('Paisa must be a non-negative safe integer.');
  }

  const amount = BigInt(paisa);
  const rupees = new Intl.NumberFormat('en-PK').format(amount / 100n);
  const remainder = String(amount % 100n).padStart(2, '0');
  return `PKR ${rupees}.${remainder}`;
}

module.exports = { decimalToPaisa, calculateRefund, addPaisa, formatPkr };