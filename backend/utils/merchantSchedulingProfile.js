'use strict';

/**
 * Per-merchant scheduling profile (shared tenancy).
 *
 * Stored at platform_merchants.shop_config.scheduling. When a website-key
 * request resolves to a merchant that has this profile, public booking uses
 * the profile for hours, intent chips, blocked dates, payment, Google Calendar
 * and outbound email identity instead of the shared `settings` table.
 * Merchants without a profile keep the legacy settings-driven behavior.
 *
 * Shape:
 * {
 *   hours: { mon: { open: '08:00', close: '17:00' }, ... },
 *   slotDuration: 120,
 *   serviceBookingsEnabled: true,
 *   bookingIntent: { models: [{id,label}], concerns: [{id,label}], timing: ['morning'], purposes: ['service'] },
 *   blockedDates: ['2026-12-25'],
 *   paymentRequired: false,
 *   useSharedGoogleCalendar: false,
 *   notifyEmail: 'owner@example.com',
 *   branding: {
 *     storeName, storeEmail, storePhone, logoUrl, websiteUrl,
 *     colors: { primary, primaryDark, headerBg, text, textMuted, border, pageBg }
 *   }
 * }
 */

const { normalizeSchedule, DEFAULT_SLOT_DURATION } = require('./storeHoursSchedule');
const { normalizeIntentOptions } = require('./mobileBookingIntent');
const { normalizeDateYmd } = require('./storeTimezone');

const HEX = /^#[0-9a-f]{6}$/i;

function looksLikeEmail(value) {
    const email = String(value || '').trim();
    return Boolean(email) && email.includes('@') && !/\s/.test(email);
}

function cleanString(value, max = 300) {
    return String(value == null ? '' : value).trim().slice(0, max);
}

function cleanColors(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const [key, value] of Object.entries(raw)) {
        const v = cleanString(value, 16);
        if (HEX.test(v)) out[key] = v;
    }
    return out;
}

function normalizeProfileBranding(raw) {
    const b = raw && typeof raw === 'object' ? raw : {};
    const branding = {};
    const storeName = cleanString(b.storeName, 200);
    const storeEmail = cleanString(b.storeEmail, 255);
    const storePhone = cleanString(b.storePhone, 40);
    const logoUrl = cleanString(b.logoUrl, 500);
    const websiteUrl = cleanString(b.websiteUrl, 500).replace(/\/+$/, '');
    if (storeName) branding.storeName = storeName;
    if (looksLikeEmail(storeEmail)) branding.storeEmail = storeEmail;
    if (storePhone) branding.storePhone = storePhone;
    if (logoUrl) branding.logoUrl = logoUrl;
    if (/^https?:\/\//i.test(websiteUrl)) branding.websiteUrl = websiteUrl;
    const colors = cleanColors(b.colors);
    if (Object.keys(colors).length) branding.colors = colors;
    if (b.font) branding.font = cleanString(b.font, 200);
    return branding;
}

function normalizeSchedulingProfile(raw, merchantId = null) {
    if (!raw || typeof raw !== 'object') return null;
    const slot = Number(raw.slotDuration);
    const blockedDates = Array.isArray(raw.blockedDates)
        ? raw.blockedDates.map((d) => normalizeDateYmd(d)).filter(Boolean)
        : [];
    return {
        merchantId: merchantId || null,
        schedule: normalizeSchedule(raw.hours || raw.schedule || null),
        slotDuration:
            Number.isFinite(slot) && slot >= 15 ? Math.floor(slot) : DEFAULT_SLOT_DURATION,
        serviceBookingsEnabled: raw.serviceBookingsEnabled !== false,
        bookingIntent: normalizeIntentOptions(raw.bookingIntent || null),
        blockedDates: [...new Set(blockedDates)].sort(),
        paymentRequired: raw.paymentRequired === true,
        useSharedGoogleCalendar: raw.useSharedGoogleCalendar === true,
        notifyEmail: looksLikeEmail(raw.notifyEmail) ? cleanString(raw.notifyEmail, 255) : '',
        branding: normalizeProfileBranding(raw.branding)
    };
}

/** Profile for the merchant resolved by the tenancy middleware, or null. */
function schedulingProfileFromReq(req) {
    const account = req && req.merchantAccount;
    const cfg = account && account.shopConfig;
    if (!cfg || typeof cfg !== 'object' || !cfg.scheduling) return null;
    return normalizeSchedulingProfile(cfg.scheduling, account.id || req.merchantId || null);
}

function profileBlockedDatesInRange(profile, from, to) {
    if (!profile) return [];
    return profile.blockedDates.filter((d) => (!from || d >= from) && (!to || d <= to));
}

/** Profile for a stored booking's merchant (null for legacy / untagged bookings). */
async function loadSchedulingProfileForMerchant(pool, merchantId) {
    if (!pool || !merchantId) return null;
    try {
        const [rows] = await pool.execute(
            'SELECT shop_config FROM platform_merchants WHERE id = ? LIMIT 1',
            [merchantId]
        );
        const raw = rows[0] && rows[0].shop_config;
        const cfg = raw == null ? null : typeof raw === 'string' ? JSON.parse(raw) : raw;
        if (!cfg || typeof cfg !== 'object' || !cfg.scheduling) return null;
        return normalizeSchedulingProfile(cfg.scheduling, merchantId);
    } catch {
        return null;
    }
}

/**
 * Booking-table scope: profile merchants only see their own tagged bookings;
 * legacy (settings-driven) callers only see untagged bookings.
 */
function bookingMerchantScope(profile) {
    if (profile && profile.merchantId) {
        return { sql: ' AND merchant_id = ?', params: [profile.merchantId] };
    }
    return { sql: ' AND merchant_id IS NULL', params: [] };
}

module.exports = {
    normalizeSchedulingProfile,
    normalizeProfileBranding,
    schedulingProfileFromReq,
    profileBlockedDatesInRange,
    loadSchedulingProfileForMerchant,
    bookingMerchantScope
};
