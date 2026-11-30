const { pool } = require('./db');
const { queryWithRetry } = require('./dbHelpers');

// Emails that are automatically promoted to admin on first login
const PRE_APPROVED_ADMINS = [
  'ravehero3@gmail.com',
];

async function upsertUser(userData) {
  const { id, email, first_name, last_name, profile_image_url, language } = userData;

  // ── Cross-provider account merge ──────────────────────────────────────────
  // If the same email already exists under a different auth ID (e.g., user
  // previously logged in via Replit OIDC and now via Google OAuth), update
  // the existing row in-place rather than inserting a new one — which would
  // violate the users_email_key unique constraint.
  if (email) {
    const clash = await queryWithRetry(
      'SELECT id FROM users WHERE email = $1 AND id != $2',
      [email, id]
    );
    if (clash.rows.length > 0) {
      const existingId = clash.rows[0].id;
      console.log(`[auth] Merging auth providers for ${email}: ${id} → existing ${existingId}`);
      const merged = await queryWithRetry(
        `UPDATE users SET
           first_name = $1,
           last_name  = $2,
           profile_image_url = CASE WHEN profile_image_url LIKE 'data:%' THEN profile_image_url ELSE $3 END,
           language   = COALESCE(NULLIF(language, ''), $4, 'cs'),
           updated_at = NOW()
         WHERE id = $5
         RETURNING *, false AS is_new`,
        [first_name, last_name, profile_image_url, language || 'cs', existingId]
      );
      const mergedUser = merged.rows[0];
      // Ensure credits exist (they should, but be safe)
      await queryWithRetry(
        `INSERT INTO credits (user_id, credits_remaining, credits_used_this_month)
         VALUES ($1, 5, 0) ON CONFLICT (user_id) DO NOTHING`,
        [existingId]
      );
      // Auto-promote if needed
      if (email && PRE_APPROVED_ADMINS.includes(email.toLowerCase()) && mergedUser.role !== 'admin') {
        const promoted = await queryWithRetry(
          `UPDATE users SET role = 'admin', updated_at = NOW() WHERE id = $1 RETURNING *`,
          [existingId]
        );
        if (promoted.rowCount > 0) {
          console.log(`[auth] Auto-promoted (merged) ${email} to admin`);
          return promoted.rows[0];
        }
      }
      return mergedUser;
    }
  }

  // ── Normal upsert by primary auth ID ─────────────────────────────────────
  const result = await queryWithRetry(
    `INSERT INTO users (id, email, first_name, last_name, profile_image_url, language, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, NOW())
     ON CONFLICT (id) DO UPDATE SET
       email = EXCLUDED.email,
       first_name = EXCLUDED.first_name,
       last_name = EXCLUDED.last_name,
       profile_image_url = CASE WHEN users.profile_image_url LIKE 'data:%' THEN users.profile_image_url ELSE EXCLUDED.profile_image_url END,
       language = COALESCE(NULLIF(users.language, ''), EXCLUDED.language, 'cs'),
       updated_at = NOW()
     RETURNING *, (xmax = 0) AS is_new`,
    [id, email, first_name, last_name, profile_image_url, language || 'cs']
  );
  const user = result.rows[0];

  // Ensure credits row exists for new users
  await queryWithRetry(
    `INSERT INTO credits (user_id, credits_remaining, credits_used_this_month)
     VALUES ($1, 5, 0)
     ON CONFLICT (user_id) DO NOTHING`,
    [id]
  );

  const isNew = user.is_new === true;

  // Auto-promote pre-approved admin emails
  if (email && PRE_APPROVED_ADMINS.includes(email.toLowerCase())) {
    const promoted = await queryWithRetry(
      `UPDATE users SET role = 'admin', updated_at = NOW()
       WHERE id = $1 AND role != 'admin'
       RETURNING *`,
      [id]
    );
    if (promoted.rowCount > 0) {
      console.log(`[auth] Auto-promoted ${email} to admin`);
      const promotedUser = promoted.rows[0];
      setImmediate(() => {
        try { require('./email').sendWelcomeEmail(promotedUser); } catch (e) {}
      });
      return promotedUser;
    }
  }

  if (isNew) {
    setImmediate(() => {
      try { require('./email').sendWelcomeEmail(user); } catch (e) {}
    });
  }

  return user;
}
 
