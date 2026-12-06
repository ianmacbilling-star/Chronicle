// Stripe provider -- lazy + boot-safe. The 'stripe' package and the STRIPE_*
// env vars may both be absent until billing is set up. Nothing here is required
// at boot, and isConfigured() stays false until BOTH the package and the secret
// key are present, so every caller degrades gracefully (the UI shows a "coming
// soon" and the webhook 503s) until go-live.
//
// We pin the API version to the one the webhook event destination is configured
// for (2026-05-27.dahlia) so the objects we read in API calls match the shape of
// the objects Stripe renders into the webhook payloads.

let _client = null;
let _triedRequire = false;

// Webhook event destination + our API calls share this version. If you change the
// event-destination version in the Stripe dashboard, change it here too.
const STRIPE_API_VERSION = '2026-05-27.dahlia';

// Lazily build the Stripe client. Returns null (never throws) when the package
// isn't installed or the secret key isn't set.
function getClient() {
  if (_client) return _client;
  const key = process.env.STRIPE_SECRET_KEY;
  if (!key) return null;
  if (_triedRequire) return _client; // already tried + failed (package missing)
  _triedRequire = true;
  try {
    const Stripe = require('stripe');
    _client = Stripe(key, { apiVersion: STRIPE_API_VERSION });
    return _client;
  } catch (e) {
    return null;
  }
}

// True only when we can actually talk to Stripe (package + secret key present).
function isConfigured() {
  return !!getClient();
}

function webhookSecret() {
  return process.env.STRIPE_WEBHOOK_SECRET || '';
}

function unconfigured() {
  const e = new Error('billing_unconfigured');
  e.code = 'BILLING_UNCONFIGURED';
  return e;
}

// Build the price_data product reference for one-time (payment-mode) checkouts.
// When the STRIPE_PRODUCT_* env var is set we point the ad-hoc price at that REAL
// Stripe Product, so product-scoped coupons/promo codes can target it (e.g. a code
// valid only on book orders). The amount stays server-computed via unit_amount.
// Falls back to an inline product_data name when the env var is absent, so nothing
// breaks before the Products are configured. Product IDs are account-specific, so the
// value must match whichever Stripe account STRIPE_SECRET_KEY currently points at.
function productRef(envVar, fallbackName) {
  const pid = process.env[envVar];
  return pid ? { product: pid } : { product_data: { name: fallbackName } };
}

// v3.0.945 -- TD-791. WHO IS BUYING, for every one-time (payment-mode) checkout, decided in ONE place.
// With the user's Stripe customer id we pass customer, so every purchase lands on the same customer
// as their subscription and each other. Without one -- ensureStripeCustomer could not produce it --
// we fall back to exactly what v3.0.742 did: customer_creation 'always', so Stripe still makes a REAL
// customer rather than a gcus_ guest (TD-539), and the webhook safety net links it afterwards.
// customer and customer_creation are mutually exclusive in Stripe, and so are customer and
// customer_email, which is why this returns one shape or the other and never a mix.
function buyerRef(opts) {
  if (opts && opts.customerId) return { customer: opts.customerId };
  const ref = { customer_creation: 'always' };
  if (opts && opts.customerEmail) ref.customer_email = opts.customerEmail;
  return ref;
}

