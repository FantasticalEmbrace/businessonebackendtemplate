'use strict';

/**
 * Per-merchant customer-facing outbound mail identity.
 * Resolved from THAT store's settings pool — never hardcodes a shop (e.g. Vanguard)
 * and never uses developer accounts as From / Reply-To.
 *
 * Resolution order for merchant address:
 *   1) settings.scheduling_notify_email (when set and not a developer account)
 *   2) settings.store_email
 *   3) STORE_EMAIL env (single-shop fallback only)
 *
 * Display From name = settings.store_name (then POS/env fallbacks).
 * Platform SMTP may still relay; callers pass fromName + replyTo so the inbox
 * shows the merchant, not Business One / SMTP_USER branding.
 */

const { getStorefrontPublicBaseUrl } = require('./storefrontUrl');
const { isDeveloperRole } = require('./adminRoles');
const { resolveStoreBranding } = require('../services/storeBranding');

const KEY_SCHEDULING_NOTIFY = 'scheduling_notify_email';
const KEY_STORE_EMAIL = 'store_email';
const KEY_STORE_NAME = 'store_name';

function normalizeEmail(value) {
    return String(value || '').trim().toLowerCase();
}

function looksLikeEmail(value) {
    const email = String(value || '').trim();
    return Boolean(email) && email.includes('@') && !/\s/.test(email);
}

/**
 * Make email-safe absolute asset URLs.
 * /uploads/* stay on the POS/storefront host; other relative paths prefer the
 * merchant's public website origin (so /logo.jpg resolves on their site).
 */
function absoluteAssetUrl(url, baseOverride = '') {
    const raw = String(url || '').trim();
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw) || /^data:/i.test(raw)) return raw;
    const isUpload = /^\/?uploads\//i.test(raw);
    const preferred = String(baseOverride || '').trim().replace(/\/+$/, '');
    const platformBase = getStorefrontPublicBaseUrl().replace(/\/+$/, '');
    const base = (isUpload ? platformBase : preferred || platformBase).replace(/\/+$/, '');
    if (!base || /^https?:\/\/(127\.0\.0\.1|localhost)(:|\/|$)/i.test(base)) {
        // Relative + loopback is useless in real inboxes — omit the image.
        if (!/^https?:\/\//i.test(raw)) return '';
    }
    return `${base}${raw.startsWith('/') ? '' : '/'}${raw}`;
}

async function loadDeveloperEmails(pool) {
    const set = new Set();
    if (!pool) return set;
    try {
        const [rows] = await pool.execute(
            `SELECT email, role FROM admin_users WHERE is_active = 1`
        );
        for (const row of rows || []) {
            if (isDeveloperRole(row.role)) {
                const email = normalizeEmail(row.email);
                if (email) set.add(email);
            }
        }
    } catch {
        /* non-fatal */
    }
    return set;
}

async function loadSettingMap(pool, keys) {
    const map = new Map();
    if (!pool || !keys.length) return map;
    try {
        const placeholders = keys.map(() => '?').join(', ');
        const [rows] = await pool.execute(
            `SELECT key_name, value FROM settings WHERE key_name IN (${placeholders})`,
            keys
        );
        for (const row of rows || []) {
            map.set(row.key_name, row.value != null ? String(row.value).trim() : '');
        }
    } catch {
        /* env / branding fallbacks */
    }
    return map;
}

/**
 * @param {import('mysql2/promise').Pool|null} pool  Merchant tenant DB pool
 * @param {{ preferBookingEmail?: boolean }} [opts]
 * @returns {Promise<{
 *   storeName: string,
 *   storeEmail: string,
 *   bookingEmail: string,
 *   merchantEmail: string,
 *   replyTo: string|undefined,
 *   fromName: string,
 *   fromAddress: string|undefined,
 *   branding: object,
 *   mailFields: { fromName?: string, replyTo?: string, from?: { name: string, address: string } }
 * }>}
 */