async function updateUserProfile(userId, { first_name, last_name, producer_name, profile_image_url }) {
  const result = await queryWithRetry(
    `UPDATE users
     SET first_name = COALESCE($1, first_name),
         last_name = COALESCE($2, last_name),
         producer_name = COALESCE($3, producer_name),
         profile_image_url = COALESCE($4, profile_image_url),
         updated_at = NOW()
     WHERE id = $5
     RETURNING *`,
    [first_name ?? null, last_name ?? null, producer_name ?? null, profile_image_url ?? null, userId]
  );
  return result.rows[0];
}

async function getUserById(id) {
  const result = await queryWithRetry('SELECT * FROM users WHERE id = $1', [id]);
  return result.rows[0] || null;
}

async function getAllUsers() {
  const result = await queryWithRetry(`
    SELECT u.*,
           COALESCE(c.credits_remaining, CASE WHEN u.role = 'pro' THEN 31 WHEN u.role = 'free' THEN 5 ELSE 0 END) AS credits_remaining,
           COALESCE(c.credits_used_this_month, 0) AS credits_used_this_month,
           c.last_reset_at,
           s.status as subscription_status, s.current_period_end
    FROM users u
    LEFT JOIN credits c ON c.user_id = u.id
    LEFT JOIN subscriptions s ON s.user_id = u.id
    ORDER BY u.created_at DESC
  `);
  return result.rows;
}

async function getUserCredits(userId) {
  const result = await queryWithRetry(
    'SELECT * FROM credits WHERE user_id = $1',
    [userId]
  );
  if (!result.rows[0]) {
    // Create credits row if missing
    const insert = await queryWithRetry(
      `INSERT INTO credits (user_id, credits_remaining, credits_used_this_month)
       VALUES ($1, 5, 0) RETURNING *`,
      [userId]
    );
    return insert.rows[0];
  }
  return result.rows[0];
}

async function deductCredits(userId, count = 1) {
  const result = await queryWithRetry(
    `UPDATE credits
     SET credits_remaining = credits_remaining - $2,
         credits_used_this_month = credits_used_this_month + $2,
         updated_at = NOW()
     WHERE user_id = $1 AND credits_remaining >= $2
     RETURNING *`,
    [userId, count]
  );
  return result.rows[0] || null;
}

async function deductCredit(userId) {
  return deductCredits(userId, 1);
}