// v3.0.946 -- TD-791 / TD-798. AN INVOICE FOR EVERY ONE-TIME PURCHASE, decided in ONE place.
// Ian, 2026-09-17: "I do want it to create an invoice so it can all be viewed in the payment history
// on stripe when someone hits the button." Stripe's customer portal lists INVOICES only. Subscription
// payments already make one; a payment-mode Checkout makes a receipt and no invoice unless asked, so
// packs, passes and books were invisible there. With v3.0.945 putting every purchase on the user's
// one customer, turning invoices on puts EVERYTHING in that one history.
//
// THE COST IS DELIBERATE AND WAS PRICED BEFORE IT WAS BUILT: Stripe charges 0.4% of the sale, capped
// at $2 per invoice, for post-payment invoices on one-time Checkout payments. Subscriptions are
// unaffected -- their invoices are covered by the Billing fee already paid. Ian chose this over
// building our own payment history page (TD-798, parked).
//
// THE WEBHOOK CONSEQUENCE: these invoices fire invoice.paid, the same event that grants a
// subscription's monthly tokens. fulfillSubscriptionInvoice returns at once for an invoice with no
// subscription, so a paid pack cannot be mistaken for a renewal -- and the v3.0.946 guard drives that
// function with a one-time invoice to prove it rather than trusting this comment.
//
// metadata carries the Campaignia user id and what was bought, so any invoice can be traced back from
// the Stripe dashboard. Stripe metadata values must be strings.
function invoiceRef(opts, kind, extraMetadata) {
  const md = Object.assign({}, extraMetadata || {}, { kind: String(kind) });
  if (opts && opts.userId != null) md.user_id = String(opts.userId);
  return { invoice_creation: { enabled: true, invoice_data: { metadata: md } } };
}

// v3.0.945 -- TD-791. Create the one Stripe customer for a Campaignia user. user_id rides in the
// metadata so the customer can always be traced back from the Stripe dashboard.
async function createCustomer(opts) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  const params = { metadata: { user_id: String(opts.userId) } };
  if (opts.email) params.email = opts.email;
  if (opts.name) params.name = opts.name;
  const reqOpts = opts.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : undefined;
  return await stripe.customers.create(params, reqOpts);
}

// v3.0.945 -- TD-791. Does this customer exist, undeleted, in the Stripe account and mode we are
// talking to? THREE ANSWERS, NOT TWO (TD-587): true, false (definitely gone or not ours), and null
// (could not ask). Callers must not treat null as false and mint a duplicate over a network blip.
async function customerExists(customerId) {
  const stripe = getClient();
  if (!stripe || !customerId) return null;
  try {
    const c = await stripe.customers.retrieve(customerId);
    return !!(c && !c.deleted);
  } catch (e) {
    if (e && (e.code === 'resource_missing' || e.statusCode === 404)) return false;
    return null;
  }
}

// v3.2.04 -- TD-939. When a customer confirms a new email, Stripe's copy follows, so its own invoices
// and payment emails go to the new address. The caller treats any throw as non-fatal.
async function updateCustomerEmail(customerId, email) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  if (!customerId || !email) return null;
  return await stripe.customers.update(customerId, { email: email });
}

