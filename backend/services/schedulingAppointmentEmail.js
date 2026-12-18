'use strict';

const logger = require('../utils/logger');
const { getStorefrontPublicBaseUrl, getAdminAppUrl } = require('../utils/storefrontUrl');
const { isMailConfigured, sendMail } = require('../utils/mailTransporter');
const { normalizeAdminRole, isDeveloperRole } = require('../utils/adminRoles');
const {
    resolveMerchantOutboundIdentity,
    wrapMerchantCustomerEmail,
    merchantCtaButton,
    merchantTextLink
} = require('../utils/merchantOutboundMail');

function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

function formatDate(value) {
    const d = new Date(value);
    if (Number.isNaN(d.getTime())) return String(value || '');
    return d.toLocaleDateString('en-US', {
        weekday: 'long',
        year: 'numeric',
        month: 'long',
        day: 'numeric',
        timeZone: 'America/New_York'
    });
}

function formatTime(value) {
    const raw = String(value || '').slice(0, 5);
    const [h, m] = raw.split(':').map(Number);
    if (!Number.isFinite(h) || !Number.isFinite(m)) return String(value || '');
    const d = new Date();
    d.setHours(h, m, 0, 0);
    return d.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' });
}

function normalizeEmail(value) {
    return String(value || '').trim().toLowerCase();
}

function envNotifyInbox() {
    return String(process.env.Scheduling_NOTIFY_EMAIL || process.env.STORE_NOTIFY_EMAIL || '').trim();
}

const SCHEDULING_NOTIFY_EMAIL_KEY = 'scheduling_notify_email';

async function loadDesignatedNotifyEmail(pool) {
    if (!pool) return '';
    try {
        const [rows] = await pool.execute(
            'SELECT value FROM settings WHERE key_name = ? LIMIT 1',
            [SCHEDULING_NOTIFY_EMAIL_KEY]
        );
        return String(rows?.[0]?.value || '').trim();
    } catch (err) {
        logger.warn('Failed to load scheduling_notify_email setting', { error: err.message });
        return '';
    }
}

/**
 * Store booking alerts:
 * 1) Prefer settings.scheduling_notify_email when set
 * 2) Else active shop admins (admin / manager / assistant_manager)
 * Never includes developer-role accounts, and never falls back to SMTP_USER.
 */
async function resolveStoreNotifyRecipients(pool, merchantId = null, profile = null) {
    if (profile && profile.notifyEmail) {
        return [profile.notifyEmail];
    }
    const recipients = [];
    const seen = new Set();
    const developerEmails = new Set();

    const push = (email) => {
        const normalized = normalizeEmail(email);
        if (!normalized || !normalized.includes('@')) return;
        if (developerEmails.has(normalized)) return;
        if (seen.has(normalized)) return;
        seen.add(normalized);
        recipients.push(String(email).trim());
    };

    if (pool) {
        try {
            const [devRows] = await pool.execute(
                `SELECT email, role FROM admin_users WHERE is_active = 1`
            );
            for (const row of devRows || []) {
                if (isDeveloperRole(row.role)) {
                    const email = normalizeEmail(row.email);
                    if (email) developerEmails.add(email);
                }
            }

            const designated = await loadDesignatedNotifyEmail(pool);
            if (designated) {
                const designatedNorm = normalizeEmail(designated);
                if (developerEmails.has(designatedNorm)) {
                    logger.warn('scheduling_notify_email matches a developer account — ignored', {
                        email: designatedNorm
                    });
                } else {
                    push(designated);
                    if (recipients.length) return recipients;
                }
            }

            let rows;
            if (merchantId) {
                const [scoped] = await pool.execute(
                    `SELECT email, role, merchant_id
                       FROM admin_users
                      WHERE is_active = 1
                        AND merchant_id = ?`,
                    [merchantId]
                );
                rows = scoped;
                if (!rows.length) {
                    const [legacy] = await pool.execute(
                        `SELECT email, role, merchant_id
                           FROM admin_users
                          WHERE is_active = 1
                            AND merchant_id IS NULL`
                    );
                    rows = legacy;
                }
            } else {
                const [all] = await pool.execute(
                    `SELECT email, role, merchant_id
                       FROM admin_users
                      WHERE is_active = 1`
                );
                rows = all;
            }

            for (const row of rows || []) {
                if (isDeveloperRole(row.role)) continue;
                const role = normalizeAdminRole(row.role);
                if (!['admin', 'manager', 'assistant_manager'].includes(role)) continue;
                push(row.email);
            }
        } catch (err) {
            logger.error('Failed to load store admin notify recipients', {
                error: err.message,
                merchantId: merchantId || null
            });
        }
    }

    const explicit = envNotifyInbox();
    if (explicit && !developerEmails.has(normalizeEmail(explicit))) {
        push(explicit);
    }

    return recipients;
}

