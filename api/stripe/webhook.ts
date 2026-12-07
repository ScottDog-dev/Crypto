// Copyright (c) 2025-2026 Scott Thomas Reynolds. All rights reserved.
// Vercel serverless function for Stripe webhooks
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { recordStripeEvent } from '../_lib/billingEvents.js';
import { normalizePaidTier, tierFromSubscription } from '../../shared/stripeTiers.js';

// Disable body parsing to get raw body for Stripe signature verification
export const config = {
  api: {
    bodyParser: false,
  },
};

// Helper to get raw body as buffer
async function getRawBody(req: VercelRequest): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Simple Stripe client using environment variable
async function getStripeClient() {
  const Stripe = (await import('stripe')).default;
  
  const stripeSecretKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeSecretKey) {
    throw new Error('STRIPE_SECRET_KEY not configured');
  }

  return {
    stripe: new Stripe(stripeSecretKey, {
      apiVersion: '2023-10-16',
    }),
    webhookSecret: process.env.STRIPE_WEBHOOK_SECRET || null,
  };
}

// Database connection for Vercel
async function getDb() {
  const pg = await import('pg');
  const Pool = pg.default?.Pool || pg.Pool;
  const pool = new (Pool as any)({ connectionString: process.env.DATABASE_URL });
  return pool;
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  try {
    const { stripe, webhookSecret } = await getStripeClient();
    const pool = await getDb();

    // Get raw body for signature verification
    const rawBody = await getRawBody(req);
    const signature = req.headers['stripe-signature'];
    
    let event;
    
    if (webhookSecret && signature) {
      try {
        event = stripe.webhooks.constructEvent(
          rawBody,
          signature as string,
          webhookSecret
        );
      } catch (err: any) {
        console.error('Webhook signature verification failed:', err.message);
        await pool.end();
        return res.status(400).json({ error: 'Webhook signature verification failed' });
      }
    } else {
      // In development, parse body directly
      event = JSON.parse(rawBody.toString());
    }

    console.log(`📩 Stripe webhook: ${event.type}`);

    // Handle different event types
    switch (event.type) {
      case 'checkout.session.completed': {
        const session = event.data.object;
        const userId = session.metadata?.userId;
        const type = session.metadata?.type;
        // Normalise ('core' → 'intermediate'); unknown/free values are ignored.
        const tier = normalizePaidTier(session.metadata?.tier);
        const subscriptionId = session.subscription;

        if (!userId) {
          console.log('⚠️ No userId in session metadata');
          break;
        }

        if (type === 'base_tier' && tier) {
          // Ensure crypto_users row exists first
          await pool.query(
            `INSERT INTO crypto_users (id, email) VALUES ($1, $2)
             ON CONFLICT (id) DO NOTHING`,
            [userId, session.customer_email || `${userId}@stripe.checkout`]
          );
          
          // Upsert subscription - create if not exists, update if exists
          await pool.query(
            `INSERT INTO crypto_subscriptions (user_id, tier, stripe_subscription_id, subscription_status)
             VALUES ($1, $2, $3, 'active')
             ON CONFLICT (user_id) DO UPDATE SET
               tier = $2,
               stripe_subscription_id = $3,
               subscription_status = 'active',
               updated_at = NOW()`,
            [userId, tier, subscriptionId]
          );
          console.log(`✅ Updated user ${userId} to tier: ${tier}`);
        }
        break;
      }

      case 'customer.subscription.updated': {
        const subscription = event.data.object;
        let userId = subscription.metadata?.userId;
        const customerId = subscription.customer;

        // If no userId in subscription metadata, look up by stripe_subscription_id
        if (!userId && subscription.id) {
          const lookup = await pool.query(
            `SELECT user_id FROM crypto_subscriptions WHERE stripe_subscription_id = $1`,
            [subscription.id]
          );
          if (lookup.rows.length > 0) {
            userId = lookup.rows[0].user_id;
          }
        }

        if (!userId) {
          console.log('⚠️ No userId found for subscription update, customer:', customerId);
          break;
        }

        // Pinned price id (STRIPE_PRICE_*) wins, then price/product metadata,
        // then product name (current + legacy), then subscription metadata.
        const tier = tierFromSubscription(subscription);

        await pool.query(
          `UPDATE crypto_subscriptions 
           SET tier = COALESCE($1, tier), 
               subscription_status = $2,
               updated_at = NOW()
           WHERE user_id = $3`,
          [
            tier || null,
            subscription.status,
            userId
          ]
        );
        console.log(`✅ Updated subscription for user ${userId}, status: ${subscription.status}`);
        break;
      }

      case 'customer.subscription.deleted': {
        const subscription = event.data.object;
        const userId = subscription.metadata?.userId;

        if (!userId) break;

        // Reset to free tier
        await pool.query(
          `UPDATE crypto_subscriptions 
           SET tier = 'free',
               stripe_subscription_id = NULL,
               subscription_status = 'canceled', updated_at = NOW()
           WHERE user_id = $1`,
          [userId]
        );
        console.log(`⚠️ Subscription canceled for user ${userId}`);
        break;
      }

      case 'invoice.payment_failed': {
        const invoice = event.data.object;
        const customerId = invoice.customer;

        // Find user by customer ID and mark as past_due
        await pool.query(
          `UPDATE crypto_subscriptions cs
           SET subscription_status = 'past_due', updated_at = NOW()
           FROM crypto_users cu
           WHERE cu.id = cs.user_id AND cu.stripe_customer_id = $1`,
          [customerId]
        );
        console.log(`⚠️ Payment failed for customer ${customerId}`);
        break;
      }
    }

    // Admin analytics: append to billing_events (deduped on event id). Never throws.
    await recordStripeEvent(pool, event);

    await pool.end();
    return res.json({ received: true });

  } catch (error: any) {
    console.error('Webhook error:', error);
    return res.status(500).json({ error: error.message });
  }
}
