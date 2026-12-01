import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { config } from "../config";
import { withTx } from "../db";
import { writeAudit } from "../lib/audit";
import { badRequest } from "../lib/errors";
import { parseStripeEvent, verifyStripeSignature } from "../lib/stripeWebhook";
import { switchPlan } from "../repo/billing";

const VALID_PLAN_CODES = new Set(["free", "starter", "growth", "scale", "enterprise"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractMetaString(obj: Record<string, unknown>, key: string): string | null {
  const meta = obj.metadata;
  if (!meta || typeof meta !== "object") return null;
  const val = (meta as Record<string, unknown>)[key];
  return typeof val === "string" && val.trim() ? val.trim() : null;
}

function extractOrgId(obj: Record<string, unknown>): string | null {
  const fromMeta = extractMetaString(obj, "org_id");
  if (fromMeta && UUID_RE.test(fromMeta)) return fromMeta;
  const clientRef = obj.client_reference_id;
  if (typeof clientRef === "string" && UUID_RE.test(clientRef)) return clientRef;
  return null;
}

export async function stripeWebhookRoutes(app: FastifyInstance) {
  // Preserve exact raw bytes for Stripe-Signature HMAC verification.
  app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  app.post("/billing/webhooks/stripe", async (req: FastifyRequest, reply: FastifyReply) => {
    const secret = config.STRIPE_WEBHOOK_SECRET;
    if (!secret) {
      return reply.status(503).send({
        error: {
          code: "webhook_not_configured",
          message: "STRIPE_WEBHOOK_SECRET is not configured",
        },
      });
    }

    const rawBody = req.body;
    if (!Buffer.isBuffer(rawBody) && typeof rawBody !== "string") {
      throw badRequest("invalid_payload", "Expected raw JSON webhook payload");
    }

    const sigHeader = req.headers["stripe-signature"];
    const sig = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;
    if (!verifyStripeSignature(rawBody, sig, secret)) {
      throw badRequest("invalid_signature", "Invalid or expired Stripe-Signature");
    }

    let event;
    try {
      event = parseStripeEvent(rawBody);
    } catch {
      throw badRequest("invalid_payload", "Malformed Stripe event payload");
    }

    const obj = event.data.object;
    const orgId = extractOrgId(obj);

    if (!orgId) {
      // Event is valid and signed, but not scoped to a Harizeon org (e.g. test ping).
      req.log.info({ eventId: event.id, type: event.type }, "stripe webhook ignored (no org_id)");
      return reply.status(200).send({ received: true });
    }

    await withTx(async (client) => {
      switch (event.type) {
        case "checkout.session.completed": {
          const planCode = extractMetaString(obj, "plan_code");
          const subscriptionRef =
            typeof obj.subscription === "string" ? obj.subscription : null;

          if (planCode && VALID_PLAN_CODES.has(planCode)) {
            const switched = await switchPlan(client, orgId, planCode);
            if (subscriptionRef) {
              await client.query(
                `UPDATE subscriptions SET provider = 'stripe', provider_ref = $1, updated_at = now() WHERE id = $2`,
                [subscriptionRef, switched.subscription.id],
              );
            }
          }

          await writeAudit(client, {
            orgId,
            actorType: "system",
            action: "billing.stripe_checkout_completed",
            targetType: "org",
            targetId: orgId,
            metadata: { event_id: event.id, plan_code: planCode, subscription_ref: subscriptionRef },
          });
          break;
        }

        case "customer.subscription.updated": {
          const planCode = extractMetaString(obj, "plan_code");
          const subStatus = typeof obj.status === "string" ? obj.status : "active";
          const subId = typeof obj.id === "string" ? obj.id : null;
          const periodEndSec = typeof obj.current_period_end === "number" ? obj.current_period_end : null;
          const cancelAtEnd = Boolean(obj.cancel_at_period_end);

          if (planCode && VALID_PLAN_CODES.has(planCode)) {
            await switchPlan(client, orgId, planCode);
          }

          const mappedSubStatus =
            subStatus === "past_due" || subStatus === "unpaid"
              ? "past_due"
              : subStatus === "canceled"
                ? "canceled"
                : subStatus === "trialing"
                  ? "trialing"
                  : "active";

          const mappedOrgStatus =
            mappedSubStatus === "past_due"
              ? "past_due"
              : mappedSubStatus === "canceled"
                ? "canceled"
                : "active";

          await client.query(
            `UPDATE orgs SET billing_status = $1, updated_at = now() WHERE id = $2`,
            [mappedOrgStatus, orgId],
          );

          await client.query(
            `UPDATE subscriptions
             SET status = $1,
                 provider = 'stripe',
                 provider_ref = COALESCE($2, provider_ref),
                 current_period_end = COALESCE($3, current_period_end),
                 cancel_at_period_end = $4,
                 updated_at = now()
             WHERE org_id = $5`,
            [
              mappedSubStatus,
              subId,
              periodEndSec ? new Date(periodEndSec * 1000).toISOString() : null,
              cancelAtEnd,
              orgId,
            ],
          );

          await writeAudit(client, {
            orgId,
            actorType: "system",
            action: "billing.stripe_subscription_updated",
            targetType: "org",
            targetId: orgId,
            metadata: { event_id: event.id, status: mappedSubStatus, plan_code: planCode },
          });
          break;
        }

        case "customer.subscription.deleted": {
          await switchPlan(client, orgId, "free");
          await client.query(
            `UPDATE orgs SET billing_status = 'canceled', updated_at = now() WHERE id = $1`,
            [orgId],
          );
          await client.query(
            `UPDATE subscriptions SET status = 'canceled', updated_at = now() WHERE org_id = $1`,
            [orgId],
          );
          await writeAudit(client, {
            orgId,
            actorType: "system",
            action: "billing.stripe_subscription_deleted",
            targetType: "org",
            targetId: orgId,
            metadata: { event_id: event.id },
          });
          break;
        }

        case "invoice.payment_failed": {
          await client.query(
            `UPDATE orgs SET billing_status = 'past_due', updated_at = now() WHERE id = $1`,
            [orgId],
          );
          await client.query(
            `UPDATE subscriptions SET status = 'past_due', updated_at = now() WHERE org_id = $1`,
            [orgId],
          );
          await writeAudit(client, {
            orgId,
            actorType: "system",
            action: "billing.stripe_payment_failed",
            targetType: "org",
            targetId: orgId,
            metadata: { event_id: event.id },
          });
          break;
        }

        case "invoice.paid": {
          await client.query(
            `UPDATE orgs SET billing_status = 'active', updated_at = now() WHERE id = $1`,
            [orgId],
          );
          await writeAudit(client, {
            orgId,
            actorType: "system",
            action: "billing.stripe_invoice_paid",
            targetType: "org",
            targetId: orgId,
            metadata: { event_id: event.id },
          });
          break;
        }

        default:
          req.log.debug({ eventId: event.id, type: event.type }, "stripe webhook unhandled event type");
      }
    }, orgId);

    return reply.status(200).send({ received: true });
  });
}