async function resolveMerchantOutboundIdentity(pool, opts = {}) {
    const preferBookingEmail = opts.preferBookingEmail !== false;
    const profile = opts.profile && typeof opts.profile === 'object' ? opts.profile : null;
    const developerEmails = await loadDeveloperEmails(pool);
    const settings = profile
        ? new Map()
        : await loadSettingMap(pool, [
              KEY_SCHEDULING_NOTIFY,
              KEY_STORE_EMAIL,
              KEY_STORE_NAME
          ]);

    const defaultColors = {
        primary: '#1f2937',
        primaryDark: '#111827',
        accent: '#4b5563',
        lightGreen: '#f3f4f6',
        text: '#111827',
        textMuted: '#4b5563',
        border: '#e5e7eb',
        pageBg: '#f3f4f6'
    };
    const defaultFont =
        'Inter, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Arial, sans-serif';

    const branding = profile
        ? {
              storeName: profile.branding?.storeName || 'Store',
              storeEmail: profile.branding?.storeEmail || profile.notifyEmail || '',
              storePhone: profile.branding?.storePhone || '',
              logoUrl: profile.branding?.logoUrl || '',
              websiteUrl: profile.branding?.websiteUrl || '',
              colors: { ...defaultColors, ...(profile.branding?.colors || {}) },
              font: profile.branding?.font || defaultFont,
              isPrincipalStore: false
          }
        : pool
          ? await resolveStoreBranding(pool)
          : {
                storeName: String(process.env.STORE_NAME || process.env.POS_STORE_NAME || '').trim() || 'Store',
                storeEmail: String(process.env.STORE_EMAIL || '').trim(),
                storePhone: String(process.env.STORE_PHONE || '').trim(),
                logoUrl: '',
                websiteUrl: '',
                colors: defaultColors,
                font: defaultFont,
                isPrincipalStore: false
            };

    const storeName =
        String(settings.get(KEY_STORE_NAME) || '').trim() ||
        String(branding.storeName || '').trim() ||
        'Store';

    const pickMerchantAddress = (raw) => {
        const email = String(raw || '').trim();
        if (!looksLikeEmail(email)) return '';
        if (developerEmails.has(normalizeEmail(email))) return '';
        return email;
    };

    const bookingEmail = pickMerchantAddress(
        profile ? profile.notifyEmail : settings.get(KEY_SCHEDULING_NOTIFY)
    );
    const storeEmail =
        pickMerchantAddress(settings.get(KEY_STORE_EMAIL)) ||
        pickMerchantAddress(branding.storeEmail) ||
        (profile ? '' : pickMerchantAddress(process.env.STORE_EMAIL));

    const merchantEmail = preferBookingEmail
        ? bookingEmail || storeEmail
        : storeEmail || bookingEmail;

    const smtpFrom = String(
        process.env.SMTP_FROM || process.env.EMAIL_FROM || process.env.SMTP_USER || ''
    ).trim();

    // Prefer merchant address in From when present (domain must allow / SMTP permits).
    // Otherwise keep platform envelope address with merchant display name + Reply-To.
    const fromAddress = merchantEmail || (looksLikeEmail(smtpFrom) ? smtpFrom : undefined);
    const fromName = storeName;
    const replyTo = merchantEmail || undefined;

    const mailFields = {
        fromName: fromName || undefined,
        replyTo,
        from: fromAddress
            ? { name: fromName, address: fromAddress }
            : fromName
              ? { name: fromName, address: smtpFrom || undefined }
              : undefined
    };
    if (mailFields.from && !mailFields.from.address) {
        delete mailFields.from;
    }

    return {
        storeName,
        storeEmail: storeEmail || '',
        bookingEmail: bookingEmail || '',
        merchantEmail: merchantEmail || '',
        replyTo,
        fromName,
        fromAddress,
        branding: {
            ...branding,
            storeName,
            storeEmail: storeEmail || branding.storeEmail || '',
            websiteUrl: String(branding.websiteUrl || '').trim(),
            logoUrl: absoluteAssetUrl(branding.logoUrl, branding.websiteUrl)
        },
        mailFields
    };
}

/**
 * Shared HTML shell for customer-facing merchant transactional mail.
 * Uses that store's logo, colors, and name — not Business One chrome.
 */