async function sendEmail({ to, subject, html, text, logTag, replyTo, fromName, from }) {
    const targets = Array.isArray(to)
        ? to.map((v) => String(v || '').trim()).filter(Boolean)
        : String(to || '')
              .split(',')
              .map((v) => v.trim())
              .filter(Boolean);

    if (!targets.length) {
        logger.warn(`${logTag} skipped — no recipients`, { subject });
        return false;
    }

    if (!isMailConfigured()) {
        logger.warn(`${logTag} skipped — mail not configured`, { to: targets, subject });
        console.log(`\n📧 ${logTag} (set MAIL_RELAY_* or SMTP_* in backend/.env to send):`);
        console.log(`   To: ${targets.join(', ')}`);
        console.log(`   Subject: ${subject}`);
        if (fromName) console.log(`   From name: ${fromName}`);
        if (replyTo) console.log(`   Reply-To: ${replyTo}`);
        console.log('');
        return false;
    }

    let anySent = false;
    for (const target of targets) {
        try {
            const result = await sendMail({
                to: target,
                subject,
                html,
                text,
                replyTo,
                fromName,
                from,
                logTag
            });
            if (result?.sent) {
                anySent = true;
                logger.info(`${logTag} sent`, {
                    to: target,
                    via: result.via || null,
                    fromName: fromName || null,
                    replyTo: replyTo || null
                });
            } else {
                logger.warn(`${logTag} not sent`, { to: target, reason: result?.reason || 'unknown' });
            }
        } catch (error) {
            logger.error(`${logTag} failed`, { to: target, error: error.message, stack: error.stack });
        }
    }
    return anySent;
}

async function sendStoreNotificationEmail({
    pool,
    merchantId,
    profile = null,
    booking,
    subject,
    html,
    text,
    logTag,
    fromName,
    from,
    replyTo
}) {
    const recipients = await resolveStoreNotifyRecipients(pool, merchantId || null, profile);
    if (!recipients.length) {
        logger.warn(`${logTag} skipped — no store admin recipients (developer excluded)`, {
            bookingId: booking?.bookingId || null,
            merchantId: merchantId || null
        });
        return false;
    }
    // Prefer customer Reply-To so staff can answer the booking; fall back to merchant identity.
    const customerReply = String(booking?.email || '').trim() || undefined;
    return sendEmail({
        to: recipients,
        subject,
        html,
        text,
        logTag,
        fromName,
        from,
        replyTo: customerReply || replyTo
    });
}

function urls(bookingId, email) {
    const base = getStorefrontPublicBaseUrl();
    const q = `booking=${encodeURIComponent(String(bookingId))}&email=${encodeURIComponent(email)}`;
    return {
        confirmation: `${base}/scheduling-confirmation.html?${q}`,
        manage: `${base}/scheduling-manage-appointment.html?${q}`
    };
}

function storeAdminBookingUrl(bookingId) {
    const base = getAdminAppUrl();
    const id = Number(bookingId);
    const query = Number.isFinite(id) && id > 0 ? `?booking=${id}` : '';
    return `${base}${query}#scheduling`;
}

