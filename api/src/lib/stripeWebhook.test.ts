import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";

process.env.DATABASE_URL ??= "postgresql://test:test@localhost:5432/test";

import { parseStripeEvent, verifyStripeSignature } from "./stripeWebhook";

function signStripePayload(payload: string, secret: string, timestamp: number): string {
  const sig = createHmac("sha256", secret).update(`${timestamp}.${payload}`, "utf8").digest("hex");
  return `t=${timestamp},v1=${sig}`;
}

test("stripeWebhook: accepts valid signature within tolerance", () => {
  const secret = "whsec_test_secret_123";
  const payload = JSON.stringify({ id: "evt_1", type: "checkout.session.completed", data: { object: {} } });
  const now = 1_700_000_000;
  const header = signStripePayload(payload, secret, now - 60);

  assert.equal(verifyStripeSignature(payload, header, secret, now), true);
  assert.equal(verifyStripeSignature(Buffer.from(payload, "utf8"), header, secret, now), true);
});

test("stripeWebhook: rejects expired timestamp, tampered body, or wrong secret", () => {
  const secret = "whsec_test_secret_123";
  const payload = JSON.stringify({ id: "evt_1", type: "invoice.paid", data: { object: {} } });
  const now = 1_700_000_000;

  const expired = signStripePayload(payload, secret, now - 301);
  assert.equal(verifyStripeSignature(payload, expired, secret, now), false);

  const validHeader = signStripePayload(payload, secret, now);
  assert.equal(verifyStripeSignature(payload + " ", validHeader, secret, now), false);
  assert.equal(verifyStripeSignature(payload, validHeader, "whsec_wrong", now), false);
  assert.equal(verifyStripeSignature(payload, undefined, secret, now), false);
});

test("stripeWebhook: supports key rotation with multiple v1 signatures", () => {
  const secret = "whsec_new_secret";
  const payload = '{"id":"evt_2","type":"invoice.paid","data":{"object":{}}}';
  const now = 1_700_000_000;
  const oldSig = createHmac("sha256", "whsec_old_secret").update(`${now}.${payload}`).digest("hex");
  const newSig = createHmac("sha256", secret).update(`${now}.${payload}`).digest("hex");
  const header = `t=${now},v1=${oldSig},v1=${newSig}`;

  assert.equal(verifyStripeSignature(payload, header, secret, now), true);
  const evt = parseStripeEvent(payload);
  assert.equal(evt.id, "evt_2");
});

test("stripeWebhook: POST /v1/billing/webhooks/stripe fails closed when secret unset", async () => {
  const { buildServer } = await import("../server");
  const app = await buildServer();
  const res = await app.inject({
    method: "POST",
    url: "/v1/billing/webhooks/stripe",
    headers: { "content-type": "application/json" },
    payload: '{"id":"evt_3","type":"invoice.paid","data":{"object":{}}}',
  });
  // 503 when STRIPE_WEBHOOK_SECRET is unset (or 400 if configured with invalid sig)
  assert.ok(res.statusCode === 503 || res.statusCode === 400, `unexpected status ${res.statusCode}`);
  await app.close();
});
