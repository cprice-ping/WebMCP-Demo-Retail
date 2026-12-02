// Step-up / HITL transaction binding store.
//
// This is the demo's deliberately-custom component. OAuth/CIBA proves that a
// person authenticated — it has no concept of application transactions, and
// binding_message is defined as a display string, not a record. This module
// is the application-layer glue between the two:
//
//   stepUpContexts   — order summaries stashed at an interactive deny,
//                      keyed by a short reference code. The DaVinci flow
//                      fetches the authoritative summary from
//                      GET /api/auth/context/:code (one-shot) so the
//                      approval screen shows server-confirmed data.
//   approvalReceipts — HITL approval evidence: code → { sub, approved_at,
//                      consumed }. Written by the broker when a CIBA poll
//                      succeeds for an approval-intent request; read and
//                      consumed by the checkout retry.
//
// Both maps share one reference-code space (the code IS the pointer that
// travels to the flow / back with the retry). In-memory, single-instance
// demo only. Everything prunes on a 15-minute TTL.

const TTL_MS = 15 * 60 * 1000;

// No 0/O/1/I/L — the code is read off a phone screen.
const CODE_CHARS = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";

export const stepUpContexts = new Map();
export const approvalReceipts = new Map();

function generateCode() {
  let code = "";
  for (let i = 0; i < 6; i++) {
    code += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)];
  }
  // Codes are unique across both maps — one reference, one meaning.
  return stepUpContexts.has(code) || approvalReceipts.has(code)
    ? generateCode()
    : code;
}

function pruneMap(map) {
  const cutoff = Date.now() - TTL_MS;
  for (const [k, v] of map) {
    const ts = v.stashed_at ?? v.approved_at ?? 0;
    if (ts < cutoff) map.delete(k);
  }
}

// ── Order summaries (written by checkout deny, read by the DaVinci flow) ──

export function stashStepUpContext(order) {
  pruneMap(stepUpContexts);
  const code = generateCode();
  stepUpContexts.set(code, { ...order, stashed_at: Date.now() });
  return code;
}

export function takeStepUpContext(code) {
  const ctx = stepUpContexts.get(code);
  if (!ctx) return null;
  stepUpContexts.delete(code); // one-shot — the flow displays it once
  return ctx;
}

// ── Approval receipts (written by the broker on CIBA approval, read and
//    consumed by the checkout retry) ─────────────────────────────────────

export function recordApproval(code, sub) {
  pruneMap(approvalReceipts);
  approvalReceipts.set(code, { sub, approved_at: Date.now(), consumed: false });
}

export function getApproval(code) {
  return approvalReceipts.get(code) ?? null;
}

// Validates in one step: the receipt must exist, be for this subject, and
// be unconsumed. Consumed atomically with validation — the checkout route
// calls this; on a terminal-policy-denied or infra-failure retry, the
// receipt stays burned either way (an approval is single-use by design:
// the human approved ONE attempt, not "retry until PERMIT").
// Returns { ok, reason } for precise errors.
export function consumeApproval(code, sub) {
  const r = approvalReceipts.get(code);
  if (!r) return { ok: false, reason: "unknown_or_expired" };
  if (r.consumed) return { ok: false, reason: "already_used" };
  if (sub && r.sub !== sub) return { ok: false, reason: "subject_mismatch" };
  r.consumed = true;
  return { ok: true, approved_at: r.approved_at };
}