function storeAdminCtaHtml(bookingId, branding, label = 'View booking') {
    return `<p style="margin:24px 0 8px;">${merchantCtaButton(storeAdminBookingUrl(bookingId), label, branding)}</p>`;
}

function contactHintHtml(identity) {
    const phone = identity?.branding?.storePhone;
    const email = identity?.merchantEmail || identity?.storeEmail;
    const bits = [];
    if (phone) bits.push(`call ${escapeHtml(phone)}`);
    if (email) bits.push(`email ${escapeHtml(email)}`);
    if (!bits.length) return 'Questions? Reply to this email.';
    return `Questions? ${bits.join(' or ')}.`;
}

async function sendBookingReceivedEmail(booking, { pool = null, profile = null } = {}) {
    const email = String(booking.email || '').trim();
    if (!email) return;
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true, profile });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const name = `${booking.firstName || ''}`.trim() || 'there';
    const links = urls(booking.bookingId, email);
    const dateText = formatDate(booking.preferredDate);
    const timeText = formatTime(booking.preferredTime);
    const subject = `${storeName} — Appointment request #${booking.bookingId}`;
    const bodyHtml = `
        <p>Hello ${escapeHtml(name)},</p>
        <p>Thank you for booking with <strong>${escapeHtml(storeName)}</strong>. We have your request and will contact you if any changes are needed.</p>
        <p><strong>Confirmation #:</strong> ${escapeHtml(booking.bookingId)}<br>
           <strong>Date:</strong> ${escapeHtml(dateText)}<br>
           <strong>Time:</strong> ${escapeHtml(timeText)}</p>
        <p style="margin:24px 0 8px;">
          ${merchantCtaButton(links.confirmation, 'View confirmation', branding)}
          &nbsp;&nbsp;
          ${merchantTextLink(links.manage, 'Change or cancel', branding)}
        </p>
        <p style="font-size:13px;color:${(branding.colors && branding.colors.textMuted) || '#6b7280'};">${contactHintHtml(identity)}</p>`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Your appointment request is received',
        preheader: `Appointment request #${booking.bookingId} with ${storeName}`,
        bodyHtml
    });
    const text = [
        `Your appointment request with ${storeName} is received.`,
        `Confirmation #: ${booking.bookingId}`,
        `Date: ${dateText}`,
        `Time: ${timeText}`,
        `View: ${links.confirmation}`,
        `Manage: ${links.manage}`
    ].join('\n');
    logger.info('Scheduling booking email links', {
        confirmation: links.confirmation,
        manage: links.manage,
        storeName,
        replyTo: identity.replyTo || null
    });
    await sendEmail({
        to: email,
        subject,
        html,
        text,
        logTag: 'Scheduling booking email',
        ...identity.mailFields
    });
}

/** Notify store admins (not developer) when a customer books online. */
async function sendBookingReceivedStoreEmail(booking, { pool = null, merchantId = null, profile = null } = {}) {
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true, profile });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const customerName = [booking.firstName, booking.lastName].filter(Boolean).join(' ') || 'Customer';
    const when = `${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`;
    const subject = `${storeName}: new booking — ${customerName}`;
    const bodyHtml = `
        <p><strong>#${escapeHtml(booking.bookingId)}</strong> — ${escapeHtml(customerName)}<br>
           ${escapeHtml(when)}<br>
           ${escapeHtml(booking.email)} · ${escapeHtml(booking.phone || '—')}</p>
        ${storeAdminCtaHtml(booking.bookingId, branding, 'View booking')}`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'New online booking',
        preheader: `New booking #${booking.bookingId} — ${customerName}`,
        bodyHtml
    });
    const text = [
        `${storeName}: new booking #${booking.bookingId}`,
        customerName,
        when,
        `${booking.email} · ${booking.phone || '—'}`,
        storeAdminBookingUrl(booking.bookingId)
    ].join('\n');
    await sendStoreNotificationEmail({
        pool,
        merchantId,
        profile,
        booking,
        subject,
        html,
        text,
        logTag: 'Scheduling new-booking store notification',
        ...identity.mailFields
    });
}