// Create a hosted Checkout Session for a one-time token-pack purchase. The
// caller redirects the buyer to the returned session.url. Amount + description
// come from the server pack -- never from the client.
// v3.3.57 -- TD-1070. A DISCOUNT CODE TYPED AT SIGN-UP IS APPLIED AT CHECKOUT (Ian: "a normal discount code... used
// at sign up will and should flow through to stripe"). Until now it was only recorded, and the buyer met full price
// with Stripe's own code box. routes/tokens.js decides whether this buyer's sign-up code fits this purchase and passes
// its Stripe promotion code id; here it is applied. Stripe will not take an applied discount and the code box on one
// session, so the box goes when a code is applied. IF STRIPE REFUSES THE CODE (spent, first-purchase-only, wrong
// product), THE CHECKOUT OPENS WITHOUT IT, EXACTLY AS BEFORE -- a code must never stop somebody paying.
// v3.8.83 -- CHECKOUT IN THE BUYER'S BRAND (Ian, 2026-12-06: "brand it by the buyers account"). Every checkout below is
// created through sessionsCreate. It asks which brand the buyer's account belongs to (services/brands.js accountBrand)
// and, for that brand: the card statement ends with the brand (SOITBEGINS* REMEMOIR; payment mode only, Stripe has no
// suffix on a subscription checkout), and on another brand than Campaignia the page carries that brand's name, logo,
// colours and font (branding_settings, API 2025-09-30+), and an item named 'Campaignia ...' is named for the brand.
// Campaignia's page keeps the dashboard's branding. A CHECKOUT MUST NEVER FAIL FOR ITS BRANDING: if Stripe refuses the
// branded session, the plain session (exactly what was sent before v3.8.83) is created instead. A guest (no account)
// gets the plain session.
const CHECKOUT_BRANDS = {
  // v3.8.84 (Ian, 2026-12-06: the new logo on Campaignia's checkout too): name, the white sword-pen wordmark and the red app icon.
  // The dark brown is the one the dashboard already used, set here so the white logo can never land on a light page.
  campaignia: { name: 'Campaignia', suffix: 'CAMPAIGNIA', site: 'https://campaignia.com',
    settings: { display_name: 'Campaignia', background_color: '#3a230f' },
    logo: '/images/Campaignia_Wordmark_White.png', icon: '/images/cmp-icon-v3-512.png' },
  brand2: { name: 'Rememoir', suffix: 'REMEMOIR', site: 'https://rememoir.com',
    settings: { display_name: 'Rememoir', background_color: '#fbf6ef', button_color: '#111111', font_family: 'lora', border_style: 'rounded' },
    logo: '/images/brand/rememoir-checkout-logo.png', icon: '/images/brand/rememoir-checkout-icon.png' }
};
async function checkoutBrand(opts) {
  if (!opts || (opts.userId == null && !opts.brandKey)) return null;
  try {
    const B = require('../brands');
    const k = opts.brandKey || await B.accountBrand(require('../../database/db').getDb, opts.userId);   // v3.8.90: a gift names its site's brand
    if (!CHECKOUT_BRANDS[k]) return null;
    let site = (process.env.APP_URL || 'https://campaignia.com').replace(/\/$/, '');
    try { if (CHECKOUT_BRANDS[k].site && B.isProdHost(new URL(site).hostname)) site = CHECKOUT_BRANDS[k].site; } catch (e) {}
    return Object.assign({ key: k, base: site }, CHECKOUT_BRANDS[k]);
  } catch (e) { console.error('[brand checkout] could not tell the brand:', e && e.message); return null; }
}
function applyBrand(params, b) {
  const p = JSON.parse(JSON.stringify(params));
  if (b.settings) {
    p.branding_settings = Object.assign({}, b.settings, { logo: { type: 'url', url: b.base + b.logo }, icon: { type: 'url', url: b.base + b.icon } });
    const rename = function (s) { return (typeof s === 'string') ? s.replace(/\bCampaignia\b/g, b.name) : s; };
    (p.line_items || []).forEach(function (li) { if (li.price_data && li.price_data.product_data) li.price_data.product_data.name = rename(li.price_data.product_data.name); });
    if (p.payment_intent_data && p.payment_intent_data.description) p.payment_intent_data.description = rename(p.payment_intent_data.description);
  }
  if (p.mode === 'payment' && b.suffix) p.payment_intent_data = Object.assign({}, p.payment_intent_data, { statement_descriptor_suffix: b.suffix });
  return p;
}
async function sessionsCreate(stripe, params, opts) {
  const b = await checkoutBrand(opts);
  if (!b) return await stripe.checkout.sessions.create(params);
  try {
    return await stripe.checkout.sessions.create(applyBrand(params, b));
  } catch (e) {
    console.error('[brand checkout] Stripe refused the ' + b.key + ' branding, opening the plain checkout:', e && e.message);
    return await stripe.checkout.sessions.create(params);
  }
}

async function createWithSignupDiscount(stripe, params, promotionCodeId, opts) {
  if (!promotionCodeId) return await sessionsCreate(stripe, params, opts);
  const withCode = Object.assign({}, params, { discounts: [{ promotion_code: promotionCodeId }] });
  delete withCode.allow_promotion_codes;
  try {
    return await sessionsCreate(stripe, withCode, opts);
  } catch (e) {
    console.error('sign-up discount not applied (' + promotionCodeId + '), checkout opened without it:', e && e.message);
    return await sessionsCreate(stripe, params, opts);
  }
}