async function setUserRole(userId, role) {
  const result = await queryWithRetry(
    `UPDATE users SET role = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
    [role, userId]
  );
  return result.rows[0];
}

async function agreeToRights(userId) {
  const result = await queryWithRetry(
    `UPDATE users SET rights_agreed = TRUE, rights_agreed_at = NOW(), updated_at = NOW() WHERE id = $1 RETURNING *`,
    [userId]
  );
  return result.rows[0];
}

async function getFeatureFlags() {
  const result = await queryWithRetry('SELECT * FROM feature_flags ORDER BY feature_key, plan');
  return result.rows;
}

async function updateFeatureFlag(featureKey, plan, enabled) {
  const result = await queryWithRetry(
    `UPDATE feature_flags SET enabled = $1, updated_at = NOW()
     WHERE feature_key = $2 AND plan = $3 RETURNING *`,
    [enabled, featureKey, plan]
  );
  return result.rows[0];
}

async function getSubscription(userId) {
  const result = await queryWithRetry('SELECT * FROM subscriptions WHERE user_id = $1', [userId]);
  return result.rows[0] || null;
}

async function upsertSubscription(data) {
  const {
    userId, providerCustomerId, providerSubscriptionId, status, currentPeriodEnd,
    recurrencePaymentId, plan, isAnnual
  } = data;
  const result = await queryWithRetry(
    `INSERT INTO subscriptions
       (user_id, provider_customer_id, provider_subscription_id, status, current_period_end,
        recurrence_payment_id, plan, is_annual, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       provider_customer_id = EXCLUDED.provider_customer_id,
       provider_subscription_id = EXCLUDED.provider_subscription_id,
       status = EXCLUDED.status,
       current_period_end = EXCLUDED.current_period_end,
       recurrence_payment_id = COALESCE(EXCLUDED.recurrence_payment_id, subscriptions.recurrence_payment_id),
       plan = COALESCE(EXCLUDED.plan, subscriptions.plan),
       is_annual = COALESCE(EXCLUDED.is_annual, subscriptions.is_annual),
       updated_at = NOW()
     RETURNING *`,
    [userId, providerCustomerId, providerSubscriptionId, status, currentPeriodEnd,
     recurrencePaymentId || null, plan || null, isAnnual ?? false]
  );
  return result.rows[0];
}

/**
 * Returns subscriptions that are active (or past_due) but have passed their period end,
 * and have a recurrence_payment_id (i.e. are GoPay recurring subscriptions).
 */
async function getExpiredActiveSubscriptions() {
  const result = await queryWithRetry(`
    SELECT s.*, u.email, u.first_name, u.role
    FROM subscriptions s
    JOIN users u ON u.id = s.user_id
    WHERE s.status IN ('active', 'past_due')
      AND s.current_period_end < NOW()
      AND s.recurrence_payment_id IS NOT NULL
    ORDER BY s.current_period_end ASC
  `);
  return result.rows;
}

/**
 * Called when a recurring charge succeeds — extend the period and reset credits.
 */
async function renewSubscription(userId, newPaymentId, durationDays, plan) {
  const newPeriodEnd = new Date(Date.now() + durationDays * 24 * 60 * 60 * 1000);
  await queryWithRetry(
    `UPDATE subscriptions
     SET status = 'active',
         provider_subscription_id = $2,
         recurrence_payment_id = $2,
         current_period_end = $3,
         updated_at = NOW()
     WHERE user_id = $1`,
    [userId, newPaymentId, newPeriodEnd]
  );
  // Reset credits for the new period
  const finalPlan = plan || 'pro';
  await setCreditsForRole(userId, finalPlan);
  console.log(`[gopay-renewal] Subscription renewed for user ${userId} until ${newPeriodEnd.toISOString()}`);
}

/**
 * Called when a recurring charge fails — downgrade user to free.
 */
async function downgradeExpiredSubscription(userId) {
  await queryWithRetry(
    `UPDATE subscriptions SET status = 'past_due', updated_at = NOW() WHERE user_id = $1`,
    [userId]
  );
  await queryWithRetry(
    `UPDATE users SET role = 'free', updated_at = NOW() WHERE id = $1`,
    [userId]
  );
  await setCreditsForRole(userId, 'free');
  console.log(`[gopay-renewal] User ${userId} downgraded to free after failed renewal`);
}

async function resetMonthlyCredits() {
  // Free users → 5 credits
  const freeResult = await queryWithRetry(
    `UPDATE credits
     SET credits_remaining = 5,
         credits_used_this_month = 0,
         last_reset_at = NOW(),
         updated_at = NOW()
     WHERE user_id IN (SELECT id FROM users WHERE role = 'free')`
  );
  // PRO users → 31 credits
  const proResult = await queryWithRetry(
    `UPDATE credits
     SET credits_remaining = 31,
         credits_used_this_month = 0,
         last_reset_at = NOW(),
         updated_at = NOW()
     WHERE user_id IN (SELECT id FROM users WHERE role = 'pro')`
  );
  return freeResult.rowCount + proResult.rowCount;
}

async function resetUserMonthlyCredits(userId) {
  const user = await getUserById(userId);
  if (!user) throw new Error('User not found');
  const defaultCredits = user.role === 'pro' ? 31 : 5;
  const result = await queryWithRetry(
    `INSERT INTO credits (user_id, credits_remaining, credits_used_this_month, last_reset_at, updated_at)
     VALUES ($1, $2, 0, NOW(), NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       credits_remaining = $2,
       credits_used_this_month = 0,
       last_reset_at = NOW(),
       updated_at = NOW()
     RETURNING *`,
    [userId, defaultCredits]
  );
  return result.rows[0];
}

async function setUserCredits(userId, creditsRemaining, creditsUsed = null) {
  const user = await getUserById(userId);
  if (!user) throw new Error('User not found');
  const remaining = Math.max(0, parseInt(creditsRemaining, 10) || 0);
  const result = await queryWithRetry(
    `INSERT INTO credits (user_id, credits_remaining, credits_used_this_month, last_reset_at, updated_at)
     VALUES ($1, $2, COALESCE($3, 0), NOW(), NOW())
     ON CONFLICT (user_id) DO UPDATE SET
       credits_remaining = $2,
       credits_used_this_month = CASE WHEN $3::integer IS NOT NULL THEN $3::integer ELSE credits.credits_used_this_month END,
       updated_at = NOW()
     RETURNING *`,
    [userId, remaining, creditsUsed !== null && creditsUsed !== undefined ? parseInt(creditsUsed, 10) : null]
  );
  return result.rows[0];
}

/* Set credits when a user's role changes (e.g. on subscription activation) */
async function setCreditsForRole(userId, role) {
  const limit = role === 'pro' ? 31 : role === 'free' ? 5 : null;
  if (limit === null) return; // unlimited/admin don't use credits
  await queryWithRetry(
    `INSERT INTO credits (user_id, credits_remaining, credits_used_this_month)
     VALUES ($1, $2, 0)
     ON CONFLICT (user_id) DO UPDATE SET
       credits_remaining = GREATEST(EXCLUDED.credits_remaining, 0),
       credits_used_this_month = 0,
       updated_at = NOW()`,
    [userId, limit]
  );
}

function generateCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[Math.floor(Math.random() * chars.length)];
  }
  return code;
}

async function ensureReferralCode(userId) {
  const existing = await queryWithRetry('SELECT referral_code FROM users WHERE id = $1', [userId]);
  if (existing.rows[0]?.referral_code) return existing.rows[0].referral_code;

  let code, attempts = 0;
  while (attempts < 10) {
    code = generateCode();
    try {
      const r = await queryWithRetry(
        'UPDATE users SET referral_code = $1 WHERE id = $2 AND referral_code IS NULL RETURNING referral_code',
        [code, userId]
      );
      if (r.rows[0]) return r.rows[0].referral_code;
    } catch (e) {
      if (e.code !== '23505') throw e;
    }
    attempts++;
  }
  const final = await queryWithRetry('SELECT referral_code FROM users WHERE id = $1', [userId]);
  return final.rows[0]?.referral_code;
}

async function applyReferralCode(newUserId, code) {
  const normalizedCode = code.trim().toUpperCase();

  const alreadyReferred = await queryWithRetry(
    'SELECT referred_by FROM users WHERE id = $1', [newUserId]
  );
  if (alreadyReferred.rows[0]?.referred_by) {
    return { success: false, reason: 'already_referred' };
  }

  const referrer = await queryWithRetry(
    'SELECT id FROM users WHERE referral_code = $1', [normalizedCode]
  );
  if (!referrer.rows[0]) return { success: false, reason: 'invalid_code' };
  const referrerId = referrer.rows[0].id;
  if (referrerId === newUserId) return { success: false, reason: 'self_referral' };

  await queryWithRetry('BEGIN');
  try {
    await queryWithRetry(
      'UPDATE users SET referred_by = $1 WHERE id = $2',
      [normalizedCode, newUserId]
    );
    await queryWithRetry(
      `INSERT INTO referral_uses (referrer_user_id, new_user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [referrerId, newUserId]
    );
    await queryWithRetry(
      `UPDATE credits SET credits_remaining = credits_remaining + 1, updated_at = NOW() WHERE user_id = $1`,
      [newUserId]
    );
    await queryWithRetry(
      `UPDATE credits SET credits_remaining = credits_remaining + 1, updated_at = NOW() WHERE user_id = $1`,
      [referrerId]
    );
    await queryWithRetry('COMMIT');
    return { success: true, referrerId };
  } catch (e) {
    await queryWithRetry('ROLLBACK');
    throw e;
  }
}

async function getReferralStats(userId) {
  const code = await ensureReferralCode(userId);
  const uses = await queryWithRetry(
    'SELECT COUNT(*) as count FROM referral_uses WHERE referrer_user_id = $1',
    [userId]
  );
  return { code, uses: parseInt(uses.rows[0].count, 10) };
}

async function getEmailsForSegment(segment) {
  let where = "u.email IS NOT NULL AND u.email != '' AND u.email_opt_in = TRUE";
  if (segment === 'free')      where += " AND u.role = 'free'";
  else if (segment === 'pro')  where += " AND u.role = 'pro'";
  else if (segment === 'unlimited') where += " AND u.role IN ('unlimited','admin')";
  const result = await queryWithRetry(`SELECT id, email, first_name, last_name, role FROM users u WHERE ${where} ORDER BY created_at DESC`);
  return result.rows;
}

async function getEmailOptIns() {
  const result = await queryWithRetry(`
    SELECT u.id, u.email, u.first_name, u.last_name, u.role, u.email_opt_in, u.created_at
    FROM users u
    WHERE u.email IS NOT NULL AND u.email != '' AND u.email_opt_in = TRUE
    ORDER BY u.created_at DESC
  `);
  return result.rows;
}

async function setEmailOptIn(userId, optIn) {
  const result = await queryWithRetry(
    `UPDATE users SET email_opt_in = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
    [optIn, userId]
  );
  return result.rows[0];
}

async function getAdminStats() {
  const [totals, daily] = await Promise.all([
    queryWithRetry(`
      SELECT
        COUNT(*) FILTER (WHERE TRUE) AS total_users,
        COUNT(*) FILTER (WHERE role = 'free') AS free_users,
        COUNT(*) FILTER (WHERE role IN ('pro','unlimited','admin')) AS paid_users,
        COUNT(*) FILTER (WHERE email_opt_in = TRUE AND email IS NOT NULL AND email != '') AS email_optins
      FROM users
    `),
    queryWithRetry(`
      SELECT
        DATE_TRUNC('day', created_at)::date AS day,
        COUNT(*) AS count
      FROM users
      WHERE created_at >= NOW() - INTERVAL '30 days'
      GROUP BY day
      ORDER BY day ASC
    `)
  ]);
  return {
    totals: totals.rows[0],
    daily: daily.rows,
  };
}

async function logEmailSent(userId, email, template, subject, success = true) {
  try {
    await queryWithRetry(
      `INSERT INTO email_logs (user_id, email, template, subject, success) VALUES ($1, $2, $3, $4, $5)`,
      [userId || null, email, template, subject, success]
    );
  } catch (e) {
    // non-critical
  }
}

module.exports = {
  upsertUser, getUserById, getAllUsers,
  getUserCredits, deductCredit, deductCredits,
  setUserRole, agreeToRights,
  getSubscription, upsertSubscription,
  resetMonthlyCredits, resetUserMonthlyCredits, setUserCredits, setCreditsForRole,
  getExpiredActiveSubscriptions, renewSubscription, downgradeExpiredSubscription,
  ensureReferralCode, applyReferralCode, getReferralStats,
  updateUserProfile, getFeatureFlags, updateFeatureFlag,
  getEmailOptIns, setEmailOptIn, getAdminStats, logEmailSent, getEmailsForSegment,
};