function changeRequestDetailsHtml(booking, requestType) {
    const label = requestType === 'cancel' ? 'cancellation' : 'reschedule';
    let extra = '';
    if (requestType === 'reschedule' && booking.requestedDate && booking.requestedTime) {
        extra = `<p><strong>Requested new time:</strong> ${escapeHtml(formatDate(booking.requestedDate))} at ${escapeHtml(formatTime(booking.requestedTime))}</p>`;
    }
    if (booking.notes) {
        extra += `<p><strong>Customer notes:</strong> ${escapeHtml(booking.notes)}</p>`;
    }
    return { label, extra };
}

/** Customer cancelled online — immediate confirmation. */
async function sendAppointmentCancelledEmail(booking, { pool = null, profile = null } = {}) {
    const email = String(booking.email || '').trim();
    if (!email) return;
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true, profile });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const name = `${booking.firstName || ''}`.trim() || 'there';
    const when = `${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`;
    const subject = `${storeName} — Appointment cancelled (#${booking.bookingId})`;
    const bodyHtml = `
        <p>Hello ${escapeHtml(name)},</p>
        <p>Confirmation #${escapeHtml(booking.bookingId)} for <strong>${escapeHtml(when)}</strong> has been cancelled as you requested.</p>
        <p>To book a new appointment, visit our website${identity.branding.storePhone ? ` or call ${escapeHtml(identity.branding.storePhone)}` : ''}.</p>
        <p style="margin:24px 0 8px;">${merchantCtaButton(`${getStorefrontPublicBaseUrl()}/index.html`, `Visit ${storeName}`, branding)}</p>`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Your appointment is cancelled',
        preheader: `Appointment #${booking.bookingId} cancelled`,
        bodyHtml
    });
    const text = [
        `Your appointment #${booking.bookingId} (${when}) with ${storeName} is cancelled.`,
        `Book again: ${getStorefrontPublicBaseUrl()}`
    ].join('\n');
    await sendEmail({
        to: email,
        subject,
        html,
        text,
        logTag: 'Scheduling cancellation email',
        ...identity.mailFields
    });
}

async function sendAppointmentCancelledStoreEmail(booking, { pool = null, merchantId = null, profile = null } = {}) {
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true, profile });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const customerName = [booking.firstName, booking.lastName].filter(Boolean).join(' ') || 'Customer';
    const when = `${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`;
    const subject = `${storeName}: booking cancelled — ${customerName}`;
    const bodyHtml = `
        <p><strong>#${escapeHtml(booking.bookingId)}</strong> — ${escapeHtml(customerName)}<br>
           ${escapeHtml(when)}<br>
           ${escapeHtml(booking.email)} · ${escapeHtml(booking.phone || '—')}</p>
        ${storeAdminCtaHtml(booking.bookingId, branding, 'View booking')}`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Booking cancelled online',
        preheader: `Cancelled #${booking.bookingId} — ${customerName}`,
        bodyHtml
    });
    const text = [
        `${storeName}: booking cancelled #${booking.bookingId}`,
        customerName,
        when,
        `${booking.email} · ${booking.phone || '—'}`,
        storeAdminBookingUrl(booking.bookingId)
    ].join('\n');
    await sendStoreNotificationEmail({
        pool,
        merchantId,
        profile,
        booking,
        subject,
        html,
        text,
        logTag: 'Scheduling cancellation store notification',
        ...identity.mailFields
    });
}