async function createCheckoutSession(opts) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  const pack = opts.pack;
  const params = {
    mode: 'payment',
    // v3.0.945 -- TD-791. The buyer (customer, or the TD-539 customer_creation fallback) is added
    // by buyerRef below -- one place for all three one-time checkouts.
    allow_promotion_codes: true,
    line_items: [{
      quantity: 1,
      price_data: Object.assign({
        currency: 'usd',
        unit_amount: pack.price_cents
      }, productRef('STRIPE_PRODUCT_TOKENS', 'Campaignia tokens -- ' + pack.name + ' pack (' + pack.tokens + ' tokens)'))
    }],
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    client_reference_id: String(opts.userId),
    metadata: {
      user_id: String(opts.userId),
      pack_id: pack.id,
      // v3.5.88 -- the frozen quote, as for passes: packs are editable from the dashboard now
      quoted_tokens: String(pack.tokens),
      quoted_price_cents: String(pack.price_cents),
      attributed_campaign_id: opts.attributedCampaignId != null ? String(opts.attributedCampaignId) : ''
    }
  };
  // Prefill the buyer's account email (and set the receipt email) so a browser-cached
  // Stripe Link identity isn't the default. (Link may still be offered by the browser.)
  // v3.0.945 -- TD-791. With a customer id the email comes from that customer instead.
  Object.assign(params, buyerRef(opts), invoiceRef(opts, 'token_pack', { pack_id: String(pack.id) }));   // v3.0.946
  return await createWithSignupDiscount(stripe, params, opts.signupPromotionCodeId, opts);   // v3.3.57 -- TD-1070; v3.8.83 opts for the brand
}

// v3.0.923 -- TD-780 Push 5. A PLATINUM PASS IS A ONE-TIME PAYMENT, so this is the token-pack
// path with a different catalog behind it: mode 'payment', an ad-hoc price whose unit_amount is
// computed on the SERVER, and the real Product attached only when STRIPE_PRODUCT_PASSES is set
// (which is optional, and exists solely so a promo code can be scoped to passes).
//
// THE QUOTE IS FROZEN INTO THE SESSION METADATA. Ian edits pass prices and token counts from the
// dashboard, so the catalog can legitimately change between somebody opening Checkout and paying.
// Stripe already holds the amount they agreed to; stamping the token count beside it means the
// webhook grants WHAT WAS QUOTED rather than whatever the catalog says when it fires.
async function createPassCheckout(opts) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  const pass = opts.pass;
  const params = {
    mode: 'payment',
    // v3.0.945 -- TD-791. Buyer added by buyerRef below.
    allow_promotion_codes: true,
    line_items: [{
      quantity: 1,
      price_data: Object.assign({
        currency: 'usd',
        unit_amount: pass.price_cents
      }, productRef('STRIPE_PRODUCT_PASSES', 'Campaignia -- ' + pass.name + ' (' + pass.tokens + ' tokens)'))
    }],
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    client_reference_id: String(opts.userId),
    metadata: {
      kind: 'pass',
      user_id: String(opts.userId),
      pass_id: pass.id,
      // the frozen quote -- read back by fulfillPassCheckout, never re-derived
      quoted_tokens: String(pass.tokens),
      quoted_price_cents: String(pass.price_cents),
      quoted_months: String(pass.months),
      quoted_tier: String(pass.tier)
    }
  };
  // v3.1.45 -- TD-938. What the buyer chose for their subscription (sub_choice) travels with the
  // payment, so the webhook does what they agreed to on screen. Only string values, as Stripe wants.
  if (opts.extraMetadata) {
    Object.keys(opts.extraMetadata).forEach(function (k) { params.metadata[k] = String(opts.extraMetadata[k]); });
  }
  Object.assign(params, buyerRef(opts), invoiceRef(opts, 'pass', { pass_id: String(pass.id) }));   // v3.0.945 -- TD-791, v3.0.946 invoice
  return await createWithSignupDiscount(stripe, params, opts.signupPromotionCodeId, opts);   // v3.3.57 -- TD-1070; v3.8.83 opts for the brand
}

