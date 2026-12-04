// POST /api/checkout
//
// Full server-side trust chain:
//   1. Extract Bearer token from Authorization header
//   2. Validate AT signature + exp via JWKS (server-side — not just payload-decode)
//   3. Request a PingOne Authorize decision, forwarding user + order context
//   4. PERMIT  → generate order record, return receipt
//      DENY    → 403 with decision detail so the agent can explain why

import { Router } from "express";
import { randomUUID } from "crypto";
import { validateAccessToken } from "../lib/token.js";
import { requestDecision, agentIdentityParameters } from "../lib/pingone-az.js";
import { stashStepUpContext, consumeApproval } from "../lib/stepup-store.js";

const router = Router();

function maskSubject(sub) {
  if (!sub || typeof sub !== "string") return "(unknown)";
  return `${sub.slice(0, 8)}…(${sub.length})`;
}

function normalizeCheckoutRequest(body = {}) {
  const { items, total, otpCode, deviceAuthenticationId, verifyTransactionId, signalsPayload, approvalCode } = body ?? {};

  if (!Array.isArray(items) || items.length === 0 || items.length > 100) {
    return { error: "Cart is empty or items is invalid (1-100 items required)." };
  }

  const normalizedItems = [];
  for (const item of items) {
    if (!item || typeof item !== "object") {
      return { error: "Each item must be an object." };
    }
    const qty = Number(item.quantity ?? 0);
    const lineTotal = Number(item.line_total ?? 0);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(lineTotal) || lineTotal < 0) {
      return { error: "Each item must include valid quantity and line_total values." };
    }
    normalizedItems.push(item);
  }

  const computedTotal = normalizedItems.reduce((sum, i) => sum + Number(i.line_total ?? 0), 0);
  const finalTotal = total === undefined ? computedTotal : Number(total);
  if (!Number.isFinite(finalTotal) || finalTotal <= 0 || finalTotal > 1_000_000) {
    return { error: "Total must be a positive number less than 1,000,000." };
  }

  const cleanOtp = otpCode == null ? undefined : String(otpCode).trim();
  if (cleanOtp !== undefined && !/^\d{4,8}$/.test(cleanOtp)) {
    return { error: "OTP code must be 4-8 digits." };
  }

  const cleanDeviceAuthId = deviceAuthenticationId == null ? undefined : String(deviceAuthenticationId).trim();
  if (cleanDeviceAuthId !== undefined && cleanDeviceAuthId.length > 128) {
    return { error: "deviceAuthenticationId is too long." };
  }

  const cleanVerifyTxId = verifyTransactionId == null ? undefined : String(verifyTransactionId).trim();
  if (cleanVerifyTxId !== undefined && cleanVerifyTxId.length > 128) {
    return { error: "verifyTransactionId is too long." };
  }

  // HITL approval receipt — the reference code the agent got from the
  // approval ceremony (via auth_status) and passes back on the retry.
  const cleanApprovalCode = approvalCode == null ? undefined : String(approvalCode).trim().toUpperCase();
  if (cleanApprovalCode !== undefined && !/^[A-Z0-9]{4,8}$/.test(cleanApprovalCode)) {
    return { error: "approvalCode must be 4-8 alphanumeric characters." };
  }

  // signalsPayload is the PingOne Protect getData() string — can be large.
  // Truncate rather than reject so a slightly oversized payload doesn't
  // block checkout; P1AZ will still evaluate with whatever it receives.
  const cleanSignals = signalsPayload == null
    ? undefined
    : String(signalsPayload).slice(0, 100_000);

  return {
    items: normalizedItems,
    total: finalTotal,
    otpCode: cleanOtp,
    deviceAuthenticationId: cleanDeviceAuthId,
    verifyTransactionId: cleanVerifyTxId,
    signalsPayload: cleanSignals,
    approvalCode: cleanApprovalCode,
  };
}