/** Customer rescheduled online — new time confirmed immediately. */
async function sendAppointmentRescheduledEmail(booking, previousDate, previousTime, { pool = null, profile = null } = {}) {
    const email = String(booking.email || '').trim();
    if (!email) return;
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true, profile });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const links = urls(booking.bookingId, email);
    const name = `${booking.firstName || ''}`.trim() || 'there';
    const newWhen = `${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`;
    const oldWhen = `${formatDate(previousDate)} at ${formatTime(previousTime)}`;
    const subject = `${storeName} — Appointment rescheduled (#${booking.bookingId})`;
    const bodyHtml = `
        <p>Hello ${escapeHtml(name)},</p>
        <p>Confirmation #${escapeHtml(booking.bookingId)} is updated:</p>
        <p><strong>Previous:</strong> ${escapeHtml(oldWhen)}<br>
           <strong>New:</strong> ${escapeHtml(newWhen)}</p>
        <p style="margin:24px 0 8px;">
          ${merchantCtaButton(links.confirmation, 'View confirmation', branding)}
          &nbsp;&nbsp;
          ${merchantTextLink(links.manage, 'Manage appointment', branding)}
        </p>`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Your appointment is rescheduled',
        preheader: `Appointment #${booking.bookingId} rescheduled`,
        bodyHtml
    });
    const text = [
        `Appointment #${booking.bookingId} with ${storeName} rescheduled.`,
        `Was: ${oldWhen}`,
        `Now: ${newWhen}`,
        links.confirmation
    ].join('\n');
    await sendEmail({
        to: email,
        subject,
        html,
        text,
        logTag: 'Scheduling reschedule email',
        ...identity.mailFields
    });
}

async function sendAppointmentRescheduledStoreEmail(
    booking,
    previousDate,
    previousTime,
    { pool = null, merchantId = null, profile = null } = {}
) {
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true, profile });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const customerName = [booking.firstName, booking.lastName].filter(Boolean).join(' ') || 'Customer';
    const newWhen = `${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`;
    const oldWhen = `${formatDate(previousDate)} at ${formatTime(previousTime)}`;
    const subject = `${storeName}: booking rescheduled — ${customerName}`;
    const bodyHtml = `
        <p><strong>#${escapeHtml(booking.bookingId)}</strong> — ${escapeHtml(customerName)}<br>
           Was: ${escapeHtml(oldWhen)}<br>
           Now: <strong>${escapeHtml(newWhen)}</strong><br>
           ${escapeHtml(booking.email)} · ${escapeHtml(booking.phone || '—')}</p>
        ${storeAdminCtaHtml(booking.bookingId, branding, 'View booking')}`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Booking rescheduled online',
        preheader: `Rescheduled #${booking.bookingId} — ${customerName}`,
        bodyHtml
    });
    const text = [
        `${storeName}: booking rescheduled #${booking.bookingId}`,
        customerName,
        `Was: ${oldWhen}`,
        `Now: ${newWhen}`,
        `${booking.email} · ${booking.phone || '—'}`,
        storeAdminBookingUrl(booking.bookingId)
    ].join('\n');
    await sendStoreNotificationEmail({
        pool,
        merchantId,
        profile,
        booking,
        subject,
        html,
        text,
        logTag: 'Scheduling reschedule store notification',
        ...identity.mailFields
    });
}

async function sendChangeRequestReceivedEmail(booking, requestType, { pool = null } = {}) {
    const email = String(booking.email || '').trim();
    if (!email) return;
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const links = urls(booking.bookingId, email);
    const { label, extra } = changeRequestDetailsHtml(booking, requestType);
    const subject = `${storeName} — We received your ${label} request`;
    const bodyHtml = `
        <p>Confirmation #${escapeHtml(booking.bookingId)} for ${escapeHtml(formatDate(booking.preferredDate))} at ${escapeHtml(formatTime(booking.preferredTime))} is now in review.</p>
        ${extra}
        <p>Our team will confirm by email or phone shortly.</p>
        <p style="margin:24px 0 8px;">${merchantCtaButton(links.manage, 'Manage appointment', branding)}</p>`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: `We received your ${label} request`,
        preheader: `${label} request for #${booking.bookingId}`,
        bodyHtml
    });
    const text = [
        `We received your ${label} request.`,
        `Confirmation #: ${booking.bookingId}`,
        `Current: ${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`,
        requestType === 'reschedule' && booking.requestedDate
            ? `Requested: ${formatDate(booking.requestedDate)} at ${formatTime(booking.requestedTime)}`
            : '',
        booking.notes ? `Notes: ${booking.notes}` : '',
        `Manage: ${links.manage}`
    ]
        .filter(Boolean)
        .join('\n');
    await sendEmail({
        to: email,
        subject,
        html,
        text,
        logTag: 'Scheduling change-request email',
        ...identity.mailFields
    });
}

