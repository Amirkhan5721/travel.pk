function createHttpError(status, message, code) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function errorHandler(error, req, res, next) {
  if (res.headersSent) return next(error);

  const status = error.status || 500;
  if (status >= 500) console.error(error);

  const message = status >= 500 ? 'An unexpected server error occurred.' : error.message;

  if (req.path.startsWith('/api/')) {
    return res.status(status).json({ error: message, code: error.code || 'INTERNAL_ERROR' });
  }
  return res.status(status).render('error', { status, message });
}

module.exports = { createHttpError, errorHandler };