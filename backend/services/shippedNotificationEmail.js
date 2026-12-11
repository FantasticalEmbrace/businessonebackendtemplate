'use strict';

const logger = require('../utils/logger');
const { getStorefrontPublicBaseUrl } = require('../utils/storefrontUrl');
const { resolveTrackingInfo, resolveCarrier } = require('../utils/trackingUrl');
const { renderOrderProgressEmailHtml } = require('../utils/orderProgress');
const { sendMail, isMailConfigured } = require('../utils/mailTransporter');
const {
    resolveMerchantOutboundIdentity,
    wrapMerchantCustomerEmail,
    merchantCtaButton
} = require('../utils/merchantOutboundMail');

const ORDER_EMAIL_FIELDS = `
    id, order_number, email, shipping_first_name, tracking_number, tracking_url,
    shipping_carrier, shipping_service, status, payment_status,
    created_at, label_created_at, shipped_at, delivered_at, label_url,
    tracking_status_detail
`;

function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * Branded shipped notification — sent when carrier first scans the package (Shippo TRANSIT).
 */
async function sendShippedNotificationEmail(pool, orderId) {
    const oid = Number(orderId);
    if (!Number.isFinite(oid) || oid < 1) return;

    const [orders] = await pool.execute(
        `SELECT ${ORDER_EMAIL_FIELDS}
           FROM orders WHERE id = ? LIMIT 1`,
        [oid]
    );
    if (!orders.length) return;
    const order = orders[0];
    const st = String(order.status || '').toLowerCase();
    if (!['shipped', 'in_transit', 'delivered'].includes(st)) return;

    const email = String(order.email || '').trim();
    const trackingInfo = resolveTrackingInfo(order);
    const tracking = trackingInfo.tracking_number || '';
    const trackingUrl = trackingInfo.tracking_url || '';
    if (!email || !tracking) return;

    const identity = await resolveMerchantOutboundIdentity(pool);
    const branding = identity.branding;
    const storeName = identity.storeName;
    const carrier = String(resolveCarrier(order, tracking) || 'your carrier').toUpperCase();
    const first = String(order.shipping_first_name || '').trim() || 'there';
    const orderNumber = String(order.order_number || oid);
    const base = getStorefrontPublicBaseUrl();
    const accountUrl = `${base}/account.html#orders`;
    const progressHtml = renderOrderProgressEmailHtml(order, {
        trackingNumber: tracking,
        trackingUrl,
        escapeHtml: escapeHtml
    });

    const trackButton = trackingUrl
        ? `<p style="margin:0 0 16px;text-align:center;">${merchantCtaButton(trackingUrl, 'Track My Package', branding)}</p>`
        : '';

    const bodyHtml = `
        <p>Hello ${escapeHtml(first)},</p>
        <p>Great news — your <strong>${escapeHtml(storeName)}</strong> order <strong>${escapeHtml(orderNumber)}</strong> is on its way via <strong>${escapeHtml(carrier)}</strong>.</p>
        ${progressHtml}
        ${trackButton}
        <p>You can also view this order anytime in <a href="${escapeHtml(accountUrl)}" style="color:${(branding.colors && branding.colors.primary) || '#ff9b1f'};">your account</a>.</p>
        <p style="font-size:13px;color:${(branding.colors && branding.colors.textMuted) || '#6b7280'};margin-top:20px;">
            Please allow up to 24 hours for the carrier to scan your package and update tracking information.
        </p>
        <p style="margin-top:24px;color:${(branding.colors && branding.colors.textMuted) || '#6b7280'};font-size:13px;">Thank you for shopping with ${escapeHtml(storeName)}.</p>`;

    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Your order has shipped!',
        preheader: `Order ${orderNumber} shipped`,
        bodyHtml
    });

    if (!isMailConfigured()) {
        logger.info(`Shipped email (mail not configured) order ${orderNumber} → ${email}`, {
            tracking,
            trackingUrl,
            storeName
        });
        return;
    }

    const result = await sendMail({
        to: email,
        subject: `Your ${storeName} order ${orderNumber} has shipped`,
        html,
        logTag: 'Shipped notification email',
        ...identity.mailFields
    });
    if (result.sent) {
        logger.info(`Shipped notification sent for order ${orderNumber} → ${email}`, { storeName });
    }
}