// v3.0.923 -- TD-780 Push 5. NOT CALLED BY ANYTHING YET, and that is deliberate -- see the note
// on the pass checkout route in routes/tokens.js. cancelSubscription() above ends a subscription
// IMMEDIATELY and would take paid days off somebody who just spent $279; this is the variant that
// lets the period they already bought run out. It is here so the decision is a one-line change
// rather than a new Stripe call written under time pressure.
async function cancelSubscriptionAtPeriodEnd(subId) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return await stripe.subscriptions.update(subId, { cancel_at_period_end: true });
}

// v3.1.46 -- TD-934 step 2. A GIFT PURCHASE. An ordinary one-time payment; everything that makes it a
// gift lives in our gift_certificates row, whose id rides in the metadata. PROMO CODES ARE OFF
// (Ian, 2026-10-01 -- TD-936 for later). The amount is the frozen quote saved on the row, never the
// client's. A signed-in buyer pays as their own Stripe customer; a guest's email is prefilled from
// the gift form, so the receipt and the daily limit both have an address.
// STRIPE_PRODUCT_GIFTS, when set, points the line at its own Product so a future gift promo code can
// target gifts alone without spilling onto passes (TD-936).
// v3.1.62 -- FINDABLE IN STRIPE (Ian, 2026-10-13: "I can't see the Gift Code or the Gift ID... I'm just going
// by email address and time"). Every gift payment carries, as its description (shown in Stripe's payments
// list) and in metadata, the Purchase ID on the buyer's receipt, what it was, who it is for, and -- once it
// exists -- the LAST 4 of the code, which is what a recipient can read out. NEVER the whole code: anyone
// holding it can redeem the gift, and Stripe's description can appear on Stripe's own receipts.
function giftPaymentDescription(g, last4) {
  if (!g) return '';
  const what = g.item_kind === 'pass' ? (g.months + ' months of Gold') : ((g.tokens || 0) + ' tokens');
  const em = String(g.recipient_email || ''); const at = em.lastIndexOf('@');
  const who = g.recipient_name ? String(g.recipient_name) : (at > 0 ? em.charAt(0) + '***' + em.slice(at) : '');
  return 'Campaignia gift GIFT-' + g.id + ' \u00b7 ' + what + (who ? ' \u00b7 for ' + who : '') + (last4 ? ' \u00b7 code ending ' + String(last4).toUpperCase() : '');
}
// After payment, and again whenever a gift gets a new code (a resend): the description and metadata with the
// code's last 4. Stripe merges metadata keys, so kind and gift_id stay. Returns null when Stripe is not set up.
async function labelGiftPayment(paymentIntentId, g, last4) {
  const stripe = getClient();
  if (!stripe || !paymentIntentId || !g) return null;
  const md = { purchase_id: 'GIFT-' + g.id };
  if (last4) md.code_last4 = String(last4).toUpperCase();
  return await stripe.paymentIntents.update(paymentIntentId, { description: giftPaymentDescription(g, last4), metadata: md });
}

async function createGiftCheckout(opts) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  const g = opts.gift;
  const params = {
    mode: 'payment',
    allow_promotion_codes: false,
    line_items: [{
      quantity: 1,
      price_data: Object.assign({ currency: 'usd', unit_amount: g.price_cents },
        productRef('STRIPE_PRODUCT_GIFTS', 'Campaignia gift -- ' + g.item_name))
    }],
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    metadata: {
      kind: 'gift',
      gift_id: String(g.id),
      item_kind: String(g.item_kind),
      item_id: String(g.item_id),
      quoted_price_cents: String(g.price_cents),
      purchase_id: 'GIFT-' + g.id   // v3.1.62
    },
    // v3.1.62 -- the description and purchase_id make the payment findable in Stripe; see giftPaymentDescription.
    payment_intent_data: { description: giftPaymentDescription(g, null), metadata: { kind: 'gift', gift_id: String(g.id), purchase_id: 'GIFT-' + g.id } }
  };
  if (opts.userId != null) { params.client_reference_id = String(opts.userId); params.metadata.user_id = String(opts.userId); }
  Object.assign(params, buyerRef(opts), invoiceRef(opts, 'gift', { gift_id: String(g.id) }));
  return await sessionsCreate(stripe, params, opts);   // v3.8.83
}

