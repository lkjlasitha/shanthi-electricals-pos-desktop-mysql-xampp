const { customAlphabet } = require('nanoid');
const { todayISO } = require('./date');
const nanoid = customAlphabet('0123456789', 6);

// Generates a human-friendly reference code, e.g. SL-2026-000123
function generateReferenceCode(prefix = 'SL') {
  const year = todayISO().slice(0, 4);
  return `${prefix}-${year}-${nanoid()}`;
}

// Wraps an async express handler so thrown errors reach the error middleware.
const asyncHandler = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

module.exports = { generateReferenceCode, asyncHandler };
