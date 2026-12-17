const crypto = require('node:crypto');
const { createHttpError } = require('../middleware/errors');
const { addPaisa, calculateRefund } = require('../services/money');

// ---------- Chhote helper functions ----------

// JS Date ko MySQL ke format mein badalta hai: "2027-01-10 08:15:00"
function mysqlDate(date) {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

// MySQL ki date ko wapas JS Date banata hai
function dateFromMysql(value) {
  return value instanceof Date ? value : new Date(`${value}Z`);
}

// JSON column kabhi string aata hai kabhi object, dono ko object bana deta hai
function json(value) {
  return typeof value === 'string' ? JSON.parse(value) : value;
}

// Database se aaya paisa (BigInt string) ko safe number mein badalta hai
function paisaFromDatabase(value) {
  const amount = BigInt(value);
  if (amount < 0n || amount > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new RangeError('Stored paisa amount exceeds the safe integer range.');
  }
  return Number(amount);
}

// Pehle ye "class MysqlStore" thi. Ab ye function hai jo ek object wapas deta hai.
// Is object mein saare database ke kaam (functions) hote hain.
function createMysqlStore(pool) {
  // ---------- Transaction helper ----------
  // Ye function: connection leta hai, transaction shuru karta hai,
  // aap ka kaam (work) chalata hai, theek raha to commit karta hai,
  // error aaya to rollback karta hai, aur aakhir mein connection wapas karta hai.
  async function withTransaction(work) {
    const connection = await pool.getConnection();
    try {
      await connection.beginTransaction();
      const result = await work(connection);
      await connection.commit();
      return result;
    } catch (error) {
      await connection.rollback();
      throw error;
    } finally {
      connection.release();
    }
  }

  // ---------- Partner ----------

  async function initializePartner(partnerId, tokenHash) {
    await pool.execute(
      'INSERT INTO partners (id, name) VALUES (?, ?) ON DUPLICATE KEY UPDATE active = TRUE',
      [partnerId, 'Assessment Demo Partner']
    );
    if (!tokenHash) return;

    // Purane tokens band kar do
    await pool.execute(
      'UPDATE partner_tokens SET revoked_at = UTC_TIMESTAMP() WHERE partner_id = ?',
      [partnerId]
    );
    // Naya token (sirf hash) save karo
    await pool.execute(
      `INSERT INTO partner_tokens (partner_id, token_hash, scopes)
       VALUES (?, ?, ?)
       ON DUPLICATE KEY UPDATE scopes = VALUES(scopes), revoked_at = NULL`,
      [partnerId, tokenHash, JSON.stringify(['holds:create', 'payments:create'])]
    );
  }

  async function authenticatePartner(partnerId, tokenHash) {
    const [rows] = await pool.execute(
      `SELECT p.id, pt.scopes
       FROM partners p JOIN partner_tokens pt ON pt.partner_id = p.id
       WHERE p.id = ? AND p.active = TRUE AND pt.token_hash = ?
         AND pt.revoked_at IS NULL AND (pt.expires_at IS NULL OR pt.expires_at > UTC_TIMESTAMP())
       LIMIT 1`,
      [partnerId, tokenHash]
    );
    return rows[0] ? { id: rows[0].id, scopes: json(rows[0].scopes) } : null;
  }

  // ---------- Flights ----------

  // Database ki row ko saaf object banata hai (paisa numbers mein, rules object mein)
  function toOffer(row) {
    return {
      ...row,
      base_fare_paisa: paisaFromDatabase(row.base_fare_paisa),
      taxes_paisa: paisaFromDatabase(row.taxes_paisa),
      seats_left: Number(row.seats_left),
      fare_rules: json(row.fare_rules)
    };
  }

  async function listFlights() {
    const [rows] = await pool.execute('SELECT * FROM fare_offers ORDER BY departure_at, id');
    return rows.map(toOffer);
  }

  async function getFlight(id) {
    const [rows] = await pool.execute('SELECT * FROM fare_offers WHERE id = ?', [id]);
    return rows[0] ? toOffer(rows[0]) : null;
  }

  // ---------- Booking result (jawab ka format) ----------

  function bookingResult(row) {
    const result = {
      id: row.id,
      holdReference: row.hold_reference,
      state: row.state,
      amountPaisa: paisaFromDatabase(row.amount_paisa),
      offer: json(row.offer_snapshot),
      pnr: row.pnr || null
    };
    if (row.expires_at) result.expiresAt = row.expires_at;
    if (row.payment_id) {
      result.payment = {
        id: row.payment_id,
        status: row.payment_status,
        amountPaisa: paisaFromDatabase(row.payment_amount_paisa)
      };
    }
    if (row.attempt_count !== undefined) result.attemptCount = Number(row.attempt_count);
    if (row.idempotency_key) result.airlineIdempotencyKey = row.idempotency_key;
    return result;
  }

  // ---------- Hold (seat rok kar rakhna) ----------

  async function createHold({ offerId, passenger, bookingId, holdId, holdReference, tokenHash, tokenExpiresAt, expiresAt }) {
    return withTransaction(async (connection) => {
      // FOR UPDATE se row lock hoti hai, taake do log aakhri seat ek saath na le sakein
      const [offers] = await connection.execute('SELECT * FROM fare_offers WHERE id = ? FOR UPDATE', [offerId]);
      if (!offers[0]) throw createHttpError(404, 'Flight offer was not found.', 'OFFER_NOT_FOUND');
      if (Number(offers[0].seats_left) < 1) throw createHttpError(409, 'No seats remain on this flight.', 'NO_SEATS');

      const offer = toOffer(offers[0]);

      // Us waqt ki qeemat aur rules ki copy (snapshot) save karte hain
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
        fareRules: offer.fare_rules
      };

      await connection.execute('UPDATE fare_offers SET seats_left = seats_left - 1 WHERE id = ? AND seats_left > 0', [offerId]);
      await connection.execute(
        `INSERT INTO bookings
          (id, hold_reference, offer_id, customer_name, customer_email, customer_phone, offer_snapshot, amount_paisa, state)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'HELD')`,
        [bookingId, holdReference, offerId, passenger.name, passenger.email, passenger.phone, JSON.stringify(snapshot), snapshot.amountPaisa]
      );
      await connection.execute(
        'INSERT INTO holds (id, booking_id, status, expires_at) VALUES (?, ?, ?, ?)',
        [holdId, bookingId, 'ACTIVE', mysqlDate(expiresAt)]
      );
      await connection.execute(
        'INSERT INTO customer_tokens (booking_id, token_hash, expires_at) VALUES (?, ?, ?)',
        [bookingId, tokenHash, mysqlDate(tokenExpiresAt)]
      );

      return bookingResult({
        id: bookingId,
        hold_reference: holdReference,
        amount_paisa: snapshot.amountPaisa,
        state: 'HELD',
        offer_snapshot: snapshot,
        expires_at: expiresAt
      });
    });
  }

  // Jin holds ka waqt khatam ho gaya unki seat wapas kar deta hai
  async function expireHolds(now = new Date()) {
    return withTransaction(async (connection) => {
      const [bookings] = await connection.execute(
        `SELECT b.id, b.offer_id
         FROM bookings b
         WHERE EXISTS (
           SELECT 1 FROM holds h
           WHERE h.booking_id = b.id AND h.status = 'ACTIVE' AND h.expires_at <= ?
         )
         ORDER BY b.id FOR UPDATE`,
        [mysqlDate(now)]
      );

      let released = 0;
      for (const booking of bookings) {
        const [holds] = await connection.execute(
          "SELECT id, status FROM holds WHERE booking_id = ? AND status = 'ACTIVE' AND expires_at <= ? FOR UPDATE",
          [booking.id, mysqlDate(now)]
        );
        if (!holds[0]) continue;

        await connection.execute(
          "UPDATE holds SET status = 'EXPIRED', seats_released_at = ? WHERE id = ? AND status = 'ACTIVE'",
          [mysqlDate(now), holds[0].id]
        );
        await connection.execute('UPDATE fare_offers SET seats_left = seats_left + 1 WHERE id = ?', [booking.offer_id]);
        await connection.execute(
          "UPDATE bookings SET state = CASE WHEN state = 'CANCELLED' THEN state ELSE 'EXPIRED' END WHERE id = ?",
          [booking.id]
        );
        released += 1;
      }
      return released;
    });
  }

  // ---------- Payment ----------

  async function createPayment({ partnerId, idempotencyKey, requestHash, paymentId, providerReference, holdReference, now }) {
    try {
      return await withTransaction(async (connection) => {
        // Pehle key save karte hain. Agar pehle se hai to ER_DUP_ENTRY error aayega (neeche pakda gaya hai)
        await connection.execute(
          'INSERT INTO idempotency_records (partner_id, idempotency_key, request_hash) VALUES (?, ?, ?)',
          [partnerId, idempotencyKey, requestHash]
        );

        const [rows] = await connection.execute(
          `SELECT b.*, h.status AS hold_status, h.expires_at
           FROM bookings b JOIN holds h ON h.booking_id = b.id
           WHERE b.hold_reference = ? FOR UPDATE`,
          [holdReference]
        );
        const booking = rows[0];
        if (!booking) throw createHttpError(404, 'Hold reference was not found.', 'HOLD_NOT_FOUND');
        if (booking.hold_status !== 'ACTIVE' || dateFromMysql(booking.expires_at) <= now || booking.state !== 'HELD') {
          throw createHttpError(409, 'This hold is no longer payable.', 'HOLD_EXPIRED');
        }

        const response = {
          paymentId,
          providerReference,
          holdReference,
          amountPaisa: paisaFromDatabase(booking.amount_paisa),
          status: 'pending'
        };

        await connection.execute(
          `INSERT INTO payments (id, booking_id, provider_reference, amount_paisa, status)
           VALUES (?, ?, ?, ?, 'PENDING')`,
          [paymentId, booking.id, providerReference, booking.amount_paisa]
        );
        await connection.execute("UPDATE bookings SET state = 'PAYMENT_PENDING' WHERE id = ?", [booking.id]);
        await connection.execute(
          'UPDATE idempotency_records SET response_json = ? WHERE partner_id = ? AND idempotency_key = ?',
          [JSON.stringify(response), partnerId, idempotencyKey]
        );

        return { ...response, replayed: false };
      });
    } catch (error) {
      // Ye key pehle use ho chuki hai
      if (error.code === 'ER_DUP_ENTRY') {
        const [rows] = await pool.execute(
          'SELECT request_hash, response_json FROM idempotency_records WHERE partner_id = ? AND idempotency_key = ?',
          [partnerId, idempotencyKey]
        );
        if (rows[0]) {
          // Same key lekin body alag: 409 conflict
          if (!crypto.timingSafeEqual(rows[0].request_hash, requestHash)) {
            throw createHttpError(409, 'Idempotency-Key was already used with a different request body.', 'IDEMPOTENCY_CONFLICT');
          }
          // Same key aur same body: purana jawab wapas do
          return { ...json(rows[0].response_json), replayed: true };
        }
      }
      throw error;
    }
  }

  // ---------- PSP Webhook ----------

  async function processWebhook({ eventId, providerReference, status, now = new Date() }) {
    return withTransaction(async (connection) => {
      const [unlockedPayments] = await connection.execute(
        'SELECT id, booking_id FROM payments WHERE provider_reference = ?',
        [providerReference]
      );
      if (!unlockedPayments[0]) throw createHttpError(404, 'Payment reference was not found.', 'PAYMENT_NOT_FOUND');

      // Lock ki tarteeb: pehle booking, phir payment (deadlock se bachne ke liye)
      const [bookings] = await connection.execute('SELECT * FROM bookings WHERE id = ? FOR UPDATE', [unlockedPayments[0].booking_id]);
      const booking = bookings[0];
      const [payments] = await connection.execute('SELECT * FROM payments WHERE id = ? FOR UPDATE', [unlockedPayments[0].id]);
      const payment = payments[0];

      // Payment pehle hi process ho chuki hai: ye duplicate webhook hai
      if (payment.status !== 'PENDING') {
        const [refunds] = await connection.execute(
          "SELECT id FROM refunds WHERE payment_id = ? AND status = 'PENDING' LIMIT 1",
          [payment.id]
        );
        return refunds[0]
          ? { duplicate: true, refundPaymentId: payment.id, bookingId: booking.id }
          : { duplicate: true };
      }

      const [holds] = await connection.execute('SELECT * FROM holds WHERE booking_id = ? FOR UPDATE', [booking.id]);
      const hold = holds[0];

      await connection.execute(
        'UPDATE payments SET status = ?, webhook_event_id = ? WHERE id = ?',
        [status === 'succeeded' ? 'SUCCEEDED' : 'FAILED', eventId, payment.id]
      );

      if (status === 'succeeded') {
        const expired = hold.status !== 'ACTIVE' || dateFromMysql(hold.expires_at) <= now;

        if (expired && hold.status === 'ACTIVE') {
          await connection.execute(
            "UPDATE holds SET status = 'EXPIRED', seats_released_at = ? WHERE id = ? AND status = 'ACTIVE'",
            [mysqlDate(now), hold.id]
          );
          await connection.execute('UPDATE fare_offers SET seats_left = seats_left + 1 WHERE id = ?', [booking.offer_id]);
        }

        // Late payment ya cancel ke baad payment: ticket nahi, refund hoga
        if (booking.cancel_requested || booking.state === 'CANCELLED' || booking.state === 'EXPIRED' || expired) {
          await connection.execute("UPDATE bookings SET state = 'REFUND_PENDING' WHERE id = ?", [booking.id]);
          return { duplicate: false, refundPaymentId: payment.id, bookingId: booking.id };
        }

        // Sab theek: ticket issue karna hai
        await connection.execute("UPDATE holds SET status = 'CONSUMED' WHERE id = ? AND status = 'ACTIVE'", [hold.id]);
        await connection.execute("UPDATE bookings SET state = 'PAID_PENDING_ISSUANCE' WHERE id = ?", [booking.id]);
        return { duplicate: false, issueBookingId: booking.id };
      }

      // Payment fail hui
      if (!booking.cancel_requested && booking.state === 'PAYMENT_PENDING') {
        await connection.execute("UPDATE bookings SET state = 'PAYMENT_FAILED' WHERE id = ?", [booking.id]);
      }
      if (hold.status === 'ACTIVE') {
        await connection.execute(
          "UPDATE holds SET status = 'RELEASED', seats_released_at = ? WHERE id = ? AND status = 'ACTIVE'",
          [mysqlDate(now), hold.id]
        );
        await connection.execute('UPDATE fare_offers SET seats_left = seats_left + 1 WHERE id = ?', [booking.offer_id]);
      }
      return { duplicate: false };
    });
  }

  // ---------- Customer access ----------

  async function authorizeCustomer(bookingId, tokenHash, now = new Date()) {
    if (!tokenHash) return null;
    const [rows] = await pool.execute(
      `SELECT b.*, h.status AS hold_status, h.expires_at, p.id AS payment_id, p.status AS payment_status,
              p.amount_paisa AS payment_amount_paisa
       FROM bookings b
       JOIN customer_tokens ct ON ct.booking_id = b.id
       JOIN holds h ON h.booking_id = b.id
       LEFT JOIN payments p ON p.booking_id = b.id
       WHERE b.id = ? AND ct.token_hash = ? AND ct.revoked_at IS NULL AND ct.expires_at > ?
       LIMIT 1`,
      [bookingId, tokenHash, mysqlDate(now)]
    );
    return rows[0] ? bookingResult(rows[0]) : null;
  }

  // ---------- Cancellation ----------

  // Hold ki seat wapas karta hai (agar hold abhi allowedStatuses mein hai)
  async function releaseSeat(connection, booking, now, allowedStatuses) {
    const [holds] = await connection.execute('SELECT * FROM holds WHERE booking_id = ? FOR UPDATE', [booking.id]);
    if (allowedStatuses.includes(holds[0].status)) {
      await connection.execute(
        "UPDATE holds SET status = 'RELEASED', seats_released_at = ? WHERE id = ? AND status = 'ACTIVE'",
        [mysqlDate(now), holds[0].id]
      );
      await connection.execute('UPDATE fare_offers SET seats_left = seats_left + 1 WHERE id = ?', [booking.offer_id]);
    }
  }

  async function requestCancellation({ bookingId, tokenHash, now = new Date() }) {
    return withTransaction(async (connection) => {
      const [rows] = await connection.execute(
        `SELECT b.*, h.status AS hold_status, h.expires_at
         FROM bookings b
         JOIN customer_tokens ct ON ct.booking_id = b.id
         JOIN holds h ON h.booking_id = b.id
         WHERE b.id = ? AND ct.token_hash = ? AND ct.revoked_at IS NULL AND ct.expires_at > ?
         FOR UPDATE`,
        [bookingId, tokenHash, mysqlDate(now)]
      );
      const booking = rows[0];
      if (!booking) throw createHttpError(404, 'Booking was not found.', 'BOOKING_NOT_FOUND');

      // Pehle hi cancel ho chuki: duplicate request
      if (['CANCELLED', 'REFUND_PENDING', 'REFUNDED'].includes(booking.state)) {
        if (booking.state === 'REFUND_PENDING') {
          const [refunds] = await connection.execute(
            `SELECT r.id, r.payment_id, r.booking_id, r.amount_paisa, p.provider_reference
             FROM refunds r JOIN payments p ON p.id = r.payment_id
             WHERE r.booking_id = ? AND r.status = 'PENDING' LIMIT 1`,
            [bookingId]
          );
          if (refunds[0]) {
            return {
              state: booking.state,
              duplicate: true,
              refundAmountPaisa: paisaFromDatabase(refunds[0].amount_paisa),
              refund: {
                id: refunds[0].id,
                paymentId: refunds[0].payment_id,
                providerReference: refunds[0].provider_reference,
                bookingId
              }
            };
          }
        }
        return { state: booking.state, duplicate: true };
      }

      // Abhi sirf hold hai, payment nahi hui: seat chhor do
      if (booking.state === 'HELD') {
        await connection.execute("UPDATE bookings SET state = 'CANCELLED', cancel_requested = TRUE WHERE id = ?", [bookingId]);
        await releaseSeat(connection, booking, now, ['ACTIVE']);
        return { state: 'CANCELLED', duplicate: false };
      }

      // Payment pending hai: cancel jeet jata hai, baad mein payment aayi to refund hoga
      if (booking.state === 'PAYMENT_PENDING') {
        await connection.execute("UPDATE bookings SET state = 'CANCELLED', cancel_requested = TRUE WHERE id = ?", [bookingId]);
        await releaseSeat(connection, booking, now, ['ACTIVE']);
        return { state: 'CANCELLED', duplicate: false, pendingPayment: true };
      }

      // Payment ho chuki hai: fare rules ke hisaab se refund nikalo
      if (['PAID_PENDING_ISSUANCE', 'ISSUANCE_PENDING', 'TICKETED'].includes(booking.state)) {
        const [payments] = await connection.execute(
          "SELECT * FROM payments WHERE booking_id = ? AND status = 'SUCCEEDED' ORDER BY created_at DESC LIMIT 1 FOR UPDATE",
          [bookingId]
        );
        const [offers] = await connection.execute('SELECT fare_rules FROM fare_offers WHERE id = ?', [booking.offer_id]);
        const snapshot = json(booking.offer_snapshot);
        const rules = snapshot.fareRules || json(offers[0].fare_rules);
        const payment = payments[0];
        if (!payment) throw createHttpError(409, 'No settled payment is available to refund.', 'PAYMENT_NOT_SETTLED');

        const refundId = crypto.randomUUID();
        const refundAmount = calculateRefund(
          paisaFromDatabase(payment.amount_paisa),
          rules,
          paisaFromDatabase(rules.cancellation_fee_paisa || 0)
        );

        await connection.execute("UPDATE bookings SET cancel_requested = TRUE, state = 'REFUND_PENDING' WHERE id = ?", [bookingId]);

        // Non-refundable fare: koi refund nahi
        if (refundAmount === 0) {
          await connection.execute("UPDATE bookings SET state = 'CANCELLED' WHERE id = ?", [bookingId]);
          return { state: 'CANCELLED', refundAmountPaisa: 0 };
        }

        await connection.execute(
          `INSERT INTO refunds (id, booking_id, payment_id, amount_paisa, status, reason)
           VALUES (?, ?, ?, ?, 'PENDING', 'CUSTOMER_CANCELLATION')
           ON DUPLICATE KEY UPDATE payment_id = payment_id`,
          [refundId, bookingId, payment.id, refundAmount]
        );
        return {
          state: 'REFUND_PENDING',
          refundAmountPaisa: refundAmount,
          refund: { id: refundId, paymentId: payment.id, bookingId, amountPaisa: refundAmount }
        };
      }

      throw createHttpError(409, `Booking in state ${booking.state} cannot be cancelled.`, 'INVALID_BOOKING_STATE');
    });
  }

  // ---------- Refunds ----------

  async function completeRefund(refundId) {
    return withTransaction(async (connection) => {
      const [rows] = await connection.execute('SELECT * FROM refunds WHERE id = ? FOR UPDATE', [refundId]);
      if (!rows[0]) throw createHttpError(404, 'Refund was not found.', 'REFUND_NOT_FOUND');

      if (rows[0].status === 'PENDING') {
        await connection.execute("UPDATE refunds SET status = 'SUCCEEDED' WHERE id = ?", [refundId]);
        await connection.execute("UPDATE bookings SET state = 'REFUNDED' WHERE id = ?", [rows[0].booking_id]);
      }
      return true;
    });
  }

  async function getPendingRefunds() {
    const [rows] = await pool.execute(
      `SELECT r.id, r.payment_id, r.booking_id, r.amount_paisa, p.provider_reference
       FROM refunds r JOIN payments p ON p.id = r.payment_id
       WHERE r.status = 'PENDING' ORDER BY r.created_at LIMIT 50`
    );
    return rows.map((row) => ({
      id: row.id,
      paymentId: row.payment_id,
      providerReference: row.provider_reference,
      bookingId: row.booking_id,
      amountPaisa: paisaFromDatabase(row.amount_paisa)
    }));
  }

  // Late ya cancel ke baad aayi payment ka poora refund banata hai
  async function createLatePaymentRefund(bookingId, paymentId) {
    return withTransaction(async (connection) => {
      const [bookings] = await connection.execute('SELECT * FROM bookings WHERE id = ? FOR UPDATE', [bookingId]);
      if (!bookings[0]) throw createHttpError(404, 'Booking was not found.', 'BOOKING_NOT_FOUND');

      const [payments] = await connection.execute('SELECT * FROM payments WHERE id = ? FOR UPDATE', [paymentId]);
      if (!payments[0]) throw createHttpError(404, 'Payment was not found.', 'PAYMENT_NOT_FOUND');

      // Is payment ka refund pehle se bana hua hai
      const [existing] = await connection.execute('SELECT * FROM refunds WHERE payment_id = ? FOR UPDATE', [paymentId]);
      if (existing[0]) {
        return existing[0].status === 'PENDING'
          ? { id: existing[0].id, payment: payments[0], amountPaisa: paisaFromDatabase(existing[0].amount_paisa) }
          : null;
      }

      const amountPaisa = paisaFromDatabase(payments[0].amount_paisa);
      if (amountPaisa === 0) {
        await connection.execute("UPDATE bookings SET state = 'CANCELLED' WHERE id = ?", [bookingId]);
        return null;
      }

      const id = crypto.randomUUID();
      await connection.execute(
        `INSERT INTO refunds (id, booking_id, payment_id, amount_paisa, status, reason)
         VALUES (?, ?, ?, ?, 'PENDING', 'LATE_OR_CANCELLED_PAYMENT')`,
        [id, bookingId, paymentId, amountPaisa]
      );
      return { id, payment: payments[0], amountPaisa };
    });
  }

  // ---------- Ticket issuance (airline) ----------

  async function getIssuance(bookingId) {
    const [rows] = await pool.execute(
      `SELECT b.*, a.attempt_count, a.idempotency_key
       FROM bookings b LEFT JOIN airline_issuance_attempts a ON a.booking_id = b.id
       WHERE b.id = ? LIMIT 1`,
      [bookingId]
    );
    return rows[0] ? bookingResult(rows[0]) : null;
  }

  async function getPendingIssuances() {
    const [rows] = await pool.execute(
      `SELECT b.id FROM bookings b
       JOIN airline_issuance_attempts a ON a.booking_id = b.id
       WHERE b.state IN ('PAID_PENDING_ISSUANCE', 'ISSUANCE_PENDING')
         AND a.status = 'PENDING' AND (a.next_attempt_at IS NULL OR a.next_attempt_at <= UTC_TIMESTAMP())
       ORDER BY a.next_attempt_at LIMIT 50`
    );
    return rows;
  }

  async function recordIssuanceAttempt(bookingId, idempotencyKey, errorMessage = null) {
    return withTransaction(async (connection) => {
      const [rows] = await connection.execute('SELECT * FROM bookings WHERE id = ? FOR UPDATE', [bookingId]);
      if (!rows[0]) throw createHttpError(404, 'Booking was not found.', 'BOOKING_NOT_FOUND');

      if (!['PAID_PENDING_ISSUANCE', 'ISSUANCE_PENDING'].includes(rows[0].state)) {
        return false;
      }

      await connection.execute(
        `INSERT INTO airline_issuance_attempts (booking_id, idempotency_key, attempt_count, status, last_error, next_attempt_at)
         VALUES (?, ?, 1, 'PENDING', ?, DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 SECOND))
         ON DUPLICATE KEY UPDATE attempt_count = attempt_count + 1, status = 'PENDING',
           last_error = VALUES(last_error), next_attempt_at = DATE_ADD(UTC_TIMESTAMP(), INTERVAL 1 SECOND)`,
        [bookingId, idempotencyKey, errorMessage]
      );
      if (errorMessage) {
        await connection.execute("UPDATE bookings SET state = 'ISSUANCE_PENDING' WHERE id = ?", [bookingId]);
      }
      return true;
    });
  }

  async function completeIssuance(bookingId, idempotencyKey, pnr) {
    return withTransaction(async (connection) => {
      const [rows] = await connection.execute('SELECT * FROM bookings WHERE id = ? FOR UPDATE', [bookingId]);
      if (!rows[0]) throw createHttpError(404, 'Booking was not found.', 'BOOKING_NOT_FOUND');

      // Ticket issue hone se pehle customer cancel kar chuka tha
      if (rows[0].cancel_requested || ['CANCELLED', 'REFUND_PENDING', 'REFUNDED'].includes(rows[0].state)) {
        await connection.execute('UPDATE bookings SET pnr = ? WHERE id = ?', [pnr, bookingId]);
        await connection.execute(
          "UPDATE airline_issuance_attempts SET status = 'SUCCEEDED', last_error = 'Issued during cancellation race' WHERE booking_id = ?",
          [bookingId]
        );
        return { cancelled: true, pnr };
      }

      await connection.execute("UPDATE bookings SET state = 'TICKETED', pnr = ? WHERE id = ?", [pnr, bookingId]);
      await connection.execute(
        "UPDATE airline_issuance_attempts SET status = 'SUCCEEDED', last_error = NULL, next_attempt_at = NULL WHERE booking_id = ? AND idempotency_key = ?",
        [bookingId, idempotencyKey]
      );
      return { cancelled: false, pnr };
    });
  }

  // ---------- Booking dhoondna ----------

  async function getBookingById(id) {
    const [rows] = await pool.execute('SELECT * FROM bookings WHERE id = ?', [id]);
    return rows[0] ? bookingResult(rows[0]) : null;
  }

  async function findBookingByReference(reference) {
    const [rows] = await pool.execute('SELECT * FROM bookings WHERE hold_reference = ?', [reference]);
    return rows[0] ? bookingResult(rows[0]) : null;
  }

  // Bahar ke code ko jo functions chahiye wo yahan se milte hain
  return {
    initializePartner,
    authenticatePartner,
    listFlights,
    getFlight,
    createHold,
    expireHolds,
    createPayment,
    processWebhook,
    authorizeCustomer,
    requestCancellation,
    completeRefund,
    getPendingRefunds,
    createLatePaymentRefund,
    getIssuance,
    getPendingIssuances,
    recordIssuanceAttempt,
    completeIssuance,
    getBookingById,
    findBookingByReference
  };
}

module.exports = { createMysqlStore, mysqlDate, dateFromMysql, paisaFromDatabase };