// v3.1.46 -- refund a gift in full. Throws on failure, so the caller can put the gift back.
async function refundPaymentIntent(paymentIntentId, reason) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  if (!paymentIntentId) throw new Error('no payment to refund');
  return await stripe.refunds.create({ payment_intent: paymentIntentId, metadata: { reason: String(reason || 'gift voided') } });
}

// v3.1.45 -- TD-938. PAUSE A SUBSCRIPTION'S BILLING UNTIL A PASS ENDS.
// Stripe docs (docs.stripe.com/billing/subscriptions/pause-payment, read 2026-10-01): with
// pause_collection the subscription "remains active", invoices still generate, and with
// behavior 'void' they are voided -- "No record of charges is created for these periods", and
// Stripe sends no upcoming-invoice emails or webhooks for them. resumes_at (Unix seconds) restarts
// collection by itself. Setting it again simply moves the date, which is how a second pass extends it.
async function pauseSubscriptionCollection(subId, resumesAtUnix) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  const t = parseInt(resumesAtUnix, 10);
  if (!(t > Math.floor(Date.now() / 1000))) throw new Error('resumes_at must be in the future');
  return await stripe.subscriptions.update(subId, { pause_collection: { behavior: 'void', resumes_at: t } });
}

// Create a hosted Checkout Session for a recurring tier SUBSCRIPTION. priceId is a
// recurring Stripe Price (resolved from STRIPE_TIER_PRICES). We stamp user_id onto
// both the session metadata AND the resulting subscription's metadata so the
// webhook lifecycle (customer.subscription.*) can always resolve the user, even
// before the customer<->user link is stored. Reuses an existing customer when we
// have one; otherwise Stripe creates one (seeded with the user's email).
async function createSubscriptionCheckout(opts) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  const params = {
    mode: 'subscription',
    line_items: [{ price: opts.priceId, quantity: 1 }],
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    client_reference_id: String(opts.userId),
    metadata: { user_id: String(opts.userId) },
    subscription_data: { metadata: { user_id: String(opts.userId) } },
    allow_promotion_codes: true
  };
  if (opts.customerId) params.customer = opts.customerId;
  else if (opts.customerEmail) params.customer_email = opts.customerEmail;
  return await createWithSignupDiscount(stripe, params, opts.signupPromotionCodeId, opts);   // v3.3.57 -- TD-1070; v3.8.83 opts for the brand
}

// Create a Stripe Billing Portal session -- the hosted, white-labeled page where a
// customer upgrades / downgrades / cancels / updates their card. Requires a saved
// portal configuration in the Stripe dashboard (Settings -> Billing -> Customer
// portal). Whatever the customer does there comes back to us as a
// customer.subscription.* webhook, which is our source of truth.
async function createBillingPortalSession(opts) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return await stripe.billingPortal.sessions.create({
    customer: opts.customerId,
    return_url: opts.returnUrl
  });
}

// Verify + parse a webhook event from the raw request body. Throws if the
// signature can't be verified (caller returns 400).
function constructEvent(rawBody, signature) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return stripe.webhooks.constructEvent(rawBody, signature, webhookSecret());
}

// Resolve a Stripe Price id to one of our tier names (copper/silver/gold/platinum).
// STRIPE_TIER_PRICES is a JSON env like
// {"price_abc":"silver","price_def":"gold","price_ghi":"platinum"}.
// Returns null until configured (or for an unmapped price), so callers no-op safely.
function tierForPrice(priceId) {
  if (!priceId) return null;
  let map = {};
  try { map = JSON.parse(process.env.STRIPE_TIER_PRICES || '{}'); } catch (e) { map = {}; }
  const t = map && map[priceId];
  return (t && typeof t === 'string') ? t : null;
}

// Reverse of tierForPrice: the Price id we should subscribe a user to for a tier.
// Returns the first price mapped to that tier, or null if unmapped.
function priceForTier(tierName) {
  if (!tierName) return null;
  let map = {};
  try { map = JSON.parse(process.env.STRIPE_TIER_PRICES || '{}'); } catch (e) { map = {}; }
  const keys = Object.keys(map);
  for (let i = 0; i < keys.length; i++) {
    if (map[keys[i]] === tierName) return keys[i];
  }
  return null;
}