/** Notify store staff when a customer requests cancel/reschedule. */
async function sendChangeRequestStoreNotificationEmail(
    booking,
    requestType,
    { pool = null, merchantId = null } = {}
) {
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const customerName = [booking.firstName, booking.lastName].filter(Boolean).join(' ') || 'Customer';
    const { label, extra } = changeRequestDetailsHtml(booking, requestType);
    const adminLinkPlain = storeAdminBookingUrl(booking.bookingId);

    const subject = `${storeName}: ${label} request — ${customerName}`;
    const bodyHtml = `
        <p><strong>Confirmation #:</strong> ${escapeHtml(booking.bookingId)}<br>
           <strong>Customer:</strong> ${escapeHtml(customerName)}<br>
           <strong>Email:</strong> ${escapeHtml(booking.email)}<br>
           <strong>Phone:</strong> ${escapeHtml(booking.phone || '—')}</p>
        <p><strong>Current appointment:</strong> ${escapeHtml(formatDate(booking.preferredDate))} at ${escapeHtml(formatTime(booking.preferredTime))}</p>
        ${extra}
        ${storeAdminCtaHtml(booking.bookingId, branding, 'Review request')}`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: `${label.charAt(0).toUpperCase()}${label.slice(1)} request`,
        preheader: `${label} request #${booking.bookingId} — ${customerName}`,
        bodyHtml
    });
    const text = [
        `${storeName}: ${label} request #${booking.bookingId}`,
        `Customer: ${customerName}`,
        `Email: ${booking.email}`,
        `Phone: ${booking.phone || '—'}`,
        `Current: ${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`,
        requestType === 'reschedule' && booking.requestedDate
            ? `Requested: ${formatDate(booking.requestedDate)} at ${formatTime(booking.requestedTime)}`
            : '',
        booking.notes ? `Notes: ${booking.notes}` : '',
        `Admin: ${adminLinkPlain}`
    ]
        .filter(Boolean)
        .join('\n');

    await sendStoreNotificationEmail({
        pool,
        merchantId,
        booking,
        subject,
        html,
        text,
        logTag: 'Scheduling change-request store notification',
        ...identity.mailFields
    });
}

async function sendAdminResolutionEmail(booking, { pool = null } = {}) {
    const email = String(booking.email || '').trim();
    if (!email) return;
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const links = urls(booking.bookingId, email);
    const status = String(booking.status || '').toLowerCase();
    const statusLabel = status === 'cancelled' ? 'cancelled' : status === 'confirmed' ? 'confirmed' : 'updated';
    const subject = `${storeName} — Appointment ${statusLabel} (#${booking.bookingId})`;
    const when =
        booking.confirmedDate && booking.confirmedTime
            ? `${formatDate(booking.confirmedDate)} at ${formatTime(booking.confirmedTime)}`
            : `${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`;
    const bodyHtml = `
        <p><strong>Confirmation #:</strong> ${escapeHtml(booking.bookingId)}<br>
           <strong>Appointment:</strong> ${escapeHtml(when)}</p>
        <p style="margin:24px 0 8px;">${merchantCtaButton(links.confirmation, 'View details', branding)}</p>`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: `Your appointment was ${statusLabel}`,
        preheader: `Appointment #${booking.bookingId} ${statusLabel}`,
        bodyHtml
    });
    const text = [
        `Your appointment with ${storeName} was ${statusLabel}.`,
        `Confirmation #: ${booking.bookingId}`,
        `Appointment: ${when}`,
        `Details: ${links.confirmation}`
    ].join('\n');
    await sendEmail({
        to: email,
        subject,
        html,
        text,
        logTag: 'Scheduling admin-update email',
        ...identity.mailFields
    });
}