router.post("/", async (req, res) => {
  // ── 1. Bearer token ────────────────────────────────────────
  const authHeader = req.headers.authorization ?? "";
  if (!authHeader.startsWith("Bearer ")) {
    return res.status(401).json({
      error: "Missing or malformed Authorization header.",
      detail: "Expected: Authorization: Bearer <access_token>",
    });
  }
  const rawToken = authHeader.slice(7);

  // ── 2. AT validation (full JWKS signature check) ───────────
  let claims;
  try {
    claims = await validateAccessToken(rawToken);
  } catch (err) {
    console.warn(`[checkout] Token validation failed: ${err.message}`);
    return res.status(401).json({
      error:  "Access token is invalid.",
      detail: err.message,
      note:   "The server validates the JWT signature using PingOne's JWKS. " +
              "The browser can only read the payload — this check requires a key.",
    });
  }

  console.log(
    `[checkout] AT valid — sub: ${maskSubject(claims.sub)}, ` +
    `client_id: ${claims.client_id ?? claims.azp ?? "(none)"}, ` +
    `scope: ${claims.scope ?? "(none)"}`
  );

  // ── 3. Request body ─────────────────────────────────────────
  const normalized = normalizeCheckoutRequest(req.body);
  if (normalized.error) {
    return res.status(400).json({ error: normalized.error });
  }
  const { items, total, otpCode, deviceAuthenticationId, verifyTransactionId, signalsPayload, approvalCode } = normalized;

  // ── 4a. HITL approval receipt validation ────────────────────
  // The approval ceremony (CIBA under the approval client) recorded
  // { code → sub } in the broker. Validate and consume the receipt BEFORE
  // the policy decision: a denied/expired/unknown code fails terminally; a
  // valid one is forwarded to P1AZ as evidence (Request.hitlApproved) so
  // the policy still owns the decision. One-shot — replay fails here.
  let hitlApproved = false;
  let approvedSummary = null;
  if (approvalCode) {
    const verdict = consumeApproval(approvalCode, claims.sub);
    if (!verdict.ok) {
      console.warn(`[checkout] HITL approval rejected — code: ${approvalCode}, sub: ${maskSubject(claims.sub)}, reason: ${verdict.reason}`);
      return res.status(403).json({
        error: "HITL approval not granted for this transaction.",
        detail:
          verdict.reason === "already_used" ? "This approval receipt has already been used — start a new approval."
          : verdict.reason === "subject_mismatch" ? "The approval was granted to a different user."
          : "Unknown or expired approval reference — start a new approval.",
        reason: verdict.reason,
        decision: "terminal",
      });
    }
    hitlApproved = true;
    approvedSummary = verdict.summary; // order snapshot taken at ceremony start
    console.log(`[checkout] HITL approval receipt consumed — code: ${approvalCode}, sub: ${maskSubject(claims.sub)}${approvedSummary ? `, approved total: ${approvedSummary.order_total}` : ", no summary"}`);
  }

  // ── 4. PingOne Authorize decision ───────────────────────────
  // `userContext` carries user identity (handled by requestDecision via claims.sub).
  // `parameters` carries domain context the policy needs to evaluate this action.
  // Key names must match the attribute names defined in your P1AZ policy.
  // All parameters are prefixed "WebMCP." — this is the P1AZ Trust Framework
  // namespace folder for this demo, keeping it separate from other policies.
  // Dots within names are avoided (P1AZ treats them as sub-folder paths);
  // camelCase is used within the WebMCP. namespace instead.
  //
  // PingOne Protect context lives under Request.Protect.:
  //   ipAddress     — client IP from X-Forwarded-For or req.ip
  //   userAgent     — browser User-Agent
  //   signalsPayload — getData() string from the Protect SDK
  // Note: userId is redundant here — userContext.user.id already carries the sub claim.
  const clientIp = (req.headers["x-forwarded-for"] ?? "").split(",")[0].trim()
                || req.ip
                || "";
  const userAgent = req.headers["user-agent"] ?? "";

  const azParameters = {
    ...agentIdentityParameters(claims),   // Request.clientId, Request.scope
    "Request.orderTotal":                  String(total ?? 0),
    "Request.orderItemCount":              String(items.length),
    // Session timing — lets policy condition on consent/step-up freshness.
    // auth_time: when the user last authenticated (fresh after an OOB
    // step-up round-trip); iat: when this token was issued.
    ...(claims.auth_time && { "Request.authTime":            String(claims.auth_time) }),
    ...(claims.iat       && { "Request.tokenIssuedAt":       String(claims.iat) }),
    // PingOne Protect context
    "Request.Protect.ipAddress":           clientIp,
    "Request.Protect.userAgent":           userAgent,
    ...(signalsPayload && { "Request.Protect.signalsPayload": signalsPayload }),
    // Second-pass MFA verification — present only when the user supplied an OTP
    ...(otpCode               && { "Request.otpCode":               otpCode }),
    ...(deviceAuthenticationId && { "Request.deviceAuthenticationId": deviceAuthenticationId }),
    ...(verifyTransactionId    && { "Request.verifyTransactionId":    verifyTransactionId }),
    // HITL approval evidence — "true" only when a valid, unconsumed approval
    // receipt was validated above. The policy decides whether that suffices.
    ...(hitlApproved && { "Request.hitlApproved": "true" }),
    // Content binding — the two sides of the comparison, handed to the
    // policy so IT owns the match (P1AZ does better validation as part of
    // transaction decisioning, rather than the RP asserting a boolean):
    //   Request.approvalCode        — the pointer to the approved transaction
    //   Request.approvedOrderTotal  — what the human saw at ceremony time
    //   Request.approvedOrderItems  — item count the human approved
    // versus Request.orderTotal / Request.orderItemCount — the live retry.
    // Policy rule shape (second pass): hitlApproved == "true" AND
    // approvedOrderTotal == orderTotal AND approvedOrderItems == orderItemCount
    // → PERMIT; mismatch → DENY (the receipt is already consumed, so the
    // retry terminates — the agent must run a fresh ceremony on the new cart).
    ...(hitlApproved && approvedSummary && {
      "Request.approvalCode":       String(approvalCode),
      "Request.approvedOrderTotal": String(approvedSummary.order_total ?? ""),
      "Request.approvedOrderItems": String(approvedSummary.item_count ?? ""),
    }),
  };

  let decision;
  try {
    decision = await requestDecision(claims, azParameters);
  } catch (err) {
    console.error(`[checkout] Decision endpoint error: ${err.message}`);
    return res.status(502).json({
      error:  "Could not reach the policy decision endpoint.",
      detail: err.message,
    });
  }

  if (decision.decision !== "PERMIT") {
    const statements = decision.statements ?? [];

    // ── Interactive DENY: policy returned actionable statements ─────
    // The statement `code` is the contract between the policy author and this
    // application. The server's job here is only to:
    //   1. Decide which statements are actionable (see hasPayload below)
    //   2. Parse JSON-string payloads into objects (they arrive serialised)
    //   3. Forward them to the client as-is (202 so the HTTP client doesn't throw)
    //
    // hasPayload: P1AZ emits statements with payload "" when the policy
    // author didn't fill the payload field — those are still intentional
    // interactive statements (e.g. hitl-required authored with no payload),
    // not plain denials. The structural rule: payload PRESENT in any form
    // (object, non-empty string, boolean) = interactive; undefined/null/"" =
    // plain DENY. The client owns dispatch — if a new statement code appears,
    // add a handler there; no server change needed.
    const hasPayload = (p) =>
      p !== undefined && p !== null && p !== "" && p !== false;

    const interactive = statements
      .filter(s => hasPayload(s.payload))
      .map(s => {
        let payload = s.payload;
        try {
          payload = typeof s.payload === "string" ? JSON.parse(s.payload) : s.payload;
        } catch { /* not valid JSON — forward raw string */ }
        return { code: s.code, name: s.name, payload };
      });

    if (interactive.length > 0) {
      console.log(
        `[checkout] DENY with interactive statements — ` +
        `sub: ${maskSubject(claims.sub)}, codes: ${interactive.map(s => s.code).join(", ")}`
      );

      // Stash the authoritative order summary under a short reference code.
      // The client passes only the code to the verification flow (request
      // object / binding_message); the flow fetches the real summary from
      // the context endpoint, so displayed details are server-confirmed.
      const stepUpCode = stashStepUpContext({
        order_items: items.map(i => ({ name: i.name ?? i.product_id, quantity: i.quantity, line_total: i.line_total })),
        order_total: total ?? items.reduce((sum, i) => sum + (i.line_total ?? 0), 0),
        item_count:  items.reduce((n, i) => n + (i.quantity ?? 0), 0),
        user_sub:    claims.sub,
        client_id:   claims.client_id ?? claims.azp ?? null,
      });

      return res.status(202).json({ denied: true, step_up_code: stepUpCode, statements: interactive });
    }

    // ── Hard DENY: no client-actionable statements ───────────────
    const isDeny          = decision.decision === "DENY";
    const isIndeterminate = decision.decision === "INDETERMINATE";
    console.warn(`[checkout] Not permitted — sub: ${maskSubject(claims.sub)}, decision: ${decision.decision}`);
    return res.status(403).json({
      error:    isDeny          ? "Checkout denied by policy."
              : isIndeterminate ? "No policy matched this request — checkout cannot proceed."
              :                   `Checkout not permitted (decision: ${decision.decision}).`,
      decision: decision.decision,
      user:     { sub: claims.sub, client_id: claims.client_id ?? claims.azp },
    });
  }

  // ── 5. Process order ────────────────────────────────────────
  const order = {
    order_id:  `ORD-${Date.now()}-${randomUUID().split("-")[0]}`,
    items,
    total:     total ?? items.reduce((sum, i) => sum + (i.line_total ?? 0), 0),
    user:      {
      sub:       claims.sub,
      client_id: claims.client_id ?? claims.azp ?? null,
    },
    decision: {
      result:  decision.decision,
      source:  decision.source ?? "pingone-authorize",
    },
  };

  console.log(`[checkout] Order created: ${order.order_id} — $${order.total}`);
  return res.json({ success: true, order });
});

export default router;
