// Nightly reconciliation of external subscription status (Lemon Squeezy) with local DB
// This script runs as a background job (cron) and logs any mismatches to `subscription_events`.

const { getSubscription, upsertSubscription, setCreditsForRole } = require('../storage');
const { queryWithRetry } = require('../dbHelpers');

const getApiKey = () => process.env.LEMONSQUEEZY_API_KEY || null;
const getStoreId = () => process.env.LEMONSQUEEZY_STORE_ID || null;

async function fetchAllSubscriptions(apiKey) {
  const all = [];
  let page = 1;
  while (true) {
    const res = await fetch(`https://api.lemonsqueezy.com/v1/subscriptions?store_id=${encodeURIComponent(getStoreId())}&page[number]=${page}`, {
      headers: {
        Accept: 'application/vnd.api+json',
        Authorization: `Bearer ${apiKey}`,
      },
    });
    if (!res.ok) break;
    const json = await res.json();
    const data = json?.data || [];
    all.push(...data);
    if (!json?.links?.next) break;
    page++;
  }
  return all;
}

async function logEvent(userId, type, details) {
  try {
    await queryWithRetry(
      `INSERT INTO subscription_events (user_id, event_type, details) VALUES ($1, $2, $3)`,
      [userId, type, JSON.stringify(details)]
    );
  } catch (e) {
    console.error('Failed to log subscription event (reconcile):', e.message);
  }
}

async function reconcile() {
  const apiKey = getApiKey();
  const storeId = getStoreId();
  if (!apiKey || !storeId) {
    console.warn('Lemon Squeezy not configured – skipping reconciliation');
    return;
  }
  console.log('[reconcile] Starting subscription reconciliation');

  const remoteSubs = await fetchAllSubscriptions(apiKey);
  for (const remote of remoteSubs) {
    const userId = remote?.attributes?.custom?.user_id;
    const providerSubId = remote?.id; // Lemon Squeezy subscription ID
    const status = remote?.attributes?.status || 'inactive';
    const currentPeriodEnd = remote?.attributes?.renews_at ? new Date(remote.attributes.renews_at) : null;
    const plan = remote?.attributes?.variant?.attributes?.name?.includes('Unlimited') ? 'unlimited' : 'pro';
    const isAnnual = remote?.attributes?.variant?.attributes?.interval === 'yearly';

    if (!userId) continue; // cannot map without our user_id

    const local = await getSubscription(userId);
    // If local record missing or status differs, update it
    if (!local || local.provider_subscription_id !== `ls_${providerSubId}` || local.status !== status) {
      await upsertSubscription({
        userId,
        providerCustomerId: remote?.attributes?.customer_id || null,
        providerSubscriptionId: `ls_${providerSubId}`,
        status,
        currentPeriodEnd,
        recurrencePaymentId: local?.recurrence_payment_id,
        plan,
        isAnnual,
      });
      // Adjust credits based on new status
      if (status === 'active') {
        await setCreditsForRole(userId, plan);
      } else if (status === 'cancelled' || status === 'past_due') {
        await setCreditsForRole(userId, 'free');
      }
      await logEvent(userId, 'reconciliation_update', { remoteStatus: status, providerSubId, plan, isAnnual });
    }
  }

  console.log('[reconcile] Completed reconciliation, processed', remoteSubs.length, 'subscriptions');
}

module.exports = { reconcile };