// Create a hosted Checkout Session for a ONE-TIME payment of an arbitrary
// amount (used by book/print orders). The amount is set by the caller from a
// server-side computed total -- never trusted from the client. metadata is
// echoed back on the webhook so the fulfillment can find the order.
async function createOneTimeCheckout(opts) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  const params = {
    mode: 'payment',
    // v3.0.945 -- TD-791. A book order is a one-time payment like the other two, so its buyer comes
    // from buyerRef too (customer when we have one; the TD-539 customer_creation fallback otherwise).
    allow_promotion_codes: true,
    line_items: [{
      quantity: 1,
      price_data: Object.assign({
        currency: opts.currency || 'usd',
        unit_amount: opts.amountCents
      }, productRef('STRIPE_PRODUCT_PRINT', opts.description || 'Campaignia order'))
    }],
    success_url: opts.successUrl,
    cancel_url: opts.cancelUrl,
    client_reference_id: opts.userId != null ? String(opts.userId) : undefined,
    metadata: opts.metadata || {}
  };
  // v3.0.946 -- the order id rides on the invoice too, so a book's invoice can be matched to po-N.
  const _om = opts.metadata || {};
  Object.assign(params, buyerRef(opts), invoiceRef(opts, 'print_order', _om.order_id != null ? { order_id: String(_om.order_id) } : {}));
  return await sessionsCreate(stripe, params, opts);   // v3.8.83
}

// Best-effort card brand + last4 from a completed payment, for display only
// (order history). Never throws; returns null when unavailable.
async function cardForPayment(paymentIntentId) {
  const stripe = getClient();
  if (!stripe || !paymentIntentId) return null;
  try {
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
    const ch = pi && pi.latest_charge;
    const card = ch && ch.payment_method_details && ch.payment_method_details.card;
    if (card) return { brand: card.brand || null, last4: card.last4 || null };
  } catch (e) {}
  return null;
}

// Immediately cancel a subscription (self-service account suspension). Stripe
// fires customer.subscription.deleted, which our webhook reconciles to copper.
// Throws unconfigured() when billing isn't set up -- the caller treats that as
// non-fatal (nothing to cancel in dev/sandbox-less environments).
async function cancelSubscription(subId) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return await stripe.subscriptions.cancel(subId);
}

// Change an existing subscription to a different tier's price, in place, with
// proration applied to the next invoice (used by the in-app plan-change buttons).
// The customer.subscription.updated webhook then reconciles the user's tier.
async function changeSubscriptionPrice(subId, newPriceId) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  const sub = await stripe.subscriptions.retrieve(subId);
  const item = sub && sub.items && sub.items.data && sub.items.data[0];
  if (!item || !item.id) throw new Error('subscription_item_not_found');
  return await stripe.subscriptions.update(subId, {
    items: [{ id: item.id, price: newPriceId }],
    proration_behavior: 'create_prorations'
  });
}

// Retrieve a subscription (used to check whether it's still live before an
// in-place plan change; a canceled sub can only change its metadata).
async function getSubscription(subId) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return await stripe.subscriptions.retrieve(subId);
}

// Read the human-readable promotion code a customer applied at checkout, from a
// completed Checkout Session. Retrieves the session's discounts if absent, then the
// promotion code object for its `code`. Defensive: any failure returns null so the
// webhook never breaks on a promo read. NOTE: discount field paths are API-version
// sensitive -- verify on the first real redemption.
async function getSessionPromoCode(session) {
  const stripe = getClient();
  if (!stripe || !session) return null;
  try {
    let discounts = session.discounts;
    if (!discounts || !discounts.length) {
      const full = await stripe.checkout.sessions.retrieve(session.id, { expand: ['discounts'] });
      discounts = full && full.discounts;
    }
    if (!discounts || !discounts.length) return null;
    let promoId = null;
    for (let i = 0; i < discounts.length; i++) {
      const pc = discounts[i] && discounts[i].promotion_code;
      if (pc) { promoId = (typeof pc === 'string') ? pc : pc.id; break; }
    }
    if (!promoId) return null;
    const promo = await stripe.promotionCodes.retrieve(promoId);
    return (promo && promo.code) ? String(promo.code) : null;
  } catch (e) {
    return null;
  }
}