/**
 * Branded tracking notification — sent when admin creates a shipping label.
 */
async function sendLabelCreatedNotificationEmail(pool, orderId) {
    const oid = Number(orderId);
    if (!Number.isFinite(oid) || oid < 1) return;

    const [orders] = await pool.execute(
        `SELECT ${ORDER_EMAIL_FIELDS}, label_email_sent
           FROM orders WHERE id = ? LIMIT 1`,
        [oid]
    );
    if (!orders.length) return;
    const order = orders[0];
    if (order.label_email_sent) return;
    if (String(order.payment_status || '').toLowerCase() !== 'paid') return;

    const email = String(order.email || '').trim();
    const trackingInfo = resolveTrackingInfo(order);
    const tracking = trackingInfo.tracking_number || '';
    if (!email || !tracking) return;

    const [mark] = await pool.execute(
        'UPDATE orders SET label_email_sent = 1 WHERE id = ? AND label_email_sent = 0',
        [oid]
    );
    if (!mark.affectedRows) return;

    const identity = await resolveMerchantOutboundIdentity(pool);
    const branding = identity.branding;
    const storeName = identity.storeName;
    const trackingUrl = trackingInfo.tracking_url || '';
    const carrier = String(resolveCarrier(order, tracking) || 'your carrier').toUpperCase();
    const first = String(order.shipping_first_name || '').trim() || 'there';
    const orderNumber = String(order.order_number || oid);
    const base = getStorefrontPublicBaseUrl();
    const accountUrl = `${base}/account.html#orders`;
    const progressHtml = renderOrderProgressEmailHtml(order, {
        trackingNumber: tracking,
        trackingUrl,
        escapeHtml: escapeHtml
    });

    const trackButton = trackingUrl
        ? `<p style="margin:0 0 16px;text-align:center;">${merchantCtaButton(trackingUrl, 'Track My Package', branding)}</p>`
        : '';

    const bodyHtml = `
        <p>Hello ${escapeHtml(first)},</p>
        <p>We created a shipping label for your <strong>${escapeHtml(storeName)}</strong> order <strong>${escapeHtml(orderNumber)}</strong>. Your package will ship via <strong>${escapeHtml(carrier)}</strong> soon.</p>
        ${progressHtml}
        ${trackButton}
        <p>You can also view this order anytime in <a href="${escapeHtml(accountUrl)}" style="color:${(branding.colors && branding.colors.primary) || '#ff9b1f'};">your account</a>.</p>
        <p style="font-size:13px;color:${(branding.colors && branding.colors.textMuted) || '#6b7280'};margin-top:20px;">
            Carrier tracking may take up to 24 hours to show movement after your package is picked up.
        </p>
        <p style="margin-top:24px;color:${(branding.colors && branding.colors.textMuted) || '#6b7280'};font-size:13px;">Thank you for shopping with ${escapeHtml(storeName)}.</p>`;

    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Your order is ready to ship',
        preheader: `Tracking for order ${orderNumber}`,
        bodyHtml
    });

    if (!isMailConfigured()) {
        logger.info(`Label tracking email (mail not configured) order ${orderNumber} → ${email}`, {
            tracking,
            trackingUrl,
            storeName
        });
        return;
    }

    const result = await sendMail({
        to: email,
        subject: `Tracking for your ${storeName} order ${orderNumber}`,
        html,
        logTag: 'Label tracking email',
        ...identity.mailFields
    });
    if (result.sent) {
        logger.info(`Label tracking notification sent for order ${orderNumber} → ${email}`, { storeName });
    }
}

module.exports = { sendShippedNotificationEmail, sendLabelCreatedNotificationEmail };
