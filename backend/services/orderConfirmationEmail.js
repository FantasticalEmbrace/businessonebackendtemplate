'use strict';

const logger = require('../utils/logger');
const { getStorefrontPublicBaseUrl } = require('../utils/storefrontUrl');
const { resolveTrackingInfo } = require('../utils/trackingUrl');
const { sendMail, isMailConfigured } = require('../utils/mailTransporter');
const {
    resolveMerchantOutboundIdentity,
    wrapMerchantCustomerEmail,
    merchantCtaButton
} = require('../utils/merchantOutboundMail');

function formatMoney(amount) {
    const n = Number(amount);
    return Number.isFinite(n) ? `$${n.toFixed(2)}` : '$0.00';
}

function escapeHtml(text) {
    return String(text || '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}

/**
 * Send order confirmation email after successful payment.
 * @param {import('mysql2/promise').Pool} pool
 * @param {number} orderId
 */
async function sendOrderConfirmationEmail(pool, orderId) {
    const oid = Number(orderId);
    if (!Number.isFinite(oid) || oid < 1) return;

    const [orders] = await pool.execute(
        `SELECT id, order_number, email, total_amount, tracking_number, tracking_url,
                shipping_carrier, shipping_first_name, shipping_last_name, payment_status, status,
                payment_method, discount_amount, promo_code, subtotal, tax_amount, shipping_amount
           FROM orders WHERE id = ? LIMIT 1`,
        [oid]
    );
    if (!orders.length) return;
    const order = orders[0];
    if (String(order.payment_status || '').toLowerCase() !== 'paid') return;

    const email = String(order.email || '').trim();
    if (!email) return;

    const [items] = await pool.execute(
        `SELECT product_name, quantity, total FROM order_items WHERE order_id = ? ORDER BY id`,
        [oid]
    );

    let paymentTenders = [];
    try {
        const [tenderRows] = await pool.execute(
            `SELECT tender_type, amount, loyalty_points, gift_card_id,
                    cash_tendered, cash_change, check_number,
                    terminal_last_four, terminal_auth_code, payment_reference
               FROM order_payment_tenders
              WHERE order_id = ?
              ORDER BY id ASC`,
            [oid]
        );
        paymentTenders = tenderRows || [];
    } catch (e) {
        if (e.code !== 'ER_NO_SUCH_TABLE') throw e;
    }

    const identity = await resolveMerchantOutboundIdentity(pool);
    const branding = identity.branding;
    const storeName = identity.storeName;
    const colors = branding.colors || {};

    const { formatTenderLines } = require('../utils/paymentTenderLines');
    const tenderLines = formatTenderLines(paymentTenders);
    const paymentBlock = tenderLines.length
        ? `<div style="margin:16px 0;padding:12px 16px;background:#f9fafb;border-radius:8px;border:1px solid ${colors.border || '#e5e7eb'};">
            <strong style="display:block;margin-bottom:6px;">Payment</strong>
            ${tenderLines.map((line) => `<div style="font-size:14px;">${escapeHtml(line)}</div>`).join('')}
            ${order.promo_code ? `<div style="font-size:13px;margin-top:6px;color:${colors.textMuted || '#6b7280'};">Promo: ${escapeHtml(order.promo_code)}</div>` : ''}
            ${Number(order.discount_amount) > 0 ? `<div style="font-size:13px;color:#166534;">Discount: −${formatMoney(order.discount_amount)}</div>` : ''}
           </div>`
        : `${Number(order.discount_amount) > 0 || order.promo_code
            ? `<p style="font-size:14px;">${order.promo_code ? `Promo: <strong>${escapeHtml(order.promo_code)}</strong><br>` : ''}${Number(order.discount_amount) > 0 ? `Discount: −${formatMoney(order.discount_amount)}` : ''}</p>`
            : ''}`;

    const first = String(order.shipping_first_name || '').trim() || 'there';
    const orderNumber = String(order.order_number || oid);
    const trackingInfo = resolveTrackingInfo(order);
    const tracking = trackingInfo.tracking_number || '';
    const trackingUrl = trackingInfo.tracking_url || '';
    const base = getStorefrontPublicBaseUrl();
    const confirmUrl = `${base}/order-confirmation.html?order=${encodeURIComponent(String(oid))}&email=${encodeURIComponent(email)}`;

    const itemRows = items
        .map(
            (line) =>
                `<tr><td style="padding:6px 0;border-bottom:1px solid ${colors.border || '#e5e7eb'};">${escapeHtml(line.product_name)}</td>` +
                `<td style="padding:6px 8px;border-bottom:1px solid ${colors.border || '#e5e7eb'};text-align:center;">${line.quantity}</td>` +
                `<td style="padding:6px 0;border-bottom:1px solid ${colors.border || '#e5e7eb'};text-align:right;">${formatMoney(line.total)}</td></tr>`
        )
        .join('');

    const trackingBlock = tracking && trackingUrl
        ? `<p style="margin:16px 0;padding:12px 16px;background:${colors.lightGreen || '#f0fdf4'};border-radius:8px;border:1px solid #bbf7d0;">
            <strong>Tracking:</strong>
            <a href="${escapeHtml(trackingUrl)}" style="color:${colors.primary || '#ff9b1f'};font-weight:600;text-decoration:none;">${escapeHtml(tracking)}</a><br>
            <a href="${escapeHtml(trackingUrl)}" style="display:inline-block;margin-top:10px;padding:10px 18px;background:${colors.primary || '#ff9b1f'};color:#fff;text-decoration:none;border-radius:6px;font-weight:600;">Track your shipment</a>
           </p>`
        : '';

    const bodyHtml = `
        <p>Hello ${escapeHtml(first)},</p>
        <p>We have received your payment and are preparing your order for shipment.</p>
        <p><strong>Order number:</strong> ${escapeHtml(orderNumber)}<br>
           <strong>Order total:</strong> ${formatMoney(order.total_amount)}</p>
        ${paymentBlock}
        ${trackingBlock}
        <table style="width:100%;border-collapse:collapse;margin:16px 0;font-size:14px;">
            <thead>
                <tr style="border-bottom:2px solid ${colors.border || '#d1d5db'};">
                    <th style="text-align:left;padding:6px 0;">Item</th>
                    <th style="text-align:center;padding:6px 8px;">Qty</th>
                    <th style="text-align:right;padding:6px 0;">Total</th>
                </tr>
            </thead>
            <tbody>${itemRows || '<tr><td colspan="3">Your order items</td></tr>'}</tbody>
        </table>
        <p style="margin:24px 0 8px;">${merchantCtaButton(confirmUrl, 'View order confirmation', branding)}</p>
        <p style="font-size:13px;color:${colors.textMuted || '#6b7280'};">Questions?${branding.storePhone ? ` Call ${escapeHtml(branding.storePhone)}` : ''} or reply to this email.</p>`;

    const html = wrapMerchantCustomerEmail({
        branding,
        headline: 'Thank you for your order!',
        preheader: `Order ${orderNumber} confirmed`,
        bodyHtml
    });

    const text = [
        `Thank you for your order from ${storeName}, ${first}!`,
        `Order number: ${orderNumber}`,
        `Total: ${formatMoney(order.total_amount)}`,
        ...tenderLines,
        tracking ? `Tracking number: ${tracking}` : '',
        trackingUrl ? `Track: ${trackingUrl}` : '',
        `Confirmation: ${confirmUrl}`
    ]
        .filter(Boolean)
        .join('\n');

    try {
        if (!isMailConfigured()) {
            logger.info('Order confirmation (mail not configured):', {
                orderId: oid,
                email,
                orderNumber,
                tracking: tracking || null,
                confirmUrl,
                storeName
            });
            console.log('\n📧 Order confirmation (set MAIL_RELAY_* or SMTP_* in backend/.env to send email):\n');
            console.log(`   To: ${email}`);
            console.log(`   Order: ${orderNumber}`);
            console.log(`   Store: ${storeName}`);
            if (tracking) console.log(`   Tracking: ${tracking}`);
            console.log(`   ${confirmUrl}\n`);
            return;
        }

        const result = await sendMail({
            to: email,
            subject: `${storeName} — order confirmation ${orderNumber}`,
            text,
            html,
            logTag: 'Order confirmation email',
            ...identity.mailFields
        });
        if (result.sent) {
            logger.info(`Order confirmation email sent for order ${oid} to ${email}`, {
                storeName,
                replyTo: identity.replyTo || null
            });
        } else {
            logger.warn(`Order confirmation email not sent for order ${oid}`, {
                reason: result.reason
            });
        }
    } catch (err) {
        logger.error(`Failed to send order confirmation email for order ${oid}:`, err);
    }
}

module.exports = { sendOrderConfirmationEmail };
