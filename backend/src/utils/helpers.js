const { customAlphabet } = require('nanoid');
const { todayISO } = require('./date');
const nanoid = customAlphabet('0123456789', 8);

// Generates a human-friendly reference code, e.g. SL-2026-12345678
function generateReferenceCode(prefix = 'SL') {
  const year = todayISO().slice(0, 4);
  return `${prefix}-${year}-${nanoid()}`;
}

function escapeLike(value) {
  return String(value ?? '').replace(/%/g, '\\%');
}

// Wraps an async express handler so thrown errors reach the error middleware.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

module.exports = { generateReferenceCode, escapeLike, asyncHandler };