// v3.0.947 -- TD-799 stage 1. Promo codes made from the Campaignia admin form. Thin wrappers only;
// every rule lives in services/billing/promoCodes.js. Promotion codes use the current API shape,
// promotion: { type: 'coupon', coupon }, not the older top-level coupon field.
async function createCoupon(params) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return await stripe.coupons.create(params);
}
async function deleteCoupon(couponId) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return await stripe.coupons.del(couponId);
}
async function createPromotionCode(params) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return await stripe.promotionCodes.create(params);
}
async function setPromotionCodeActive(promotionCodeId, active) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return await stripe.promotionCodes.update(promotionCodeId, { active: !!active });
}
// The active promotion code with this exact customer-facing code, or null. Stripe matches case-insensitively.
async function findActivePromotionCode(code) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  const list = await stripe.promotionCodes.list({ code: code, active: true, limit: 1 });
  return (list && list.data && list.data[0]) || null;
}
async function getPrice(priceId) {
  const stripe = getClient();
  if (!stripe) throw unconfigured();
  return await stripe.prices.retrieve(priceId);
}

// v3.1.60 -- TD-934. WHAT STRIPE KNOWS ABOUT A PAYMENT, for the gift dispute race and the dispute alert.
// The payment's own metadata (a gift payment carries kind 'gift' and gift_id), whether its charge is
// disputed or refunded, the payer's email and the description. opts.session also reads the checkout
// session's metadata, which names what was bought for passes, packs and books. NULL ON ANY FAILURE:
// every caller treats null as 'unknown' and changes nothing because of it.
async function paymentDetails(paymentIntentId, opts) {
  const stripe = getClient();
  if (!stripe || !paymentIntentId) return null;
  try {
    const pi = await stripe.paymentIntents.retrieve(paymentIntentId, { expand: ['latest_charge'] });
    const ch = (pi && pi.latest_charge && typeof pi.latest_charge === 'object') ? pi.latest_charge : null;
    let sessionMetadata = null;
    if (opts && opts.session) {
      try {
        const list = await stripe.checkout.sessions.list({ payment_intent: paymentIntentId, limit: 1 });
        const s = list && list.data && list.data[0];
        sessionMetadata = s ? (s.metadata || {}) : null;
      } catch (_) { sessionMetadata = null; }
    }
    return {
      metadata: (pi && pi.metadata) || {},
      sessionMetadata: sessionMetadata,
      disputed: !!(ch && ch.disputed),
      refunded: !!(ch && ch.refunded),
      email: (ch && ch.billing_details && ch.billing_details.email) || (pi && pi.receipt_email) || null,
      description: (pi && pi.description) || null
    };
  } catch (e) {
    return null;
  }
}

module.exports = {
  paymentDetails,   // v3.1.60
  giftPaymentDescription, labelGiftPayment,   // v3.1.62
  createPassCheckout, cancelSubscriptionAtPeriodEnd, pauseSubscriptionCollection, createGiftCheckout, refundPaymentIntent,
  createCoupon, deleteCoupon, createPromotionCode, setPromotionCodeActive, findActivePromotionCode, getPrice,   // v3.0.947 -- TD-799
  createCustomer, customerExists,   // v3.0.945 -- TD-791
  updateCustomerEmail,   // v3.2.04 -- TD-939
  isConfigured,
  cancelSubscription,
  changeSubscriptionPrice,
  getSubscription,
  createCheckoutSession,
  createSubscriptionCheckout,
  createBillingPortalSession,
  constructEvent,
  webhookSecret,
  tierForPrice,
  priceForTier,
  createOneTimeCheckout,
  getSessionPromoCode,
  cardForPayment
};
