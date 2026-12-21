const HttpError = require('./httpError');

function dateISOInTimeZone(date = new Date(), timeZone = process.env.DEFAULT_TIMEZONE || 'Asia/Colombo') {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date).reduce((result, part) => ({ ...result, [part.type]: part.value }), {});

  return `${parts.year}-${parts.month}-${parts.day}`;
}

function todayISO() {
  return dateISOInTimeZone();
}

function isValidISODate(value) {
  const str = String(value || '');
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(str);
  if (!match) return false;
  const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])));
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === str;
}

function cleanISODate(value, label = 'Date', { required = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw new HttpError(422, `${label} is required.`);
    return null;
  }
  const str = String(value).trim();
  if (!isValidISODate(str)) {
    throw new HttpError(422, `${label} must be a valid date in YYYY-MM-DD format.`);
  }
  return str;
}

function addDaysISO(isoDate, days) {
  const str = String(isoDate || '');
  if (!isValidISODate(str)) throw new HttpError(422, 'Expected a valid date in YYYY-MM-DD format.');
  const [year, month, day] = str.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  date.setUTCDate(date.getUTCDate() + Number(days || 0));
  return date.toISOString().slice(0, 10);
}

function daysBetweenISO(fromDate, toDate) {
  if (!isValidISODate(fromDate) || !isValidISODate(toDate)) return 0;
  const from = new Date(`${fromDate}T00:00:00Z`);
  const to = new Date(`${toDate}T00:00:00Z`);
  return Math.floor((to.getTime() - from.getTime()) / 86400000);
}

module.exports = { dateISOInTimeZone, todayISO, isValidISODate, cleanISODate, addDaysISO, daysBetweenISO };
