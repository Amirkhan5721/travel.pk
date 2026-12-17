const crypto = require('node:crypto');
const { createHttpError } = require('../middleware/errors');
const { hashToken } = require('../middleware/auth');
const { formatPkr } = require('../services/money');

// Cookie ki header (text) mein se ek cookie ki value nikalta hai
function readCookie(header, name) {
  const pair = header
    .split(';')
    .map((part) => part.trim())
    .find((part) => part.startsWith(`${name}=`));

  if (!pair) return null;

  try {
    return decodeURIComponent(pair.slice(name.length + 1));
  } catch {
    return null;
  }
}

// Booking ki cookie se customer token nikal kar uska hash banata hai
// Cookie na ho to null wapas deta hai
function tokenHashFromCookie(req) {
  const cookieName = `tpk_booking_${req.params.id}`;
  const token = readCookie(req.headers.cookie || '', cookieName);
  return token ? hashToken(token) : null;
}

// Website (EJS pages) ke handlers
function createWebController({ service, partnerId }) {
  // Saari flights ki list
  async function flights(req, res, next) {
    try {
      const flightList = await service.listFlights();
      res.render('flights', { flights: flightList, formatPkr });
    } catch (error) {
      next(error);
    }
  }

  // Ek flight ki details
  async function flightDetails(req, res, next) {
    try {
      const flight = await service.store.getFlight(req.params.id);
      if (!flight) throw createHttpError(404, 'Flight offer was not found.', 'OFFER_NOT_FOUND');
      res.render('flight-details', { flight, formatPkr });
    } catch (error) {
      next(error);
    }
  }

  // Form se hold banao, aur customer token cookie mein rakho
  async function createHold(req, res, next) {
    try {
      const body = req.body || {};

      const hold = await service.createHold({
        offerId: req.params.id,
        passenger: {
          name: body.name,
          email: body.email,
          phone: body.phone
        }
      });

      res.cookie(`tpk_booking_${hold.id}`, hold.customerToken, {
        httpOnly: true,
        sameSite: 'lax',
        secure: req.secure,
        maxAge: 24 * 60 * 60 * 1000,
        path: '/'
      });

      res.render('hold-confirmation', {
        hold,
        formatPkr,
        idempotencyKey: crypto.randomUUID()
      });
    } catch (error) {
      next(error);
    }
  }

  // "Pay" button dabane par payment shuru karo
  async function pay(req, res, next) {
    try {
      const body = req.body || {};

      const payment = await service.createPayment({
        partnerId,
        idempotencyKey: body.idempotencyKey,
        body: { holdReference: body.holdReference }
      });

      const booking = await service.store.findBookingByReference(body.holdReference);
      if (!booking) throw createHttpError(404, 'Booking was not found.', 'BOOKING_NOT_FOUND');

      res.redirect(`/payments/status/${booking.id}?payment=${encodeURIComponent(payment.status)}`);
    } catch (error) {
      next(error);
    }
  }

  // Booking ka page
  async function booking(req, res, next) {
    try {
      const bookingData = await service.getBooking(req.params.id, tokenHashFromCookie(req));
      const paymentStatus = req.query.payment || (bookingData.payment && bookingData.payment.status) || null;
      res.render('booking-details', { booking: bookingData, paymentStatus, formatPkr });
    } catch (error) {
      next(error);
    }
  }

  // Payment status ka page
  async function paymentStatus(req, res, next) {
    try {
      const bookingData = await service.getBooking(req.params.id, tokenHashFromCookie(req));
      res.render('payment-status', { booking: bookingData, formatPkr });
    } catch (error) {
      next(error);
    }
  }

  // Cancel button
  async function cancelBooking(req, res, next) {
    try {
      await service.cancelBooking(req.params.id, tokenHashFromCookie(req));
      res.redirect(`/bookings/${encodeURIComponent(req.params.id)}`);
    } catch (error) {
      next(error);
    }
  }

  return { flights, flightDetails, createHold, pay, booking, paymentStatus, cancelBooking };
}

module.exports = { createWebController };