function wrapMerchantCustomerEmail({ branding, headline, bodyHtml, preheader = '' }) {
    const b = branding || {};
    const colors = b.colors || {};
    const storeName = String(b.storeName || 'Store');
    // Neutral slate fallback — never Business One orange for merchants.
    const primary = colors.primary || '#1f2937';
    const primaryDark = colors.primaryDark || '#111827';
    const text = colors.text || '#111827';
    const textMuted = colors.textMuted || '#4b5563';
    const border = colors.border || '#e5e7eb';
    const pageBg = colors.pageBg || '#f3f4f6';
    const font = String(b.font || 'Inter, system-ui, Arial, sans-serif').replace(/"/g, "'");
    const siteBase = String(b.websiteUrl || '').trim().replace(/\/+$/, '');
    const base = siteBase || getStorefrontPublicBaseUrl();
    const logoUrl = absoluteAssetUrl(b.logoUrl, siteBase);

    const escape = (s) =>
        String(s || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');

    const homeHref = siteBase || `${String(base).replace(/\/+$/, '')}/index.html`;
    const logoBlock = logoUrl
        ? `<a href="${escape(homeHref)}" style="text-decoration:none;"><img src="${escape(logoUrl)}" alt="${escape(storeName)}" width="180" style="display:block;margin:0 auto;max-width:180px;height:auto;border:0;" /></a>`
        : `<p style="margin:0;font-size:22px;font-weight:700;color:${primary};">${escape(storeName)}</p>`;

    const preheaderBlock = preheader
        ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:transparent;">${escape(preheader)}</div>`
        : '';

    const hero = headline
        ? `<tr><td style="padding:0;background:linear-gradient(135deg,${primary} 0%,${primaryDark} 100%);text-align:center;">
            <p style="margin:0;padding:18px 24px 22px;font-family:${font};font-size:22px;line-height:1.3;font-weight:700;color:#ffffff;">${escape(headline)}</p>
          </td></tr>`
        : '';

    const phoneLine = b.storePhone
        ? `<p style="margin:0 0 4px;">${escape(b.storePhone)}</p>`
        : '';
    const emailLine = b.storeEmail
        ? `<p style="margin:0 0 4px;">${escape(b.storeEmail)}</p>`
        : '';

    return `${preheaderBlock}
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="background:${pageBg};margin:0;padding:24px 12px;font-family:${font};">
  <tr><td align="center">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="max-width:580px;background:#ffffff;border:1px solid ${border};border-radius:12px;overflow:hidden;">
      <tr>
        <td style="padding:24px 24px 16px;text-align:center;background:#ffffff;border-bottom:3px solid ${primary};">
          ${logoBlock}
        </td>
      </tr>
      ${hero}
      <tr>
        <td style="padding:28px 28px 8px;font-family:${font};font-size:16px;line-height:1.65;color:${text};">
          ${bodyHtml}
        </td>
      </tr>
      <tr>
        <td style="padding:8px 28px 28px;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-top:1px solid ${border};">
            <tr>
              <td style="padding-top:18px;font-family:${font};font-size:13px;line-height:1.6;color:${textMuted};text-align:center;">
                <p style="margin:0 0 4px;font-weight:600;color:${primaryDark};">${escape(storeName)}</p>
                ${phoneLine}
                ${emailLine}
                <p style="margin:8px 0 0;"><a href="${escape(homeHref)}" style="color:${primaryDark};text-decoration:none;">Visit our website</a></p>
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
  </td></tr>
</table>`;
}

function merchantCtaButton(href, label, branding) {
    const primary = (branding && branding.colors && branding.colors.primary) || '#1f2937';
    const escape = (s) =>
        String(s || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    return `<a href="${escape(href)}" style="display:inline-block;background:${primary};color:#ffffff;padding:12px 22px;text-decoration:none;border-radius:6px;font-weight:600;font-size:15px;">${escape(label)}</a>`;
}

function merchantTextLink(href, label, branding) {
    const primaryDark =
        (branding && branding.colors && branding.colors.primaryDark) || '#065f46';
    const escape = (s) =>
        String(s || '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    return `<a href="${escape(href)}" style="color:${primaryDark};font-weight:600;text-decoration:none;">${escape(label)}</a>`;
}

module.exports = {
    resolveMerchantOutboundIdentity,
    wrapMerchantCustomerEmail,
    merchantCtaButton,
    merchantTextLink,
    absoluteAssetUrl,
    normalizeEmail
};