/** Store staff cancelled an appointment — notify customer. */
async function sendStaffCancelledCustomerEmail(booking, { pool = null } = {}) {
    const email = String(booking.email || '').trim();
    if (!email) return;
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const name = `${booking.firstName || ''}`.trim() || 'there';
    const when = `${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`;
    const links = urls(booking.bookingId, email);
    const subject = `${storeName} — Your appointment was cancelled (#${booking.bookingId})`;
    const bodyHtml = `
        <p>Hello ${escapeHtml(name)},</p>
        <p><strong>${escapeHtml(storeName)}</strong> has cancelled your appointment scheduled for <strong>${escapeHtml(when)}</strong> (confirmation #${escapeHtml(booking.bookingId)}).</p>
        <p>${contactHintHtml(identity)}</p>
        <p style="margin:24px 0 8px;">${merchantCtaButton(`${getStorefrontPublicBaseUrl()}/index.html`, `Visit ${storeName}`, branding)}</p>`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Your appointment was cancelled',
        preheader: `Appointment #${booking.bookingId} cancelled by ${storeName}`,
        bodyHtml
    });
    const text = [
        `Your appointment #${booking.bookingId} (${when}) was cancelled by ${storeName}.`,
        links.manage
    ].join('\n');
    await sendEmail({
        to: email,
        subject,
        html,
        text,
        logTag: 'Scheduling staff-cancel customer email',
        ...identity.mailFields
    });
}

/** Store staff changed date/time — notify customer. */
async function sendStaffRescheduledCustomerEmail(booking, previousDate, previousTime, { pool = null } = {}) {
    const email = String(booking.email || '').trim();
    if (!email) return;
    const identity = await resolveMerchantOutboundIdentity(pool, { preferBookingEmail: true });
    const storeName = identity.storeName;
    const branding = identity.branding;
    const name = `${booking.firstName || ''}`.trim() || 'there';
    const newWhen = `${formatDate(booking.preferredDate)} at ${formatTime(booking.preferredTime)}`;
    const oldWhen = `${formatDate(previousDate)} at ${formatTime(previousTime)}`;
    const links = urls(booking.bookingId, email);
    const subject = `${storeName} — Your appointment was updated (#${booking.bookingId})`;
    const bodyHtml = `
        <p>Hello ${escapeHtml(name)},</p>
        <p>Our team updated your appointment (confirmation #${escapeHtml(booking.bookingId)}):</p>
        <p><strong>Previous:</strong> ${escapeHtml(oldWhen)}<br>
           <strong>New:</strong> ${escapeHtml(newWhen)}</p>
        <p style="margin:24px 0 8px;">
          ${merchantCtaButton(links.confirmation, 'View confirmation', branding)}
          &nbsp;&nbsp;
          ${merchantTextLink(links.manage, 'Manage appointment', branding)}
        </p>`;
    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Your appointment time was updated',
        preheader: `Appointment #${booking.bookingId} updated`,
        bodyHtml
    });
    const text = [
        `Appointment #${booking.bookingId} with ${storeName} updated by our team.`,
        `Was: ${oldWhen}`,
        `Now: ${newWhen}`
    ].join('\n');
    await sendEmail({
        to: email,
        subject,
        html,
        text,
        logTag: 'Scheduling staff-reschedule customer email',
        ...identity.mailFields
    });
}

module.exports = {
    sendBookingReceivedEmail,
    sendBookingReceivedStoreEmail,
    sendAppointmentCancelledEmail,
    sendAppointmentCancelledStoreEmail,
    sendAppointmentRescheduledEmail,
    sendAppointmentRescheduledStoreEmail,
    sendChangeRequestReceivedEmail,
    sendChangeRequestStoreNotificationEmail,
    sendAdminResolutionEmail,
    sendStaffCancelledCustomerEmail,
    sendStaffRescheduledCustomerEmail,
    resolveStoreNotifyRecipients
};
