const sequelize = require('../config/db');
const { Setting } = require('../models/associations');
const { asyncHandler } = require('../utils/helpers');
const { DEFAULT_SETTINGS, getSettings } = require('../services/settingsService');
const HttpError = require('../utils/httpError');

const ALLOWED_SETTING_KEYS = new Set(Object.keys(DEFAULT_SETTINGS));

const getAll = asyncHandler(async (req, res) => {
  res.json({ data: await getSettings() });
});

// body: { key1: value1, key2: value2, ... } - upserts each allowed entry
const updateMany = asyncHandler(async (req, res) => {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
    throw new HttpError(422, 'Settings payload must be a JSON object.');
  }
  const entries = Object.entries(req.body).filter(([key]) => ALLOWED_SETTING_KEYS.has(key));
  for (const [key, rawValue] of entries) {
    const str = rawValue === null || rawValue === undefined ? '' : String(rawValue);
    if (key === 'default_tax_rate') {
      const rate = Number(str === '' ? 0 : str);
      if (!Number.isFinite(rate) || rate < 0 || rate > 100) {
        throw new HttpError(422, 'Default tax rate must be between 0 and 100.');
      }
    }
    if (key === 'timezone' && str.trim()) {
      try {
        Intl.DateTimeFormat('en-GB', { timeZone: str.trim() });
      } catch {
        throw new HttpError(422, `Invalid timezone: ${str}`);
      }
    }
  }
  await sequelize.transaction(async (transaction) => {
    for (const [key, value] of entries) {
      await Setting.upsert({ key, value: value === null || value === undefined ? '' : String(value) }, { transaction });
    }
  });
  res.json({ data: await getSettings() });
});

module.exports = { getAll, updateMany };
