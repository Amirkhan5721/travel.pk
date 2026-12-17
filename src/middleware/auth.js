const crypto = require('crypto');
const { createHttpError } = require('./errors');

// Token ko SHA-256 se hash karta hai (database mein asli token nahi, sirf hash save hota hai)
function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest();
}

// Partner ka Bearer token check karne wala middleware
function partnerAuth({ store, partnerId }) {
  return async (req, res, next) => {
    try {
      const header = req.get('authorization') || '';
      const match = /^Bearer ([^\s]+)$/.exec(header);
      if (!match) {
        throw createHttpError(401, 'A partner Bearer token is required.', 'UNAUTHORIZED');
      }

      const partner = await store.authenticatePartner(partnerId, hashToken(match[1]));
      if (!partner) {
        throw createHttpError(401, 'Partner token is invalid or expired.', 'UNAUTHORIZED');
      }

      req.partner = partner;
      next();
    } catch (error) {
      next(error);
    }
  };
}

// Check karta hai ke partner ke paas zaroori scope hai ya nahi
function requireScope(scope) {
  return (req, res, next) => {
    if (!req.partner || !req.partner.scopes.includes(scope)) {
      return next(createHttpError(403, `Partner token requires the ${scope} scope.`, 'INSUFFICIENT_SCOPE'));
    }
    next();
  };
}

// Customer ka token header se nikal kar hash bana deta hai
function customerTokenHash(req) {
  const token = req.get('x-customer-token');
  return token ? hashToken(token) : null;
}

module.exports = { hashToken, partnerAuth, requireScope, customerTokenHash };