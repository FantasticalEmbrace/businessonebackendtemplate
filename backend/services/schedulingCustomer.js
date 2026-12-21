'use strict';

const crypto = require('crypto');
const bcrypt = require('bcrypt');
const logger = require('../utils/logger');
const { provisionWebCustomerProfile } = require('../utils/provisionCustomerProfile');
const { formatPhoneForStorage } = require('../utils/usPhoneDisplay');

function clip(value, max) {
    const s = String(value == null ? '' : value).trim();
    return s.length > max ? s.slice(0, max) : s;
}

function isBlank(value) {
    return value == null || String(value).trim() === '';
}

async function findScopedCustomer(pool, email, merchantId) {
    const scopeSql = merchantId ? 'merchant_id = ?' : 'merchant_id IS NULL';
    const params = merchantId ? [email, merchantId] : [email];
    const [rows] = await pool.execute(
        `SELECT id, first_name, last_name, phone
           FROM users
          WHERE LOWER(email) = ? AND ${scopeSql}
          ORDER BY id ASC
          LIMIT 1`,
        params
    );
    return rows[0] || null;
}

async function fillMissingContactFields(pool, existing, { firstName, lastName, phone }) {
    const sets = [];
    const params = [];
    if (isBlank(existing.first_name) && firstName) {
        sets.push('first_name = ?');
        params.push(firstName);
    }
    if (isBlank(existing.last_name) && lastName) {
        sets.push('last_name = ?');
        params.push(lastName);
    }
    if (isBlank(existing.phone) && phone) {
        sets.push('phone = ?');
        params.push(phone);
    }
    if (!sets.length) return;
    params.push(existing.id);
    await pool.execute(
        `UPDATE users SET ${sets.join(', ')}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`,
        params
    );
}

/**
 * Find or create the merchant-scoped customer (`users`) for a scheduling booking.
 * `users.email` may carry a global UNIQUE index, so an email owned by another
 * merchant is never linked across tenants — the booking is left unlinked instead.
 * Never throws: returns null on any failure so the booking itself still succeeds.
 *
 * @returns {Promise<number|null>} users.id to store in scheduling_bookings.user_id
 */
async function resolveSchedulingCustomerId(pool, { authUser, merchantId, email, firstName, lastName, phone }) {
    if (authUser && Number.isInteger(Number(authUser.id)) && Number(authUser.id) > 0) {
        return Number(authUser.id);
    }

    let normEmail = clip(email, 255).toLowerCase();
    const scopeMerchantId = merchantId ? String(merchantId) : null;
    const contact = {
        firstName: clip(firstName, 100),
        lastName: clip(lastName, 100),
        phone: formatPhoneForStorage(phone) || clip(phone, 20) || null
    };

    // Phone-only leads/bookings: synthetic email so they still land in customers (users).
    if (!normEmail) {
        const digits = String(phone || '').replace(/\D/g, '');
        const ten =
            digits.length === 11 && digits.startsWith('1') ? digits.slice(1) : digits;
        if (ten.length !== 10) return null;
        normEmail = `lead+${ten}@customers.store.local`;
    }

    try {
        const existing = await findScopedCustomer(pool, normEmail, scopeMerchantId);
        if (existing) {
            await fillMissingContactFields(pool, existing, contact);
            return Number(existing.id);
        }

        const passwordHash = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
        let insertId;
        try {
            const [result] = await pool.execute(
                `INSERT INTO users
                    (merchant_id, email, password_hash, first_name, last_name, phone, email_verified, is_active)
                 VALUES (?, ?, ?, ?, ?, ?, 0, 1)`,
                [scopeMerchantId, normEmail, passwordHash, contact.firstName, contact.lastName, contact.phone]
            );
            insertId = Number(result.insertId);
        } catch (err) {
            if (err && err.code === 'ER_DUP_ENTRY') {
                const raced = await findScopedCustomer(pool, normEmail, scopeMerchantId);
                if (raced) return Number(raced.id);
                logger.warn('Scheduling customer email belongs to another shop; booking left unlinked', {
                    merchantId: scopeMerchantId
                });
                return null;
            }
            throw err;
        }

        await provisionWebCustomerProfile(pool, insertId, logger);
        return insertId;
    } catch (err) {
        logger.warn('Scheduling customer upsert failed; booking continues without user link', {
            merchantId: scopeMerchantId,
            error: err && err.message
        });
        return null;
    }
}

module.exports = { resolveSchedulingCustomerId };
