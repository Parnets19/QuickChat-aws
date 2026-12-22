// Platform commission taken from each paid call / live minute.
// The admin sets it in Monetization Settings (Settings key 'monetization',
// field platformCommission, in percent). Billing reads it from here instead of
// a fixed 10%, so a change in the admin panel applies to the next charge.
const Settings = require('../models/Settings.model');

const DEFAULT_PERCENT = 10;
const CACHE_MS = 30 * 1000; // billing runs every minute per call; avoid a DB read each time

let cached = null; // { rate, at }

const toRate = (percent) => {
  const n = Number(percent);
  if (!Number.isFinite(n) || n < 0 || n > 100) return DEFAULT_PERCENT / 100;
  return n / 100;
};

// Returns the commission as a fraction, e.g. 0.2 for 20%.
const getPlatformCommissionRate = async () => {
  if (cached && Date.now() - cached.at < CACHE_MS) return cached.rate;
  try {
    const setting = await Settings.findOne({ key: 'monetization' }).lean();
    const percent = setting?.value?.platformCommission;
    const rate = percent === undefined || percent === null ? DEFAULT_PERCENT / 100 : toRate(percent);
    cached = { rate, at: Date.now() };
    return rate;
  } catch (err) {
    console.error('Could not read platform commission, using last known/default:', err.message);
    return cached ? cached.rate : DEFAULT_PERCENT / 100;
  }
};

// Call after the admin saves new settings so the change applies immediately.
const clearPlatformCommissionCache = () => {
  cached = null;
};

module.exports = { getPlatformCommissionRate, clearPlatformCommissionCache, DEFAULT_PERCENT };
