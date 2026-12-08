// ============================================================
// ShopMCP — WebMCP Retail Demo
// Demonstrates: session + client_id as sufficient agent identity
// ============================================================

"use strict";

// Stable identifier for this site. Reserved for future use (e.g. namespacing
// in multi-site agent registries).
const SITE_LABEL = "accessories";

// ------------------------------------------------------------
// Product catalog — populated from api/products.json via view_products tool.
// Do not add products here; api/products.json is the source of truth.
// ------------------------------------------------------------
const PRODUCTS = [];

// ------------------------------------------------------------
// In-memory cart state
// ------------------------------------------------------------
let cart = {}; // { productId: quantity }

// ============================================================
// PingOne Protect (Signals) SDK
// SDK is loaded from CDN via a <script defer> tag in index.html.
// initProtectSDK() — called once from mountApp(); fires-and-forgets.
// getProtectSignals() — called at checkout tool invocation; returns
//   the payload string for P1AZ, or null on failure/timeout.
// ============================================================

let protectSdkReady  = false;
let protectSdkFailed = false;

function initProtectSDK() {
  const doInit = () => {
    if (!window._pingOneSignals) {
      protectSdkFailed = true;
      logToolEvent("[protect] _pingOneSignals not on window after ready event", "warn");
      return;
    }
    window._pingOneSignals.init({
      behavioralDataCollection:      true,
      universalDeviceIdentification: true,
    }).then(() => {
      protectSdkReady = true;
      logToolEvent("[protect] PingOne Protect SDK initialized — signals active", "info");
    }).catch(err => {
      protectSdkFailed = true;
      logToolEvent(`[protect] SDK init() failed: ${err?.message ?? err}`, "warn");
    });
  };

  // The SDK sets window._pingOneSignalsReady = true and dispatches
  // PingOneSignalsReadyEvent when it is ready to be initialised.
  if (window._pingOneSignalsReady) {
    doInit();
  } else {
    document.addEventListener("PingOneSignalsReadyEvent", doInit, { once: true });
  }
}

async function getProtectSignals(timeoutMs = 5000) {
  if (!protectSdkReady) {
    logToolEvent(
      protectSdkFailed
        ? "[protect] SDK failed to init — checkout will proceed without signals"
        : "[protect] SDK not yet ready — checkout will proceed without signals",
      "warn"
    );
    return null;
  }
  try {
    const payload = await Promise.race([
      window._pingOneSignals.getData(),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("getData() timed out")), timeoutMs)
      ),
    ]);
    logToolEvent(`[protect] getData() returned ${payload?.length ?? 0}-char signals payload`, "info");
    return payload ?? null;
  } catch (err) {
    logToolEvent(`[protect] getData() error: ${err?.message ?? err} — proceeding without signals`, "warn");
    return null;
  }
}

// ------------------------------------------------------------
// Verify modal helpers
// openVerifyModal: shows the modal and returns a view-handle.
// Wire cancel BEFORE calling this so the handler is set once.
// ------------------------------------------------------------

function openVerifyModal({ hint, qrUrl, webVerificationCode }) {
  const modal    = document.getElementById("modal-verify");
  const hintEl   = document.getElementById("verify-hint");
  const qrImg    = document.getElementById("verify-qr-img");
  const statusEl = document.getElementById("verify-status");
  const codeWrap = document.getElementById("verify-code-wrap");
  const codeEl   = document.getElementById("verify-code");

  if (hintEl)   hintEl.textContent = hint ?? "Scan the QR code to verify this transaction.";
  if (qrImg)  { qrImg.src = qrUrl || ""; qrImg.alt = "Transaction verification QR code"; }
  if (statusEl) statusEl.textContent = "Waiting for verification… polling every 4 seconds.";

  if (codeWrap && codeEl) {
    if (webVerificationCode) {
      codeEl.textContent = webVerificationCode;
      codeWrap.classList.remove("hidden");
    } else {
      codeWrap.classList.add("hidden");
    }
  }

  modal.classList.remove("hidden");

  return {
    close() {
      modal.classList.add("hidden");
      if (statusEl) statusEl.textContent = "";
      if (qrImg)  { qrImg.removeAttribute("src"); qrImg.alt = ""; }
      if (codeWrap) codeWrap.classList.add("hidden");
      if (codeEl)   codeEl.textContent = "";
    },
    setStatus(msg) {
      const el = document.getElementById("verify-status");
      if (el) el.textContent = msg;
    },
    setHint(msg) {
      const el = document.getElementById("verify-hint");
      if (el) el.textContent = msg;
    },
  };
}

// runVerifyChallenge: single entry-point for the full verify flow.
// Opens the modal, starts polling, resolves when approved or cancelled.
// This is safe to await inside a WebMCP elicitation Promise — the polling
// loop runs asynchronously and the modal stays open while it waits.
async function runVerifyChallenge({ hint, qrUrl, webVerificationCode, requestBody }) {
  return new Promise((resolve) => {
    let done = false;

    // Wire cancel first, before opening the modal, so we replace
    // the button exactly once and always have the right handler.
    const cancelBtn   = document.getElementById("verify-cancel");
    const cancelClone = cancelBtn.cloneNode(true);
    cancelBtn.replaceWith(cancelClone);
    cancelClone.addEventListener("click", () => {
      if (done) return;
      done = true;
      view.close();
      resolve({ cancelled: true, reason: "User cancelled verify transaction flow" });
    }, { once: true });

    const view = openVerifyModal({ hint, qrUrl, webVerificationCode });

    // Polling loop — runs in the background while modal is open.
    (async () => {
      const started    = Date.now();
      const maxMs      = 120_000;
      const intervalMs = 4_000;

      while (Date.now() - started < maxMs) {
        if (done) return;
        await new Promise(r => setTimeout(r, intervalMs));
        if (done) return;

        const elapsed = Math.floor((Date.now() - started) / 1000);
        view.setStatus(`Waiting for verification… ${elapsed}s elapsed (polling every 4s)`);

        let resp;
        try {
          resp = await apiRequest("POST", "/checkout", {
            body: requestBody,
            requiresAuth: true,
          });
        } catch (err) {
          if (done) return;
          done = true;
          view.close();
          resolve({ error: err.message });
          return;
        }

        if (resp?.success && resp?.order) {
          if (done) return;
          done = true;
          view.setStatus("Verification complete. Finalising checkout…");
          view.close();
          resolve(resp);
          return;
        }

        // Still pending — loop again
        logToolEvent(`[verify] poll ${elapsed}s — still pending`);
      }

      // Timed out
      if (!done) {
        done = true;
        view.close();
        resolve({ error: "Verification timed out after 120 seconds. Please try checkout again." });
      }
    })();
  });
}

// ------------------------------------------------------------
// Auth state
// ------------------------------------------------------------
let idTokenClaims = null;
let idTokenRaw = null;

// ============================================================
// OIDC helpers (PKCE, implicit-style ID token for demo)
// ============================================================

function randomBase64url(len) {
  const buf = new Uint8Array(len);
  crypto.getRandomValues(buf);
  return btoa(String.fromCharCode(...buf))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

async function sha256Base64url(plain) {
  const enc = new TextEncoder().encode(plain);
  const hash = await crypto.subtle.digest("SHA-256", enc);
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function parseJwt(token) {
  try {
    const [, payload] = token.split(".");
    const json = atob(payload.replace(/-/g, "+").replace(/_/g, "/"));
    return JSON.parse(json);
  } catch {
    return null;
  }
}

// Build the PKCE authorization URL and redirect
async function startLogin() {
  const verifier = randomBase64url(64);
  const challenge = await sha256Base64url(verifier);

  sessionStorage.setItem("pkce_verifier", verifier);
  sessionStorage.setItem("oauth_state", randomBase64url(16));
  sessionStorage.setItem("oauth_client_id", CONFIG.PINGONE_CLIENT_ID);

  const params = new URLSearchParams({
    response_type: "code",
    client_id: CONFIG.PINGONE_CLIENT_ID,
    redirect_uri: CONFIG.PINGONE_REDIRECT_URI,
    scope: CONFIG.PINGONE_SCOPES,
    state: sessionStorage.getItem("oauth_state"),
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce: randomBase64url(16),
  });

  window.location.href = `${CONFIG.PINGONE_AS_BASE}/authorize?${params}`;
}

// ── Agent-initiated login (WebMCP login tool) ─────────────────────────
// Same OIDC authorization request as startLogin(), navigated in-tab.
// Flow routing is handled PingOne-side: the dedicated agentic client's
// sign-on policy maps to the OOB flow policy, so authorizing against that
// client lands in the right flow with no acr_values plumbing.
// login_hint pre-fills the identity the agent collected from the user.
async function buildAuthorizeUrl({ loginHint, verifier, state, nonce, clientId, extraParams = {} }) {
  const challenge = await sha256Base64url(verifier);

  const params = new URLSearchParams({
    response_type: "code",
    client_id: clientId ?? CONFIG.PINGONE_CLIENT_ID,
    redirect_uri: CONFIG.PINGONE_REDIRECT_URI,
    scope: CONFIG.PINGONE_SCOPES,
    state,
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce,
  });

  // DaVinci reads this as global.parameters.authorizationRequest.login_hint —
  // the flow uses it to address the OOB challenge without asking again in-page.
  if (loginHint) {
    params.set("login_hint", loginHint);
  }

  // Custom authorize parameters (e.g. step_up_code on a step-up redirect) —
  // the flow reads them from global.parameters.authorizationRequest.<name>.
  // Values must be short and code-like: they're pointers the flow resolves
  // server-side, never display payloads.
  for (const [key, value] of Object.entries(extraParams)) {
    if (value != null && key.length <= 64) params.set(key, String(value));
  }

  return `${CONFIG.PINGONE_AS_BASE}/authorize?${params}`;
}

// Shared PKCE + state bookkeeping for both button and tool logins.
// Returns { authorizeUrl, verifier, state } — caller opens the URL.
//
// The login tool authorizes against the dedicated agentic client when one is
// configured: the resulting access_token carries that client_id, which is how
// the session is marked as agent-initiated (forwarded to PingOne Authorize
// as WebMCP.Request.clientId for policy conditioning). Button logins keep
// the main client.
async function createLoginSession({ loginHint, agentic = false, extraParams = {} } = {}) {
  const verifier = randomBase64url(64);
  const state    = randomBase64url(16);
  const nonce    = randomBase64url(16);

  sessionStorage.setItem("pkce_verifier", verifier);
  sessionStorage.setItem("oauth_state", state);

  const clientId = (agentic && CONFIG.PINGONE_AGENTIC_CLIENT_ID)
    ? CONFIG.PINGONE_AGENTIC_CLIENT_ID
    : CONFIG.PINGONE_CLIENT_ID;

  // Remember which client the code will be bound to — the exchange must
  // present the same client_id the authorize request used, or the AS
  // rejects it with invalid_grant.
  sessionStorage.setItem("oauth_client_id", clientId);

  const authorizeUrl = await buildAuthorizeUrl({
    loginHint, verifier, state, nonce, clientId, extraParams,
  });

  return { authorizeUrl, verifier, state, clientId };
}

// Silent token refresh using prompt=none.
// The AS checks its own session cookie (longer-lived than our id_token) and
// issues fresh tokens without showing the user any UI.
// If the AS session is also expired it returns error=login_required, which we
// catch and handle by falling back to the interactive login screen.
async function startSilentLogin() {
  const verifier = randomBase64url(64);
  const challenge = await sha256Base64url(verifier);

  sessionStorage.setItem("pkce_verifier", verifier);
  sessionStorage.setItem("oauth_state", randomBase64url(16));
  sessionStorage.setItem("oauth_client_id", CONFIG.PINGONE_CLIENT_ID);
  sessionStorage.setItem("silent_refresh", "1");

  const params = new URLSearchParams({
    response_type: "code",
    client_id: CONFIG.PINGONE_CLIENT_ID,
    redirect_uri: CONFIG.PINGONE_REDIRECT_URI,
    scope: CONFIG.PINGONE_SCOPES,
    state: sessionStorage.getItem("oauth_state"),
    code_challenge: challenge,
    code_challenge_method: "S256",
    nonce: randomBase64url(16),
    prompt: "none",          // do not show any login UI
  });

  window.location.href = `${CONFIG.PINGONE_AS_BASE}/authorize?${params}`;
}

// Exchange auth code for tokens.
// The client_id must match the one the authorize request used — the AS binds
// the code to that client and rejects a mismatch with invalid_grant. It was
// stashed at authorize time (oauth_client_id); fall back to the main client
// for pre-existing sessions.
async function exchangeCode(code) {
  const verifier = sessionStorage.getItem("pkce_verifier");
  if (!verifier) throw new Error("No PKCE verifier in session");

  const clientId = sessionStorage.getItem("oauth_client_id") || CONFIG.PINGONE_CLIENT_ID;

  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: CONFIG.PINGONE_REDIRECT_URI,
    client_id: clientId,
    code_verifier: verifier,
  });

  const resp = await fetch(`${CONFIG.PINGONE_AS_BASE}/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: body.toString(),
  });

  if (!resp.ok) {
    const err = await resp.text();
    throw new Error(`Token exchange failed: ${resp.status} ${err}`);
  }

  return resp.json();
}

// ============================================================
// Agent-initiated login (WebMCP login tool)
// The tool navigates the tab to the OIDC authorize request — same
// full-page redirect as the sign-in button, so no popup/gesture issues.
// The DaVinci flow behind it runs the OOB HILT challenge (user approves
// on their phone); PingOne redirects back to the app with ?code= and
// handleCallback() establishes the session exactly as the button does.
// The tool's own execution ends at navigation (spec: AbortError when the
// target document unloads) — the agent observes the outcome via the tab's
// page state: view_products/view_cart/view_cart register via ontoolchange.
// ============================================================

async function loginToolHandler(args) {
  let email = typeof args?.email === "string" ? args.email.trim() : "";

  // Email is a required parameter — the agent asks in chat. Reject a
  // malformed value with a readable message the agent can retry against.
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return {
      error: "A valid email parameter is required. Ask the user for their account email address, then call this tool again with it.",
      code: "EMAIL_REQUIRED",
    };
  }

  // agentic: true → authorize against the dedicated agentic client when
  // configured, so the session's access_token carries that client_id as the
  // agent-initiated signal (surfaced to P1AZ as WebMCP.Request.clientId).
  const { authorizeUrl, clientId } = await createLoginSession({
    loginHint: email,
    agentic: true,
  });

  const usingAgenticClient = clientId !== CONFIG.PINGONE_CLIENT_ID;

  logToolEvent(
    `[login] navigating tab to OIDC authorize for ${email}` +
    (usingAgenticClient ? ` — agentic client ${clientId} (OOB flow via its sign-on policy)` : "")
  );

  // Full-page redirect. The tab goes to PingOne; the DaVinci OOB HILT flow
  // runs; PingOne returns to this app with ?code= and handleCallback()
  // completes sign-in. This frame unloads here — execution simply ends.
  window.location.href = authorizeUrl;

  // Unreachable in a real browser (navigation unloads the frame), but a
  // host that snapshots the return value (or blocks navigation) gets a
  // coherent answer.
  return {
    success: true,
    redirecting: true,
    detail:
      "The tab is navigating to the PingOne sign-in. The user completes out-of-band " +
      "verification (e.g. approves on their phone); when the app reloads it will be " +
      "signed in and the store tools will be available.",
    user: { email },
    session: {
      client_id: clientId,
      agentic: usingAgenticClient,
      az_parameter: "WebMCP.Request.clientId",
    },
  };
}

// ============================================================
// WebMCP tool registration
// Per the current spec (webmachinelearning.github.io/webmcp), the API
// entry point is document.modelContext. In browsers without native support
// it is provided by the W3C polyfill (vendor/webmcp-polyfill.js, loaded
// before this file), so the same spec code path runs everywhere. The
// polyfill gives the page the API, not a connection to a browser agent:
// external agents still need native support or an extension.
// ============================================================

const toolRegistry = {};
const modelContextTools = new Set();
const modelContextFailures = new Map();
// Per spec there is no unregisterTool(): a tool is unregistered by
// aborting the AbortSignal passed to registerTool(tool, { signal }).
const modelContextSignals = new Map(); // tool name -> AbortController

function registerToolsWithModelContext() {
  // Absent only outside a secure context (the polyfill installs nothing
  // there) — tools stay callable from the UI via toolRegistry either way.
  if (typeof document === "undefined" || !document.modelContext?.registerTool) return;

  Object.entries(toolRegistry).forEach(([name, value]) => {
    if (modelContextTools.has(name)) return;

    const inputSchema = value.descriptor?.parameters || { type: "object", properties: {} };
    const annotations = value.descriptor?.annotations;

    // Primary: current spec form — document.modelContext.registerTool(tool, { signal })
    // returning a promise. Annotations are booleans per ToolAnnotations.
    const candidates = [
      (controller) => document.modelContext.registerTool({
        name,
        ...(value.descriptor?.title && { title: value.descriptor.title }),
        description: value.descriptor?.description || "",
        inputSchema,
        execute: value.handler,
        ...(annotations && { annotations }),
      }, { signal: controller.signal }),
      // Fallback: single-object form without options (early Chrome preview)
      () => document.modelContext.registerTool({
        name,
        ...(value.descriptor?.title && { title: value.descriptor.title }),
        description: value.descriptor?.description || "",
        inputSchema,
        execute: value.handler,
        ...(annotations && { annotations }),
      }),
    ];

    let registered = false;
    let lastErrorMessage = "Unknown registerTool error";

    try {
      for (const attempt of candidates) {
        try {
          // Spec: registerTool(tool, { signal }) — aborting the signal
          // unregisters the tool. Keep the controller for unregisterTool().
          const controller = new AbortController();
          const maybePromise = attempt(controller);
          // registerTool returns a promise per spec; a rejection here
          // (duplicate name, policy block) is not a sync throw.
          if (maybePromise?.catch) {
            maybePromise.catch(err => {
              // Unregister-during-registration: when our own abort lands
              // before the polyfill's registration promise settles (page
              // loaded already signed-in — mountApp unregisters the sign-in
              // tools in the same tick), the spec REQUIRES this rejection.
              // It's the mechanism working, not a failure — log only
              // rejections that aren't our own unregister.
              if (!modelContextSignals.has(name)) {
                logToolEvent(`registerTool("${name}") rejected: ${err?.message ?? err}`, "warn");
                modelContextTools.delete(name);
              }
            });
          }
          modelContextSignals.set(name, controller);
          registered = true;
          break;
        } catch (e) {
          lastErrorMessage = e?.message || String(e);
        }
      }

      if (registered) {
        modelContextTools.add(name);
        modelContextFailures.delete(name);
        logToolEvent(`Registered tool "${name}" via document.modelContext`);
        return;
      }

      const prev = modelContextFailures.get(name);
      if (prev !== lastErrorMessage) {
        modelContextFailures.set(name, lastErrorMessage);
        logToolEvent(`document.modelContext.registerTool unavailable: ${lastErrorMessage}`, "warn");
      }
    } catch (e) {
      const msg = e?.message || String(e);
      const prev = modelContextFailures.get(name);
      if (prev !== msg) {
        modelContextFailures.set(name, msg);
        logToolEvent(`document.modelContext.registerTool unavailable: ${msg}`, "warn");
      }
    }
  });
}

function registerTool(name, descriptor, handler) {
  const instrumentedHandler = createInstrumentedToolHandler(name, handler);
  toolRegistry[name] = { descriptor, handler: instrumentedHandler, rawHandler: handler };
  registerToolsWithModelContext();
}

function unregisterTool(name) {
  delete toolRegistry[name];
  modelContextTools.delete(name);

  // Spec mechanism: abort the AbortSignal given at registration time.
  // Abort with an explicit reason — a bare abort() surfaces as the opaque
  // "signal is aborted without reason" in any late rejection.
  const controller = modelContextSignals.get(name);
  if (controller) {
    try { controller.abort(new Error(`tool "${name}" unregistered`)); } catch (_) { /* already aborted */ }
    modelContextSignals.delete(name);
  }

  if (document.modelContext) {
    try { document.modelContext.unregisterTool?.(name); } catch (_) { /* older impls */ }
  }
}

// ============================================================
// API client
// Wraps fetch() and logs the full outbound request to the
// Tool Console so the invocation contract is always visible.
// ============================================================

// Pre-flight token health check — runs before the fetch so problems are
// surfaced in the Tool Console with a clear explanation, not a raw 401.
//
// What the BROWSER can check:
//   exp       — timestamp is in the payload; no key needed
//
// What only the RESOURCE SERVER can check:
//   aud       — RS verifies its own identifier is in the audience list
//   client_id — RS confirms the requesting app is a known/allowed client
//   scope     — RS confirms the required permission is present
//   signature — RS validates against the JWKS; browser has no key
//
// We log aud / client_id / scope for visibility, but do NOT fail on them —
// the RS is the authority on those claims, not the browser.
function checkTokenHealth(token) {
  const claims = parseJwt(token);
  if (!claims) {
    return { ok: false, reason: "Token is malformed — cannot decode JWT payload." };
  }

  const nowSec = Math.floor(Date.now() / 1000);

  if (claims.exp && claims.exp < nowSec) {
    const expired = new Date(claims.exp * 1000).toLocaleTimeString();
    return {
      ok: false,
      reason: `Token expired at ${expired}. ` +
              `The browser can read 'exp' without a key. ` +
              `The RS would also reject this with 401.`,
      claims,
    };
  }

  // Informational only — log what the RS *will* validate, but don't block here.
  const aud       = claims.aud ? [].concat(claims.aud).join(", ") : "(not present)";
  const clientId  = claims.client_id || claims.azp || "(not present)";
  const scope     = claims.scope || "(not present)";

  return {
    ok: true,
    claims,
    rsChecks: {
      note: "RS validates these; browser logs them for transparency only.",
      aud,
      client_id: clientId,
      scope,
    },
  };
}

async function apiRequest(method, path, { body, requiresAuth = false } = {}) {
  const url = CONFIG.SHOP_API_BASE + path;
  const headers = { "Content-Type": "application/json" };

  // TokenProvider seam — works for browser and broker auth modes alike.
  const token = requiresAuth ? await getAccessToken() : null;

  // Defense in depth: never attach the bearer token to a non-allowlisted
  // origin, even if CONFIG.SHOP_API_BASE was somehow poisoned after load.
  // (Primary check lives in config.js's validateApiBase — this guards the
  // token-attachment point itself.)
  if (requiresAuth) {
    const target = new URL(url, window.location.origin);
    const validated = validateApiBase(target.origin);
    if (!validated) {
      const message = `Refusing to send Authorization to non-allowlisted origin: ${target.origin}`;
      logToolEvent(`[api] blocked: ${message}`, "error");
      throw new Error(message);
    }
  }

  if (requiresAuth) {
    // access_token is the correct Bearer credential for resource servers.
    // id_token is an identity assertion for the client only — sending it as
    // a Bearer to an API is wrong and the RS will reject it.
    // (Token came from the TokenProvider seam above — browser or broker mode.)

    // 1. Existence check (browser can do this)
    if (!token) {
      throw new Error(
        "No access_token available — user must sign in before calling a protected tool. " +
        "Note: the id_token is intentionally NOT used here; it is an identity assertion for " +
        "the client only and resource servers will reject it as a Bearer credential."
      );
    }

    // 2. Pre-flight health check (browser can decode but NOT verify the signature)
    const health = checkTokenHealth(token);
    if (!health.ok) {
      logToolEvent(`[Token pre-flight] ✗ fail — ${health.reason}`, "error");
      throw new Error(`Token pre-flight failed: ${health.reason}`);
    }
    logToolEvent(
      `[Token pre-flight] ✓ exp OK — RS will also validate: ${JSON.stringify(health.rsChecks)}`,
      "info"
    );

    headers["Authorization"] = `Bearer ${token}`;
  }

  // Log the full outbound request before it goes out
  const requestMeta = { method, url, headers: { ...headers }, body: body ?? undefined };
  if (requiresAuth) {
    requestMeta["__note"] =
      "Bearer is the OIDC access_token from the PingOne session — " +
      "the agent forwards the user's credential; no separate agent OAuth required. " +
      "Signature validation happens server-side; the browser only checks 'exp' and 'aud'.";
  }
  logToolEvent(`[API] ${method} ${url}\n${JSON.stringify(requestMeta, null, 2)}`, "call");

  const resp = await fetch(url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });

  if (!resp.ok) {
    // Surface auth rejections explicitly — these come from the backend, not the tool
    if (resp.status === 401) {
      throw new Error(
        `[401 Unauthorized] Backend rejected the Bearer token. ` +
        `Likely causes: expired, wrong audience, or invalid signature. ` +
        `This is the server-side trust boundary — the browser pre-flight only catches ` +
        `what can be read from the JWT payload without a JWKS.`
      );
    }
    if (resp.status === 403) {
      // Read the server's JSON body — it contains the P1AZ decision, advice, and user context.
      // Surface that directly rather than a generic string so the agent/user can see why.
      let detail;
      try { detail = await resp.json(); } catch { detail = null; }
      const msg = detail
        ? `[403 Forbidden] ${detail.error ?? "Denied"} — decision: ${detail.decision ?? "unknown"}` +
          (detail.advice?.length ? ` — advice: ${JSON.stringify(detail.advice)}` : "")
        : `[403 Forbidden] Backend accepted the token identity but denied the action.`;
      throw new Error(msg);
    }

    // Demo-mode fallback: the standalone Pages demo (no backend deployed)
    // has no server to answer checkout — simulate a 200 so the demo works.
    // Scoped to the checkout path ONLY: a blanket POST rule swallows real
    // server errors (503s from /auth/start became null → TypeError at the
    // caller). Any other POST failure is a real error — throw it.
    if (method === "POST" && url.includes("/checkout")) {
      logToolEvent(`[API] No backend at ${url} — returning simulated 200 (demo mode)`, "warn");
      return null; // caller will synthesise the response
    }

    throw new Error(`API ${method} ${url} → ${resp.status} ${resp.statusText}`);
  }

  return resp.json();
}

// ============================================================
// Session guard
// All tools gate on access_token — that is the credential they
// forward to APIs. The id_token is used by the app UI to display
// user identity, but it is not what tools send to resource servers.
// If there is no access_token, there is nothing a tool can forward.
// ============================================================

// ── TokenProvider seam ─────────────────────────────────────────
// One place answers "what credential does this tab act with?", so the three
// auth modes (see docs/agent-auth-modes-spec.md) differ only in where the
// token comes from, not in any handler code:
//   browser mode  — OIDC Auth Code + PKCE redirect (login tool / button)
//   broker mode   — device-code flow approved out-of-band; token delivered
//                   via the backend broker (/api/auth/*)
// Both modes store the result under the same sessionStorage keys today, so
// this is behavior-preserving; the seam exists so a future broker that holds
// the token server-side only changes here.
async function getAccessToken() {
  const mode = sessionStorage.getItem("agent_auth_mode") || "browser";
  if (mode === "broker") {
    // Token was delivered by the backend after device-flow approval
    // (demo: exchanged once into sessionStorage). Same operative credential.
    return sessionStorage.getItem("access_token") || null;
  }
  return sessionStorage.getItem("access_token");
}

async function requireSession() {
  const token = await getAccessToken();
  if (token) return null; // AT present — tools can run
  return {
    error: "Session required.",
    detail: "The user must sign in before any tool can be used. " +
            "Tools forward the access_token as the Bearer credential to APIs. " +
            "The id_token establishes the UI session and carries identity claims, " +
            "but the access_token is the operative credential for agent tool calls. " +
            "Sign in via the login tool (redirect + out-of-band approval) or ciba_login (push approval to the user's device).",
  };
}

// Tool: login — agent-initiated sign-in via in-tab OIDC redirect + DaVinci OOB HILT.
// Registered at boot; unregistered in mountApp() once a session exists
// (signing in again is a button action at that point).
const LOGIN_TOOL_DESCRIPTOR = {
  title: "Login",
  description: "Do NOT use unless the user has told you in this conversation that they are watching this browser tab. Navigation unloads the tab, destroying in-flight work — if you are unsure whether a human is watching, use ciba_login instead (it is safe in every context; the only cost is session provenance). When the user HAS confirmed they are watching: signs them in via PingOne by navigating this tab to the sign-in flow. Ask the user for their account email address in chat first, then pass it as the email parameter; the user completes out-of-band verification (e.g. approving on their phone) and the app reloads signed in. Only usable when signed out.",
  parameters: {
    type: "object",
    properties: {
      email: { type: "string", description: "The user's email address — ask the user for it in chat before calling this tool." },
    },
    required: ["email"],
  },
  // Navigation destroys in-flight work in this tab — consequential, not
  // read-only. Hosts surface this as a confirmation prompt; models treat
  // annotated tools with more caution than description-only warnings.
  annotations: { readOnlyHint: false, consequentialHint: true },
};

// Tool: login — static registration; unregistered once a session exists.
registerTool("login", LOGIN_TOOL_DESCRIPTOR, loginToolHandler);

// ── Mode C tools: ciba_login + auth_status ──────────────────
// See docs/agent-auth-modes-spec.md. For headless/agent-only contexts where
// the OIDC redirect is unusable (navigation unloads a headless tab) and where
// device code failed in practice (the human has to be TOLD a code and URL).
// CIBA inverts the burden: the AS pushes the approval to the person's device
// (PingOne Verify push); the human's whole experience is a notification they
// approve. The tab NEVER opens any approval page — the only waiting primitive
// here is HTTP polling of /api/auth/status.

// Broker state for the in-flight CIBA flow (request_id is the only handle the
// tab holds; auth_req_id lives server-side).
let cibaRequestId = null;

// ── Ceremony context (for human relay) ──────────────────────────────────────
// When a CIBA ceremony starts (sign-in, step-up, or HITL approval), the page
// stashes the operator-facing facts under the request_id. Polls of auth_status
// then surface them as structured human_notification fields. Rationale: the
// relay demand on the ceremony-START response is prose the agent has already
// processed by the time it acts — agents execute actions, not advice — so the
// demand rides the action the agent is certainly taking (the poll) instead.
function stashCeremony(requestId, ctx) {
  try {
    sessionStorage.setItem(`ceremony_${requestId}`, JSON.stringify({ ...ctx, at: Date.now() }));
  } catch (_) { /* storage unavailable — polling just loses the relay facts */ }
}
function lookupCeremony(requestId) {
  try {
    const raw = sessionStorage.getItem(`ceremony_${requestId}`);
    if (!raw) return null;
    const ctx = JSON.parse(raw);
    if (Date.now() - ctx.at > 10 * 60 * 1000) { // ceremonies expire long before this
      sessionStorage.removeItem(`ceremony_${requestId}`);
      return null;
    }
    return ctx;
  } catch (_) { return null; }
}
function clearCeremony(requestId) {
  try { sessionStorage.removeItem(`ceremony_${requestId}`); } catch (_) { }
}
// Build the structured human_notification object from stashed ceremony facts.
function ceremonyNotify(ceremony, event) {
  if (!ceremony) return undefined;
  const reason =
    ceremony.intent === "approval" ? "transaction approval"
      : ceremony.intent === "step-up" ? "step-up verification"
        : "sign-in";
  return {
    event, reason,
    sent_to: ceremony.email,
    ...(ceremony.reference && { reference: ceremony.reference }),
    ...(ceremony.amount != null && { amount: ceremony.amount }),
  };
}

const CIBA_LOGIN_DESCRIPTOR = {
  title: "CIBA Login",
  description: "Default sign-in tool for agents. Use this unless the user has explicitly confirmed in this conversation that they are watching this browser tab and prefer an in-tab sign-in (then use login). Signs the user in WITHOUT navigating this tab — safe in any context, including headless or ephemeral automation where navigation would destroy the tab. The authorization server pushes an approval request to the person's device (e.g. a push notification they approve); no redirect, no code entry. email is REQUIRED — it identifies whose device receives the approval (ask the person in chat). After calling this, poll auth_status { request_id } until it returns approved. Only usable when signed out.",
  parameters: {
    type: "object",
    properties: {
      email: { type: "string", description: "The user's email address — REQUIRED. Ask the user for it in chat; the approval request is pushed to that person's device." },
    },
    required: ["email"],
  },
};

async function cibaLoginHandler(args) {
  const sessionError = await requireSession();
  if (!sessionError) {
    return {
      error: "Already signed in. ciba_login is only usable when signed out.",
      code: "ALREADY_SIGNED_IN",
    };
  }

  // CIBA is person-targeted: no login_hint, no push, no session.
  const email = typeof args?.email === "string" ? args.email.trim() : "";
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    return {
      error: "A valid email parameter is required — the approval request is pushed to that person's device. Ask the user for their account email address, then call this tool again.",
      code: "EMAIL_REQUIRED",
    };
  }

  let start;
  try {
    start = await apiRequest("POST", "/auth/start", { body: { email } });
  } catch (err) {
    return { error: `CIBA broker unavailable: ${err.message}`, code: "BROKER_UNAVAILABLE" };
  }
  if (!start || start?.error) {
    // !start: apiRequest failed in a way that returned no body (should not
    // happen now the demo-mode null is checkout-scoped, but a null deref
    // here crashes the tool — fail structured instead).
    return { error: start?.error ?? "CIBA start returned no response body.", detail: start?.detail, code: "CIBA_START_FAILED" };
  }

  cibaRequestId = start.request_id;
  stashCeremony(start.request_id, { intent: "sign-in", email });

  logToolEvent(`[ciba_login] backchannel auth started for ${email}`);

  return {
    request_id: start.request_id,
    expires_in: start.expires_in,
    next_step: `An approval request has been pushed to ${email}'s device. Tell the human to check their device (e.g. approve the notification in their authenticator app). ` +
      `Then call auth_status { request_id: "${start.request_id}" } — poll it (respecting retry_after) ` +
      `until it returns approved; the session is established automatically.`,
  };
}

const AUTH_STATUS_DESCRIPTOR = {
  title: "Auth Status",
  description: "Without request_id: reports the current tab session ({ signed_in, client_id, provenance }). With request_id: polls a pending CIBA approval (from ciba_login, or from a checkout step-up/HITL challenge) — returns pending (with retry_after), approved (session established), expired, or denied. Polling cadence: honor retry_after (never poll faster) — a human is acting on a device; decisions take tens of seconds. If the request is still pending after ~2 minutes (approvals expire), stop polling and report that the human did not respond.",
  parameters: {
    type: "object",
    properties: {
      request_id: { type: "string", description: "The request_id returned by ciba_login. Omit to check the tab's current session." },
    },
  },
};

async function authStatusHandler(args) {
  const requestId = typeof args?.request_id === "string" ? args.request_id.trim() : (cibaRequestId ?? "");

  // No id: report the tab's current session.
  if (!requestId) {
    const token = await getAccessToken();
    if (!token) {
      return { signed_in: false, detail: "No session. Use login (redirect + out-of-band approval) or ciba_login (push approval) to sign in." };
    }
    const claims = parseJwt(token) ?? {};
    const clientId = claims.client_id ?? claims.azp ?? null;
    // Session provenance from client_id — the same signal P1AZ policy keys on.
    const authMode = sessionStorage.getItem("agent_auth_mode") || "browser";
    const provenance =
      authMode === "broker"
        ? "agent-headless"                                                        // Mode C: CIBA push, agent-only
        : clientId && clientId === CONFIG.PINGONE_AGENTIC_CLIENT_ID
          ? "agent-companion"                                                     // Mode B: login tool, human in tab
          : clientId
            ? (clientId === CONFIG.PINGONE_HEADLESS_CLIENT_ID ? "agent-headless" : "human") // Mode A (or headless client seen in browser mode)
            : "human";
    return {
      signed_in: true,
      client_id: clientId,
      auth_mode: authMode,
      provenance,   // "human" | "agent-companion" | "agent-headless" — mirrors the P1AZ policy split
      expires_at: claims.exp ? new Date(claims.exp * 1000).toISOString() : null,
    };
  }

  // With id: proxy the broker status.
  let status;
  try {
    // No Bearer — the request_id is the credential; apiRequest(requiresAuth:false)
    // still gives allowlist-checked fetch + logging.
    status = await apiRequest("GET", `/auth/status?request_id=${encodeURIComponent(requestId)}`);
  } catch (err) {
    return { error: `Broker status check failed: ${err.message}`, code: "BROKER_UNAVAILABLE" };
  }

  if (status.status === "approved" && status.intent === "approval") {
    // ── HITL approval ceremony completed ─────────────────────────
    // The ceremony token stays in the broker as evidence; it NEVER becomes
    // a session. The receipt (code → sub) is recorded server-side; the
    // agent's next checkout call retries and the server validates/consumes
    // the receipt. The session is untouched — same token, same client_id.
    if (requestId === cibaRequestId) cibaRequestId = null;
    if (toolRegistry.auth_status && sessionStorage.getItem("access_token")) {
      unregisterTool("auth_status");
    }
    clearCeremony(requestId);
    // Bind the receipt to the next checkout retry: the page attaches the
    // code automatically (checkoutPost reads it); the agent sends nothing.
    if (status.step_up_code) {
      sessionStorage.setItem("hitl_approval_code", status.step_up_code);
    }
    logToolEvent(`[checkout] HITL approval granted${status.step_up_code ? ` — code ${status.step_up_code}` : ""}`);
    return {
      status: "approved",
      intent: "approval",
      step_up_code: status.step_up_code,
      decision: "human_approved",
      ...(status.order_summary && { order_summary: status.order_summary }),
      detail: "The human approved the transaction out-of-band. Call checkout again to place the order — the approval receipt is bound server-side to your session; send nothing extra.",
    };
  }

  if (status.status === "approved") {
    // Sign-in ceremony: one-time token pickup, then behave like any session.
    try {
      const token = await apiRequest("POST", "/auth/token", { body: { request_id: requestId } });
      sessionStorage.setItem("access_token", token.access_token || "");
      if (token.id_token) {
        sessionStorage.setItem("id_token", token.id_token);
        idTokenRaw = token.id_token;
        idTokenClaims = parseJwt(token.id_token);
      }
      sessionStorage.setItem("agent_auth_mode", "broker");
      cibaRequestId = null;
      clearCeremony(requestId);
      await mountApp();
      logToolEvent("[ciba_login] approved — broker session established");
      return {
        status: "approved",
        signed_in: true,
        auth_mode: "broker",
        note: "CIBA approval received out-of-band (push to the person's device). The tab now acts with the headless session token (headless client). All store tools are available.",
      };
    } catch (err) {
      return { error: `Approved but token pickup failed: ${err.message}. Re-poll auth_status to retry pickup.`, code: "TOKEN_PICKUP_FAILED" };
    }
  }

  if (status.status === "pending") {
    const ceremony = lookupCeremony(requestId);
    return {
      status: "pending",
      retry_after: status.retry_after ?? 5,
      // Operator-facing facts — see the ceremony-context note above. The
      // agent is certainly reading THIS response (it chose the poll); put
      // the relay demand here rather than only on the ceremony-start
      // response it may have skimmed past.
      ...(ceremony && { human_notification: ceremonyNotify(ceremony, "awaiting") }),
      detail: ceremony
        ? "The human has not approved yet. RELAY the human_notification facts to the person (which device, what for, reference) — they may not know what the request on their device is. Then wait retry_after seconds and poll again."
        : "The human has not approved yet. Wait retry_after seconds, then poll again.",
    };
  }

  // expired / denied / unknown / error — terminal; clear the pending handle.
  const ceremony = lookupCeremony(requestId);
  if (requestId === cibaRequestId) cibaRequestId = null;
  if (status.status === "denied") {
    clearCeremony(requestId);
    return {
      status: "denied",
      decision: "human_denied",
      terminal: true,
      ...(ceremony && { human_notification: ceremonyNotify(ceremony, "denied") }),
      detail: "The human declined the request. Do not retry it — report the decision and stop.",
    };
  }
  clearCeremony(requestId);
  return { status: status.status, error: status.error, detail: "Terminal state — start a new ciba_login if needed." };
}

// Static registration for both Mode C tools; unregistered in mountApp()
// alongside login once a session exists.
registerTool("ciba_login", CIBA_LOGIN_DESCRIPTOR, cibaLoginHandler);
registerTool("auth_status", AUTH_STATUS_DESCRIPTOR, authStatusHandler);

// ── Store tools ──────────────────────────────────────────────
// Defined here but registered in mountApp() once a session exists, so the
// initial page exposes only the login tool (spec: register tools when they
// make sense for the page state, unregister/re-register when they don't).

// Tool: view_products
const VIEW_PRODUCTS_DESCRIPTOR = {
  title: "View Products",
  description: "Fetches the product catalog from the backend API. Requires an active user session.",
  parameters: {},
  annotations: { readOnlyHint: true },
};

async function viewProductsHandler() {
  const sessionError = await requireSession();
  if (sessionError) return sessionError;
  const data = await apiRequest("GET", "/products.json");
  if (data?.products) {
    PRODUCTS.length = 0;
    data.products.forEach(p => PRODUCTS.push({ ...p, emoji: p.emoji || "📦" }));
    renderProducts();
  }
  return data;
}

// Tool: add_to_cart
const ADD_TO_CART_DESCRIPTOR = {
  title: "Add to Cart",
  description: "Adds a product to the shopping cart by product ID and quantity.",
  parameters: {
    type: "object",
    properties: {
      product_id: { type: "string", description: "Product ID from the catalog" },
      quantity:   { type: "integer", description: "Number of units to add", minimum: 1 },
    },
    required: ["product_id", "quantity"],
  },
};

// ── UCP response envelope (ucp.dev — Universal Commerce Protocol) ──────────
// The cart/checkout tool results carry the UCP object model so agents read a
// STANDARD commerce dialect instead of this demo's bespoke one: checkout
// semantics (statuses, messages with severities, escalation) come from UCP;
// the transport is WebMCP tool results — an unclaimed binding this demo
// demonstrates (see .well-known/ucp). Trust machinery underneath (P1AZ,
// CIBA ceremony, receipts) is unchanged: UCP shapes what the agent SEES.
const UCP_VERSION = "2026-08-25";
const UCP_CAPABILITIES = { checkout: "dev.ucp.shopping.checkout", cart: "dev.ucp.shopping.cart" };

function ucpEnvelope() {
  return {
    version: UCP_VERSION,
    status: "success",
    capabilities: Object.values(UCP_CAPABILITIES),
  };
}

// Map a P1AZ interactive deny to UCP checkout status. Our challenges ARE
// UCP escalations: requires_buyer_review = "human must approve/review via a
// trusted surface" — here the CIBA push (the trusted deterministic UI), not
// a continue_url handoff (headless tabs have no human browser to hand to).
function ucpEscalationStatus() {
  return "requires_escalation";
}

// Build a UCP-shaped checkout snapshot from the in-page cart.
function ucpCheckoutSnapshot(status = "incomplete") {
  const s = cartSummary();
  return {
    id: `chk_${String(orderSeq()).padStart(6, "0")}`,
    status,
    currency: "USD",
    line_items: s.items.map(i => ({
      item: { id: i.product_id, title: i.name },
      quantity: i.quantity,
    })),
    totals: [
      { type: "total", display_text: "Total", amount: String(s.total.toFixed(2)) },
    ],
    links: [],
  };
}

// Monotonic per-page sequence for checkout object ids (demo-unique is enough;
// the authoritative ids are server-side order ids).
function orderSeq() {
  let n = Number(sessionStorage.getItem("ucp_seq") || "0") + 1;
  sessionStorage.setItem("ucp_seq", String(n));
  return n;
}

// Attach a UCP envelope + checkout context to a tool result without disturbing
// the existing keys (challenge/approval_request/request_id stay — they are
// the WebMCP-transport realization of UCP's escalation semantics).
function withUcp(result, { status = "incomplete", messages = [], checkout = null } = {}) {
  const env = ucpEnvelope();
  if (status === "error") env.status = "error";
  return {
    ...result,
    ucp: env,
    ...(checkout && { checkout }),
    ...(messages.length > 0 && { messages }),
  };
}

function ucpMessage(code, severity, content) {
  return { type: "error", code, severity, content };
}

async function addToCartHandler({ product_id, quantity }) {
  const sessionError = await requireSession();
  if (sessionError) return sessionError;
  const product = PRODUCTS.find(p => p.id === product_id);
  if (!product) {
    return { error: `Product "${product_id}" not found. Call view_products for valid product IDs.`, code: "PRODUCT_NOT_FOUND" };
  }
  const qty = Math.max(1, parseInt(quantity, 10) || 1);
  cart[product_id] = (cart[product_id] || 0) + qty;
  renderCart();
  return withUcp(
    {
      success: true,
      added: { product_id, name: product.name, quantity: qty },
      cart_summary: cartSummary(),
    },
    { status: "incomplete", checkout: ucpCheckoutSnapshot("incomplete") }
  );
}

// Tool: view_cart
const VIEW_CART_DESCRIPTOR = {
  title: "View Cart",
  description: "Returns the current cart contents and total as JSON. Requires an active user session.",
  parameters: {},
  annotations: { readOnlyHint: true },
};

async function viewCartHandler() {
  const sessionError = await requireSession();
  if (sessionError) return sessionError;
  return withUcp(
    {
      ...cartSummary(),
      item_count: Object.values(cart).reduce((n, qty) => n + qty, 0),
    },
    { status: "incomplete", checkout: ucpCheckoutSnapshot("incomplete") }
  );
}

// Register the store tools once the user is signed in. Idempotent — safe to
// call on every mountApp(); re-login after sign-out lands on a fresh page.
function registerStoreTools() {
  for (const [name, descriptor, handler] of [
    ["view_products", VIEW_PRODUCTS_DESCRIPTOR, viewProductsHandler],
    ["add_to_cart",   ADD_TO_CART_DESCRIPTOR,   addToCartHandler],
    ["view_cart",     VIEW_CART_DESCRIPTOR,     viewCartHandler],
  ]) {
    if (!(name in toolRegistry)) {
      registerTool(name, descriptor, handler);
      logToolEvent(`[tools] ${name} registered — session active`);
    }
  }
  renderToolCards();
  if (typeof notifyToolsUpdate === "function") notifyToolsUpdate();
}

// Tool: remove_from_cart — registered dynamically via syncCartTools() when cart has items
const REMOVE_FROM_CART_DESCRIPTOR = {
  title: "Remove from Cart",
  description: "Removes a product entirely from the cart by product ID.",
  parameters: {
    type: "object",
    properties: {
      product_id: { type: "string", description: "Product ID to remove" },
    },
    required: ["product_id"],
  },
};

async function removeFromCartHandler({ product_id }) {
  const sessionError = await requireSession();
  if (sessionError) return sessionError;
  if (!cart[product_id]) {
    return { error: `Product "${product_id}" is not in the cart. Call view_cart for the current contents.`, code: "NOT_IN_CART" };
  }
  const removed = { product_id, name: PRODUCTS.find(p => p.id === product_id)?.name };
  delete cart[product_id];
  renderCart();
  return withUcp(
    { success: true, removed, cart_summary: cartSummary() },
    { status: "incomplete", checkout: ucpCheckoutSnapshot("incomplete") }
  );
}

// Tool: checkout — registered dynamically via syncCartTools() when cart has items
const CHECKOUT_DESCRIPTOR = {
    title: "Checkout",
    description: "Places the current cart as an order via POST /api/checkout using the user's access_token as a Bearer credential. Requires an active user session and a non-empty cart. The host prompts the user for confirmation before this tool runs (consequentialHint). Responses carry the UCP (Universal Commerce Protocol) envelope: completed on success; requires_escalation with a messages[] entry (severity requires_buyer_review) when the policy demands human approval or step-up; error + messages[] on a hard deny. If the authorization policy requires step-up, the response carries { challenge: \"STEP_UP_REQUIRED\" }: in a redirect-authenticated session the tab navigates to the PingOne verification flow (person approves out-of-band, app reloads, cart restored — call this tool again); in a CIBA/broker session there is no navigation — an approval request is pushed to the person's device and you poll auth_status { request_id } until approved, then call this tool again.",
    parameters: {},
    annotations: { consequentialHint: true },
};

async function checkoutHandler(args, executeOptions) {
    const sessionError = await requireSession();
    if (sessionError) return sessionError;

    if (Object.keys(cart).length === 0) {
      return { error: "Cart is empty. Call add_to_cart { product_id, quantity } first — the product list comes from view_products.", code: "CART_EMPTY" };
    }

    const invokedByAgent = executeOptions?.source === "document.modelContext";

    // ── Agent path: host owns confirmation (consequentialHint) ──────
    // The host (extension permission card / browser chrome / CUA chat) has
    // already prompted the human before this call ran. No page modal — with
    // a CUA in a hidden tab there is no human in-page to click, and the only
    // thing that COULD click it is the agent, which makes it theater.
    if (invokedByAgent) {
      return checkoutHandlerAgent(args);
    }

    // ── Human-present path: in-page modal (UI clicks) ──
    return checkoutHandlerHuman(args, executeOptions);
}

// Shared checkout POST used by both paths. If an approval receipt was
// granted for this pending order (HITL ceremony completed via auth_status),
// its reference code rides along automatically — the agent sends nothing
// extra; the receipt is bound server-side to this transaction.
async function checkoutPost(requestBody) {
    const approvalCode = sessionStorage.getItem("hitl_approval_code");
    const body = approvalCode
      ? { ...requestBody, approvalCode }
      : requestBody;
    let apiResponse;
    try {
      apiResponse = await apiRequest("POST", "/checkout", {
        body,
        requiresAuth: true,
      });
    } catch (err) {
      // API denied or unreachable — surface the reason in the UI and re-throw
      // so the tool console also logs it as an error.
      showOrderDenied(err.message);
      throw err;
    }
    // The receipt is one-shot — the server consumed it. Clear regardless of
    // outcome so a subsequent unrelated checkout can't inherit it.
    sessionStorage.removeItem("hitl_approval_code");
    return apiResponse;
}

// ── Agent path ─────────────────────────────────────────────────────────
// Stateless tool calls. In agent-driven modes the interface between the tab
// and the human is the agent chat, not the browser — so any in-flow feedback
// returns as a structured tool result the agent relays:
//   checkout → { success, order }                       (permitted)
//   checkout → { challenge: "STEP_UP_REQUIRED", ... }   (freshness deny)
//              → browser: tab navigates to the OOB flow, cart stashed,
//                person verifies out-of-band, app reloads, agent re-calls
//              → broker: CIBA re-auth via /auth/start, agent polls
//                auth_status, session refreshes, agent re-calls
//   checkout → { challenge: "HITL_REQUIRED", ... }      (hitl-required deny)
//              → CIBA approval ceremony under the approval client (any
//                session mode; nothing navigates), agent polls auth_status,
//                retry carries the server-bound approval receipt
// The page never implements verification methods itself; the DaVinci flow
// owns what verification runs.
function checkoutHandlerAgent(args) {
    const summary = cartSummary();
    const order = { ...summary, order_id: `ORD-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}` };
    const claims = parseJwt(sessionStorage.getItem("access_token")) ?? {};

    // Kick off Protect signals collection — awaited before the POST.
    const signalsPromise = getProtectSignals();

    return (async () => {
      const signalsPayload = await signalsPromise;
      const requestBody = {
        order_id: order.order_id,
        items: order.items,
        total: order.total,
        ...(signalsPayload && { signalsPayload }),
      };

      const apiResponse = await checkoutPost(requestBody);

      // ── P1AZ interactive DENY → challenge dispatch ──────────────────
      // The server stashed an authoritative order summary under
      // apiResponse.step_up_code. Two kinds of interactive deny exist:
      //
      //   hitl-required — "a human must approve THIS transaction." The proof
      //     is the approval ceremony, not a fresher session, so the transport
      //     is ALWAYS CIBA under the approval client (HITL_CLIENT_ID),
      //     regardless of how this session authenticated. Nothing navigates;
      //     the agent polls auth_status; the retry carries the approval code.
      //
      //   anything else (payload present) — step-up: "come back with a
      //     fresher session." The page re-runs the mechanism that created
      //     the session: browser mode → OOB redirect; broker mode → CIBA
      //     re-auth under the headless client.
      if (apiResponse?.denied && apiResponse.statements?.length) {
        const statementCodes = apiResponse.statements.map(s => s.code).join(", ");
        const stepUpCode = typeof apiResponse.step_up_code === "string" ? apiResponse.step_up_code : "";
        const isHitl = apiResponse.statements.some(s => s.code === "hitl-required");

        // Persist the cart so it survives the round-trip (HITL keeps the
        // cart in memory, but the stash is harmless and covers reloads).
        sessionStorage.setItem("pending_cart", JSON.stringify(cart));
        sessionStorage.setItem("checkout_retry", "1");

        if (isHitl) {
          // ── HITL approval ceremony (all session modes) ──────────
          logToolEvent(`[checkout] P1AZ: HITL required (${statementCodes}) — CIBA approval ceremony (${stepUpCode})`, "info");
          const email = idTokenClaims?.email || "";
          if (!email) {
            return { error: "HITL approval requires the session email but the id_token has none.", code: "HITL_NO_EMAIL" };
          }
          let start;
          try {
            start = await apiRequest("POST", "/auth/start", {
              body: {
                email,
                intent: "approval",
                step_up_code: stepUpCode || undefined,
                expected_sub: claims?.sub,
              },
            });
          } catch (err) {
            // Transient (network/unreachable): the checkout deny still stands
            // and the ceremony can be retried — but make the retry path
            // explicit so the agent doesn't just re-call checkout (which
            // would mint a new deny+code and look like progress).
            return {
              error: `Approval broker unavailable: ${err.message}`,
              code: "HITL_BROKER_UNAVAILABLE",
              challenge: "HITL_START_FAILED",
              retryable: true,
              decision: "pending",
              detail: "The checkout was denied pending human approval, but the approval service could not be reached. Do NOT call checkout again — it will deny the same way. Report the outage; the human can retry checkout once the approval service is back.",
            };
          }
          if (!start || start?.error) {
            // Determinate failure (flow policy rejected, AS refused the
            // ceremony): retrying checkout re-runs the same policy and gets
            // the same deny — frame the loop as closed, not as progress.
            return {
              error: start?.error ?? "Approval service returned no response body.",
              detail: start?.detail,
              code: start?.code ?? "HITL_START_FAILED",
              challenge: "HITL_START_FAILED",
              retryable: false,
              decision: "pending",
              note: "The approval ceremony could not be started. Calling checkout again will produce the same deny — the approval service itself needs fixing. Report the error detail.",
            };
          }

          cibaRequestId = start.request_id;
          stashCeremony(start.request_id, {
            intent: "approval",
            email,
            reference: stepUpCode || null,
            amount: order.total,
          });
          if (!toolRegistry.auth_status) {
            registerTool("auth_status", AUTH_STATUS_DESCRIPTOR, authStatusHandler);
          }

          return withUcp(
            {
              challenge: "HITL_REQUIRED",
              transport: "ciba",
              step_up_code: stepUpCode || undefined,
              // Operator-facing facts — relay these to the human verbatim so
              // they can correlate the push notification on their device with
              // this checkout (amount + reference code + which device).
              approval_request: {
                sent_to: email,
                reference: stepUpCode || null,
                amount: order.total,
                expires_in_seconds: start.expires_in ?? 120,
              },
              detail:
                "The checkout requires human approval of this specific transaction. " +
                `An approval request for $${order.total.toFixed(2)} (reference ${stepUpCode || "n/a"}) has been sent to ${email}'s device — ` +
                "RELAY THIS to the person: they should check their device for the approval request and approve or deny it. " +
                `Poll auth_status { request_id: "${start.request_id}" } (respecting retry_after) until it returns approved or denied. ` +
                "On approved, call checkout again — include nothing extra, the approval is bound server-side. " +
                "On denied, the human declined: report that and stop. Do not retry the approval.",
              statements: statementCodes,
              request_id: start.request_id,
              pending_order: { total: order.total, item_count: order.items.reduce((n, i) => n + i.quantity, 0) },
            },
            {
              status: ucpEscalationStatus(),
              // UCP: requires_buyer_review — the human must approve via a
              // trusted surface; here that surface is the CIBA push (the
              // ceremony is the trusted deterministic UI — no continue_url
              // handoff, which a headless tab could not service).
              messages: [ucpMessage("hitl_required", "requires_buyer_review",
                `Human approval of this transaction ($${order.total.toFixed(2)}) is required. An approval request was pushed to ${email}'s device.`)],
              checkout: ucpCheckoutSnapshot("requires_escalation"),
            }
          );
        }

        const isBroker = (sessionStorage.getItem("agent_auth_mode") || "browser") === "broker";

        if (isBroker) {
          // ── CIBA step-up (headless) ─────────────────────────────
          logToolEvent(`[checkout] P1AZ: interactive deny (${statementCodes}) — CIBA step-up (${stepUpCode})`, "info");
          const email = idTokenClaims?.email || "";
          if (!email) {
            sessionStorage.removeItem("pending_cart");
            sessionStorage.removeItem("checkout_retry");
            return { error: "Step-up requires the session email but the id_token has none. Sign in again with ciba_login.", code: "STEP_UP_NO_EMAIL" };
          }
          let start;
          try {
            start = await apiRequest("POST", "/auth/start", {
              body: { email, step_up_code: stepUpCode || undefined },
            });
          } catch (err) {
            sessionStorage.removeItem("pending_cart");
            sessionStorage.removeItem("checkout_retry");
            return { error: `Step-up broker unavailable: ${err.message}`, code: "STEP_UP_BROKER_UNAVAILABLE" };
          }
          if (!start || start?.error) {
            sessionStorage.removeItem("pending_cart");
            sessionStorage.removeItem("checkout_retry");
            return { error: start?.error ?? "Step-up service returned no response body.", detail: start?.detail, code: start?.code ?? "STEP_UP_START_FAILED" };
          }

          // The pending handle rides the same state as ciba_login —
          // auth_status polls it identically. Registration-wise auth_status
          // is signed-out-only, so re-register it for the polling phase.
          cibaRequestId = start.request_id;
          stashCeremony(start.request_id, {
            intent: "step-up",
            email,
            reference: stepUpCode || null,
            amount: order.total,
          });
          if (!toolRegistry.auth_status) {
            registerTool("auth_status", AUTH_STATUS_DESCRIPTOR, authStatusHandler);
          }

          return withUcp(
            {
              challenge: "STEP_UP_REQUIRED",
              transport: "ciba",
              step_up_code: stepUpCode || undefined,
              // Operator-facing facts — see the HITL_REQUIRED challenge note.
              approval_request: {
                sent_to: email,
                reference: stepUpCode || null,
                amount: order.total,
                expires_in_seconds: start.expires_in ?? 120,
              },
              detail:
                "The checkout requires step-up verification. " +
                `A verification request (reference ${stepUpCode || "n/a"}) has been sent to ${email}'s device — ` +
                "RELAY THIS to the person: they should check their device and approve it. " +
                `Poll auth_status { request_id: "${start.request_id}" } (respecting retry_after) until it returns approved; ` +
                "the session is then re-established with a fresh authentication and the cart is restored — call checkout again to place the order.",
              statements: statementCodes,
              request_id: start.request_id,
              pending_order: { total: order.total, item_count: order.items.reduce((n, i) => n + i.quantity, 0) },
            },
            {
              status: ucpEscalationStatus(),
              messages: [ucpMessage("step_up_required", "requires_buyer_review",
                `Step-up verification is required before this checkout can complete. A verification request was pushed to ${email}'s device.`)],
              checkout: ucpCheckoutSnapshot("requires_escalation"),
            }
          );
        }

        // ── OOB redirect step-up (companion / human-shared tab) ────
        logToolEvent(`[checkout] P1AZ: interactive deny (${statementCodes}) — OOB redirect step-up (${stepUpCode})`, "info");

        // Re-authenticate under the session's own client so provenance is
        // unchanged. The email rides login_hint (no chat round-trip); the
        // step-up code rides as a custom authorize parameter — DaVinci reads
        // it from global.parameters.authorizationRequest.step_up_code and
        // fetches the transaction summary from the broker context endpoint.
        const email = idTokenClaims?.email || "";
        const { authorizeUrl } = await createLoginSession({ loginHint: email || undefined, agentic: true, extraParams: stepUpCode ? { step_up_code: stepUpCode } : {} });

        // Navigation unloads this frame — execution ends here, exactly like
        // the login tool. Unreachable-return pattern per spec AbortError.
        window.location.href = authorizeUrl;

        return {
          challenge: "STEP_UP_REQUIRED",
          transport: "redirect",
          step_up_code: stepUpCode || undefined,
          redirecting: true,
          detail:
            "The checkout requires step-up verification. The tab is navigating to the PingOne " +
            "sign-in flow — the user completes verification out-of-band (e.g. approves on their " +
            "phone). When the app reloads, the cart is restored: call checkout again to place " +
            "the order.",
          statements: statementCodes,
          pending_order: { total: order.total, item_count: order.items.reduce((n, i) => n + i.quantity, 0) },
        };
      }

      // Permitted first pass — order placed.
      const finalResult = apiResponse ?? { success: true, source: "demo-simulated", order };
      showOrderSuccess(finalResult.order ?? order);
      cart = {};
      renderCart();
      return withUcp(
        {
          ...finalResult,
          note: "Order placed. The user was prompted by the host before this tool ran (consequentialHint).",
        },
        {
          status: "completed",
          checkout: {
            ...ucpCheckoutSnapshot("completed"),
            order: {
              id: finalResult.order?.order_id ?? order.order_id,
              total: finalResult.order?.total ?? order.total,
            },
          },
        }
      );
    })();
}

// ── Human-present path (UI clicks) ────────────────────────
// In-page modals are appropriate here: the human is in the tab.
async function checkoutHandlerHuman(args, executeOptions) {
    // Spec ToolExecuteCallbackOptions carries { signal }: the agent cancelling
    // the in-flight tool call. Propagate it into the confirmation modal so an
    // aborted checkout closes the modal instead of leaving it open.
    const abortSignal = executeOptions?.signal ?? null;

    // Kick off Protect signals collection immediately — runs in parallel
    // with the confirmation modal so getData() is ready (or timed out)
    // by the time the user clicks Confirm. No await yet.
    const signalsPromise = getProtectSignals();

    const userDecision = await showCheckoutModal(abortSignal);

    if (userDecision.cancelled) return userDecision;

    // Await signals — should already be resolved since the modal gave it time.
    const signalsPayload = await signalsPromise;

    // User confirmed — now POST to the protected API with the Bearer token
    const requestBody = {
      order_id: userDecision.order.order_id,
      items: userDecision.order.items,
      total: userDecision.order.total,
      ...(signalsPayload && { signalsPayload }),
    };

    let apiResponse;
    try {
      apiResponse = await apiRequest("POST", "/checkout", {
        body: requestBody,
        requiresAuth: true,
      });
    } catch (err) {
      // API denied or unreachable — surface the reason in the UI and re-throw
      // so the tool console also logs it as an error.
      showOrderDenied(err.message);
      throw err;
    }

    // ── P1AZ interactive DENY: dispatch on statement code ─────────────
    // Server returns 202 { denied: true, statements: [{ code, name, payload }] }
    // when the policy wants the client to take action before retrying.
    // The statement code is the policy-author-defined contract — add a new
    // handler below for each code you want to support; no server change needed.
    if (apiResponse?.denied && apiResponse.statements?.length) {
      for (const stmt of apiResponse.statements) {
        const p = stmt.payload ?? {};

        // ── deny-stepup: MFA/OTP required ──────────────────────────
        if (stmt.code === "deny-stepup") {
          logToolEvent(`[checkout] P1AZ: deny-stepup — showing OTP modal`, "info");

          const otpResult = await showOtpModal(p.message);

          if (otpResult.cancelled) return otpResult;

          let mfaResponse;
          try {
            mfaResponse = await apiRequest("POST", "/checkout", {
              body: { ...requestBody, otpCode: otpResult.otpCode, deviceAuthenticationId: p.deviceAuthenticationId },
              requiresAuth: true,
            });
          } catch (err) { showOrderDenied(err.message); throw err; }

          showOrderSuccess(mfaResponse.order ?? userDecision.order);
          cart = {};
          renderCart();
          return mfaResponse;
        }

        // ── deny-verify: PingOne Verify QR step-up ─────────────────
        if (stmt.code === "deny-verify") {
          logToolEvent(`[checkout] P1AZ: deny-verify — displaying QR and polling every 4s`, "info");

          if (!p.verifyTransactionId || !p.qrUrl) {
            const message = "deny-verify statement is missing verifyTransactionId or qrUrl.";
            showOrderDenied(message);
            throw new Error(message);
          }

          const verifyResult = await runVerifyChallenge({
            hint: p.message, qrUrl: p.qrUrl,
            webVerificationCode: p.webVerificationCode,
            requestBody: { ...requestBody, verifyTransactionId: p.verifyTransactionId },
          });

          if (verifyResult.cancelled) return verifyResult;
          if (verifyResult.error) { showOrderDenied(verifyResult.error); throw new Error(verifyResult.error); }

          showOrderSuccess(verifyResult.order ?? userDecision.order);
          cart = {};
          renderCart();
          return verifyResult;
        }

        // ── unhandled code: log and fall through ───────────────────
        logToolEvent(`[checkout] P1AZ: unhandled statement code "${stmt.code}" — no handler registered`, "warn");
      }

      // All statements were unrecognised
      const codes = apiResponse.statements.map(s => s.code).join(", ");
      const message = `Checkout denied — unhandled statement code(s): ${codes}`;
      showOrderDenied(message);
      throw new Error(message);
    }

    // apiResponse is null when no real backend is present (demo mode)
    const finalResult = apiResponse ?? {
      success: true,
      source: "demo-simulated",
      order: userDecision.order,
    };

    // Order was accepted — now update the UI
    showOrderSuccess(finalResult.order ?? userDecision.order);
    cart = {};
    renderCart();

    return withUcp(
      { ...finalResult },
      {
        status: "completed",
        checkout: {
          ...ucpCheckoutSnapshot("completed"),
          order: {
            id: finalResult.order?.order_id ?? userDecision.order.order_id,
            total: finalResult.order?.total ?? userDecision.order.total,
          },
        },
      }
    );
}


// ============================================================
// Cart helpers
// ============================================================

// Update the registered-tools badge from the live toolRegistry.
// (The console's simulated tool cards were removed — UI interactions route
// through the tool handlers directly from the product grid, cart, and
// checkout button; the Activity log still records every call.)
function renderToolCards() {
  const badge = document.getElementById("tool-count-badge");
  if (badge) badge.textContent = `${Object.keys(toolRegistry).length} tools registered`;
}

// Register or unregister cart-dependent tools based on whether the cart has items.
// remove_from_cart and checkout only make sense when there's something in the cart.
// Called from renderCart() so the tool list always reflects current page state.
function syncCartTools() {
  const hasItems = Object.keys(cart).length > 0;
  let changed = false;

  for (const [name, descriptor, handler] of [
    ["remove_from_cart", REMOVE_FROM_CART_DESCRIPTOR, removeFromCartHandler],
    ["checkout",         CHECKOUT_DESCRIPTOR,         checkoutHandler],
  ]) {
    const isRegistered = name in toolRegistry;
    if (hasItems && !isRegistered) {
      registerTool(name, descriptor, handler);
      logToolEvent(`[tools] ${name} registered — cart is non-empty`);
      changed = true;
    } else if (!hasItems && isRegistered) {
      unregisterTool(name);
      logToolEvent(`[tools] ${name} unregistered — cart is empty`);
      changed = true;
    }
  }

  if (changed) {
    renderToolCards();
    if (typeof notifyToolsUpdate === "function") notifyToolsUpdate();
  }
}

document.addEventListener("DOMContentLoaded", () => {
  renderToolCards();

  // Login footnote scope — driven from CONFIG, not hardcoded
  const footnote = document.getElementById("login-scope");
  if (footnote) footnote.textContent = CONFIG.PINGONE_SCOPES;
});

function cartSummary() {
  let total = 0;
  const items = Object.entries(cart).map(([id, qty]) => {
    const p = PRODUCTS.find(x => x.id === id);
    total += p.price * qty;
    return { product_id: id, name: p.name, quantity: qty, unit_price: p.price, line_total: +(p.price * qty).toFixed(2) };
  });
  return { items, total: +total.toFixed(2) };
}

function renderCart() {
  const list = document.getElementById("cart-list");
  const footer = document.getElementById("cart-footer");
  const badge = document.getElementById("cart-count");
  const total = document.getElementById("cart-total");

  const summary = cartSummary();
  const itemCount = summary.items.reduce((n, i) => n + i.quantity, 0);

  badge.textContent = itemCount;

  if (summary.items.length === 0) {
    list.innerHTML = '<p class="cart-empty">Your cart is empty.</p>';
    footer.classList.add("hidden");
    syncCartTools();
    return;
  }

  list.innerHTML = summary.items.map(item => `
    <div class="cart-item">
      <span class="cart-item-name">${item.name}</span>
      <span class="cart-item-qty">x${item.quantity}</span>
      <span class="cart-item-price">$${item.line_total.toFixed(2)}</span>
      <button class="cart-remove" data-id="${item.product_id}" title="Remove">✕</button>
    </div>
  `).join("");

  total.textContent = `$${summary.total.toFixed(2)}`;
  footer.classList.remove("hidden");

  // Remove buttons — routed through the tool so the action is logged
  // and consistent with agent-initiated removals.
  list.querySelectorAll(".cart-remove").forEach(btn => {
    btn.addEventListener("click", () => {
      invokeTool("remove_from_cart", { product_id: btn.dataset.id });
    });
  });

  syncCartTools();
}

// ============================================================
// Checkout modal (in-page confirmation)
// ============================================================

// Promise-based: resolves when the user confirms or cancels. An optional
// AbortSignal (the spec's ToolExecuteCallbackOptions.signal) resolves the
// promise as cancelled when the agent aborts the in-flight tool call.
// The WebMCP spec removed the elicitation API — confirmation is a page
// concern now, and agents enforce their own prompt via consequentialHint.
function showCheckoutModal(abortSignal = null) {
  return new Promise((resolvePromise) => {
    const modal = document.getElementById("modal-checkout");
    const summary = cartSummary();
    const summaryEl = document.getElementById("modal-summary");

    const lines = summary.items.map(i =>
      `${i.quantity}× ${i.name} — $${i.line_total.toFixed(2)}`
    ).join("\n");

    summaryEl.textContent = `${lines}\n\nTotal: $${summary.total.toFixed(2)}`;
    modal.classList.remove("hidden");

    const confirm = document.getElementById("modal-confirm");
    const cancel  = document.getElementById("modal-cancel");

    let settled = false;
    function settle(result) {
      if (settled) return;
      settled = true;
      cleanup();
      resolvePromise(result);
    }

    function cleanup() {
      modal.classList.add("hidden");
      if (abortSignal) abortSignal.removeEventListener("abort", onAbort);
      confirm.replaceWith(confirm.cloneNode(true));
      cancel.replaceWith(cancel.cloneNode(true));
    }

    function onAbort() {
      settle({ cancelled: true, reason: "Tool execution cancelled by the agent" });
    }

    if (abortSignal) {
      if (abortSignal.aborted) { onAbort(); return; }
      abortSignal.addEventListener("abort", onAbort, { once: true });
    }

    document.getElementById("modal-confirm").addEventListener("click", () => {
      // Do NOT show success here — wait for the API response first.
      // Success/failure UI is rendered by the checkout tool after the POST returns.
      const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
      const result = { order: { ...cartSummary(), order_id: `ORD-${Date.now()}-${rand}` } };
      settle(result);
    }, { once: true });

    document.getElementById("modal-cancel").addEventListener("click", () => {
      settle({ cancelled: true, reason: "User declined checkout" });
    }, { once: true });
  });
}

function showOrderSuccess(order) {
  document.getElementById("order-denied")?.classList.add("hidden");
  const el = document.getElementById("order-success");
  const detail = document.getElementById("order-detail");
  detail.textContent = `Order ${order.order_id} placed — Total: $${order.total.toFixed(2)}`;
  el.classList.remove("hidden");
}

function showOrderDenied(reason) {
  document.getElementById("order-success")?.classList.add("hidden");
  const el = document.getElementById("order-denied");
  if (!el) return;
  const detail = document.getElementById("order-denied-detail");
  if (detail) detail.textContent = reason;
  el.classList.remove("hidden");
}

// Promise-based OTP modal — resolves when the user submits or cancels.
// Shown when P1AZ returns DENY + MFA_CHALLENGE advice. Collects the
// one-time code so the checkout tool can re-POST for verification.
function showOtpModal(hint) {
  return new Promise((resolvePromise) => {
    const modal  = document.getElementById("modal-otp");
    const hintEl = document.getElementById("otp-hint");
    const input  = document.getElementById("otp-input");

    if (hintEl) hintEl.textContent = hint ?? "Enter the OTP sent to your registered email.";
    if (input)  input.value = "";
    modal.classList.remove("hidden");
    // Focus after the repaint so the field is visible
    requestAnimationFrame(() => input?.focus());

    const submit = document.getElementById("otp-submit");
    const cancel = document.getElementById("otp-cancel");

    function cleanup() {
      modal.classList.add("hidden");
      document.getElementById("otp-submit").replaceWith(submit.cloneNode(true));
      document.getElementById("otp-cancel").replaceWith(cancel.cloneNode(true));
    }

    function trySubmit() {
      const code = document.getElementById("otp-input").value.trim();
      if (!code) return;
      cleanup();
      resolvePromise({ otpCode: code });
    }

    document.getElementById("otp-submit").addEventListener("click", trySubmit, { once: true });
    document.getElementById("otp-cancel").addEventListener("click", () => {
      cleanup();
      resolvePromise({ cancelled: true, reason: "User cancelled OTP entry" });
    }, { once: true });
    // Also submit on Enter
    input?.addEventListener("keydown", function onKey(e) {
      if (e.key === "Enter") { input.removeEventListener("keydown", onKey); trySubmit(); }
    });
  });
}

document.addEventListener("click", (e) => {
  if (e.target.id === "btn-continue") {
    document.getElementById("order-success").classList.add("hidden");
  }
  if (e.target.id === "btn-continue-denied") {
    document.getElementById("order-denied").classList.add("hidden");
  }
});

// ============================================================
// Tool console (simulate agent calls from UI)
// ============================================================

const _SRC_CLASS = { "ui": "ui", "document.modelContext": "mc" };

function logToolEvent(message, level = "info", source = null) {
  const log = document.getElementById("tool-log");
  if (!log) return;
  const entry = document.createElement("div");
  const srcClass = source ? ` log-source-${_SRC_CLASS[source] ?? source}` : "";
  entry.className = `log-entry log-${level}${srcClass}`;
  entry.textContent = `[${new Date().toLocaleTimeString()}] ${message}`;
  log.appendChild(entry);
  log.scrollTop = log.scrollHeight;
}

function logToolCall(name, args, result) {
  const log = document.getElementById("tool-log");
  if (!log) return;

  // Call line
  const callEl = document.createElement("div");
  callEl.className = "log-entry log-call";
  callEl.textContent = `→ ${name}(${args ? JSON.stringify(args) : ""})`;
  log.appendChild(callEl);

  // Result line
  const resEl = document.createElement("div");
  resEl.className = "log-entry log-result";
  resEl.textContent = `← ${JSON.stringify(result, null, 2)}`;
  log.appendChild(resEl);

  log.scrollTop = log.scrollHeight;
}

function stringifyForLog(data) {
  try {
    return JSON.stringify(data, null, 2);
  } catch {
    return String(data);
  }
}

function sanitizeRequestForLog(rawRequest) {
  if (!rawRequest || typeof rawRequest !== "object") return rawRequest;
  if (!("__shopMcpMeta" in rawRequest)) return rawRequest;

  const copy = { ...rawRequest };
  delete copy.__shopMcpMeta;
  return copy;
}

// ── Invocation provenance ──────────────────────────────────────────────
// Provenance must NOT come from the call payload: a native caller (an agent,
// or injected instructions inside tool input) could pass
// { __shopMcpMeta: { source: "ui" }, arguments: {...} } and reach the
// human-present path (e.g. checkoutHandlerHuman). Instead, internal callers
// mark their request objects with a module-private token that outside
// callers cannot forge. NOTE: this prevents payload-supplied provenance, not
// a hostile same-origin script — anything running in the page can do
// anything the page can.
const _internalInvocationMarker = Symbol("shopMcpInternalInvocation");
const _markedInvocations = new WeakSet();
// Internal callers tag via this closure; the marker itself never crosses a
// function boundary an outside caller controls and is not exposed on window.
function markInternalInvocation(request, source) {
  _markedInvocations.add(request);
  request.__shopMcpMeta = { source };
  return request;
}
function readInternalInvocationSource(request) {
  if (!request || typeof request !== "object" || !_markedInvocations.has(request)) return null;
  return request.__shopMcpMeta?.source ?? null;
}

// Per the current spec, execute(inputObject, options) receives the plain
// input object and returns any JSON-serializable value — the host does the
// serialization. Internal callers (UI console, product grid)
// mark their calls with the private token above; every unmarked call is
// treated as a native agent invocation (source "document.modelContext") —
// the fail-safe default, since the agent path is the stricter one.
function normalizeToolInvocation(rawRequest) {
  const request = rawRequest ?? {};
  const internalSource = readInternalInvocationSource(request);
  if (internalSource) {
    return { source: internalSource, args: request.arguments ?? {}, requestForLog: sanitizeRequestForLog(request) };
  }
  // Native call: strip any forged __shopMcpMeta before handlers see it.
  const clean = sanitizeRequestForLog(request);
  return { source: "document.modelContext", args: clean, requestForLog: clean };
}

// execute(inputObject, options) — spec-compliant signature. options carries
// { signal } (ToolExecuteCallbackOptions) on native calls. The return value
// is a plain JSON-serializable object; the host serializes it per spec.
function createInstrumentedToolHandler(name, handler) {
  return async (rawRequest = {}, executeOptions = {}) => {
    const { source, args, requestForLog } = normalizeToolInvocation(rawRequest);
    const started = Date.now();

    logToolEvent(
      `→ [${source}] ${name} request: ${stringifyForLog(requestForLog)}`,
      "call", source
    );

    if (requestForLog !== args) {
      logToolEvent(
        `→ [${source}] ${name} args: ${stringifyForLog(args)}`,
        "call", source
      );
    }

    try {
      // Invocation source rides in executeOptions so handlers can dispatch on
      // it: hosts (extension/native browser) own confirmation via annotations,
      // so agent-path tools return challenges instead of showing page modals.
      const result = await handler(args, { ...executeOptions, source });
      logToolEvent(
        `← [${source}] ${name} response (${Date.now() - started}ms): ${stringifyForLog(result)}`,
        "result", source
      );
      // Spec-compliant return: plain serializable value.
      return result;
    } catch (err) {
      const message = err?.message || String(err);
      logToolEvent(`← [${source}] ${name} error: ${message}`, "error", source);
      // Return errors as a structured value rather than throwing.
      // An agent can read and reason about { error } in the result;
      // a rejection surfaces only as an opaque OperationError.
      return { error: message };
    }
  };
}

async function invokeTool(name, args = {}) {
  const tool = toolRegistry[name];
  if (!tool) {
    logToolEvent(`Unknown tool: ${name}`, "error");
    return;
  }

  // UI-triggered calls pass a plain second argument — the in-page modals
  // handle all user interaction directly, no client mediation needed.
  try {
    await tool.handler(
      markInternalInvocation({ arguments: args }, "ui"),
      {}
    );
  } catch (err) {
    logToolEvent(`Tool error: ${err.message}`, "error");
  }
}

// (The console's simulated "Call tool" buttons were removed with the tool
// cards — product-grid, cart, and checkout buttons invoke tools directly.)

// ============================================================
// Token inspector
// ============================================================

function renderTokenInspector(idClaims, idRaw, atClaims, atRaw) {
  // Access token — the operative credential for tools and APIs
  const atAud      = atClaims?.aud ? [].concat(atClaims.aud).join(", ") : "(not present)";
  const atClientId = atClaims?.client_id || atClaims?.azp || "(not present)";
  document.getElementById("token-at-aud").textContent      = atAud;
  document.getElementById("token-at-client-id").textContent = atClientId;

  // Helper: render a sorted claims object into a table element
  function buildClaimsTable(claims, tableId, highlightKeys) {
    const table = document.getElementById(tableId);
    if (!claims || !table) return;

    const priority = ["iss", "sub", "aud", "client_id", "azp", "iat", "exp", "scope", "nonce", "name", "email", "given_name", "family_name"];
    const sorted = [
      ...priority.filter(k => k in claims),
      ...Object.keys(claims).filter(k => !priority.includes(k)),
    ];

    table.innerHTML = sorted.map(key => {
      const val = claims[key];
      const isHighlighted = highlightKeys.includes(key);
      const displayVal = typeof val === "object" ? JSON.stringify(val) : String(val);

      let formatted = displayVal;
      if ((key === "iat" || key === "exp" || key === "auth_time") && typeof val === "number") {
        const d = new Date(val * 1000);
        formatted = `${displayVal} (${d.toLocaleString()})`;
      }

      return `
        <div class="claim-row ${isHighlighted ? "claim-row-highlight" : ""}">
          <span class="claim-key">${key}</span>
          <span class="claim-value ${isHighlighted ? "claim-value-highlight" : ""}">${formatted}</span>
        </div>
      `;
    }).join("");
  }

  // AT: highlight aud (RS target) and client_id (agent signal)
  buildClaimsTable(atClaims, "at-claims-table", ["aud", "client_id", "azp", "scope"]);
  // IT: highlight sub (user identity) and aud/client_id
  buildClaimsTable(idClaims, "it-claims-table", ["sub", "aud", "client_id"]);

  // Wire tab switching
  document.querySelectorAll(".token-tab").forEach(btn => {
    btn.addEventListener("click", () => {
      const tab = btn.dataset.tab;
      document.querySelectorAll(".token-tab").forEach(b => b.classList.remove("token-tab-active"));
      btn.classList.add("token-tab-active");
      document.getElementById("tab-at").classList.toggle("hidden", tab !== "at");
      document.getElementById("tab-it").classList.toggle("hidden", tab !== "it");
    });
  });
}

// ============================================================
// Product grid + select
// ============================================================

function renderProducts() {
  const grid = document.getElementById("product-grid");
  // Guard: the grid lives in #view-app; a cached script/tool-skew (or a
  // future view refactor) can legitimately serve a document without it —
  // a null deref here surfaced as a tool error ("Cannot set properties
  // of null"), which reads as an agent-facing failure. Fail soft instead.
  if (!grid) return;
  grid.innerHTML = PRODUCTS.map(p => `
    <div class="product-card">
      <div class="product-emoji">${p.emoji}</div>
      <div class="product-info">
        <div class="product-name">${p.name}</div>
        <div class="product-desc">${p.description}</div>
        <div class="product-price">$${p.price.toFixed(2)}</div>
      </div>
      <button class="btn-add-to-cart" data-product-id="${p.id}">
        Add to cart
      </button>
    </div>
  `).join("");

  // Quick-add buttons
  grid.querySelectorAll(".btn-add-to-cart").forEach(btn => {
    btn.addEventListener("click", async () => {
      const id = btn.dataset.productId;
      await toolRegistry["add_to_cart"].handler(
        markInternalInvocation({ arguments: { product_id: id, quantity: 1 } }, "ui"),
        {}
      );
      btn.textContent = "Added ✓";
      setTimeout(() => { btn.textContent = "Add to cart"; }, 1200);
    });
  });
}

// ============================================================
// Checkout button (direct, not via tool)
// ============================================================

document.addEventListener("click", async (e) => {
  if (e.target.id === "btn-checkout") {
    await invokeTool("checkout");
  }
});

// ============================================================
// View management
// ============================================================

function showView(name) {
  document.querySelectorAll(".view").forEach(v => v.classList.add("hidden"));
  document.getElementById(`view-${name}`).classList.remove("hidden");
}

// ============================================================
// Auth flow
// ============================================================

document.getElementById("btn-login").addEventListener("click", startLogin);

// Tools pane toggle
(function () {
  const btn = document.getElementById("btn-toggle-inspector");
  const layout = document.querySelector(".app-layout");
  const aside  = document.querySelector(".inspector-column");
  const hidden = sessionStorage.getItem("inspector_hidden") === "1";

  function applyState(isHidden) {
    layout.classList.toggle("inspector-hidden", isHidden);
    aside.classList.toggle("inspector-hidden", isHidden);
    btn.textContent = isHidden ? "Show Tools" : "Hide Tools";
    sessionStorage.setItem("inspector_hidden", isHidden ? "1" : "0");
  }

  applyState(hidden); // restore last state
  btn.addEventListener("click", () => {
    applyState(!layout.classList.contains("inspector-hidden"));
  });
}());

document.getElementById("btn-logout").addEventListener("click", () => {
  const apiBase = sessionStorage.getItem("apiBase"); // preserve across logout if set
  const wasBroker = (sessionStorage.getItem("agent_auth_mode") || "browser") === "broker";
  sessionStorage.clear();
  if (apiBase) sessionStorage.setItem("apiBase", apiBase);
  idTokenClaims = null;
  idTokenRaw = null;
  cart = {};

  if (wasBroker) {
    // Broker-mode sessions have no AS cookie in this tab (the approval happened
    // out-of-band) — there is nothing to sign off at PingOne. Reload to the
    // signed-out page; the device-flow token is discarded with sessionStorage.
    window.location.href = window.location.pathname;
    return;
  }

  // PingOne end_session (best-effort, then redirect to login)
  const endSession = `${CONFIG.PINGONE_AS_BASE}/signoff?post_logout_redirect_uri=${encodeURIComponent(CONFIG.PINGONE_REDIRECT_URI)}`;
  window.location.href = endSession;
});

async function handleCallback() {
  const params = new URLSearchParams(window.location.search);
  const code  = params.get("code");
  const state = params.get("state");
  const error = params.get("error");

  if (error) {
    // login_required / interaction_required mean the AS session is also gone.
    // Any other error is unexpected — log it either way.
    const wasSilent = sessionStorage.getItem("silent_refresh");
    sessionStorage.removeItem("silent_refresh");
    if (wasSilent && (error === "login_required" || error === "interaction_required")) {
      // Silent refresh failed — AS cookie is gone too. Show the login screen.
      sessionStorage.clear();
      showView("login");
    } else {
      logToolEvent(`Auth error: ${error} — ${params.get("error_description")}`, "error");
      showView("login");
    }
    return true;
  }

  if (!code) return false; // not a callback

  // Validate state
  const storedState = sessionStorage.getItem("oauth_state");
  if (state !== storedState) {
    console.warn("State mismatch — possible CSRF");
    showView("login");
    return true;
  }

  // Clean URL
  window.history.replaceState({}, document.title, window.location.pathname);

  try {
    const tokens = await exchangeCode(code);
    idTokenRaw = tokens.id_token;
    idTokenClaims = parseJwt(idTokenRaw);

    sessionStorage.setItem("id_token", idTokenRaw);
    sessionStorage.setItem("access_token", tokens.access_token || "");
    sessionStorage.removeItem("silent_refresh"); // clear flag whether login was silent or interactive

    mountApp();
  } catch (err) {
    console.error("Token exchange failed:", err);
    const errMsg = document.createElement("p");
    errMsg.style.cssText = "color:red;text-align:center;padding:1rem";
    errMsg.textContent = `Login failed: ${err.message}`;
    document.getElementById("view-login").querySelector(".login-card").appendChild(errMsg);
    showView("login");
  }

  return true;
}

async function mountApp() {
  // A session now exists — the login tool no longer makes sense for this
  // page state (spec: register tools when they make sense, unregister
  // when they don't). Re-login is the Sign out → login path.
  if (toolRegistry.login) {
    unregisterTool("login");
    logToolEvent("[tools] login unregistered — session established");
  }

  // Mode C tools only make sense signed-out. auth_status is re-registered
  // by the checkout agent path during a broker step-up (the polling phase
  // happens mid-session), and the post-step-up mountApp() below leaves it
  // alone when a step-up code is pending.
  for (const name of ["ciba_login", "device_login"]) {  // device_login: legacy cleanup
    if (toolRegistry[name]) {
      unregisterTool(name);
      logToolEvent(`[tools] ${name} unregistered — session established`);
    }
  }
  if (toolRegistry.auth_status && !sessionStorage.getItem("pending_cart")) {
    // No step-up in flight — normal sign-in: remove the polling tool.
    // (Kept during a CIBA step-up so the agent can poll to completion.)
    unregisterTool("auth_status");
    logToolEvent("[tools] auth_status unregistered — session established");
  }

  // Session is active — the store tools become available.
  registerStoreTools();

  // Restore a cart stashed by a step-up round-trip (either transport —
  // redirect reload or CIBA approval followed by auth_status → mountApp).
  // The session is fresh; the agent re-calls checkout with the new auth_time.
  const stashedCart = sessionStorage.getItem("pending_cart");
  const isRetry = sessionStorage.getItem("checkout_retry") === "1";
  if (stashedCart) {
    try {
      cart = JSON.parse(stashedCart) ?? {};
      logToolEvent(`[checkout] cart restored after step-up — ${Object.keys(cart).length} product(s); retry checkout now`);
    } catch { /* corrupt stash — ignore */ }
    sessionStorage.removeItem("pending_cart");
    sessionStorage.removeItem("checkout_retry");
    // Step-up complete — the mid-session polling tool goes away again.
    if (toolRegistry.auth_status && !sessionStorage.getItem("agent_auth_mode")) {
      // (broker sessions keep auth_status only while a CIBA step-up poll is
      // in flight — cibaRequestId non-null — which the branch above handles)
    }
    if (toolRegistry.auth_status && cibaRequestId === null) {
      unregisterTool("auth_status");
      logToolEvent("[tools] auth_status unregistered — step-up complete");
    }
  }

  // Use the tool to load products — same code path as an agent call.
  // This means the API fetch, logging, and error handling are unified
  // whether the caller is the webapp itself or an MCP agent.
  await invokeTool("view_products");
  renderCart();

  if (isRetry) {
    logToolEvent("[checkout] session re-established after step-up — agent can re-call checkout (fresh auth_time)");
  }

  const name = idTokenClaims?.name || idTokenClaims?.preferred_username || idTokenClaims?.email || idTokenClaims?.sub || "User";
  document.getElementById("nav-username").textContent = name;

  renderTokenInspector(
    idTokenClaims,
    idTokenRaw,
    parseJwt(sessionStorage.getItem("access_token")),
    sessionStorage.getItem("access_token")
  );

  showView("app");

  logToolEvent(`Session established for ${name}`);
  logToolEvent(`client_id: ${CONFIG.PINGONE_CLIENT_ID} — agent identity signal present in token`);

  // Initialise PingOne Protect — non-blocking; fires and forgets.
  // SDK will be ready well before the first checkout is triggered.
  initProtectSDK();
}

// ============================================================
// Boot
// ============================================================

async function boot() {
  // document.modelContext (native or polyfill) exists before app.js runs,
  // so each registerTool() call registers immediately — no retry needed.

  // Check if we're returning from an OIDC redirect
  const isCallback = await handleCallback();
  if (isCallback) return;

  // Check for existing session in sessionStorage.
  // The access_token is the operative credential for tools — check its expiry.
  // The id_token is still loaded for UI display (name, token inspector).
  const storedIdToken = sessionStorage.getItem("id_token");
  const storedAccessToken = sessionStorage.getItem("access_token");

  if (storedIdToken) {
    idTokenRaw = storedIdToken;
    idTokenClaims = parseJwt(storedIdToken);
  }

  if (storedAccessToken) {
    const atClaims = parseJwt(storedAccessToken);

    // access_token expired — but the IdP session cookie may still be valid
    // (it's longer-lived than the JWT). Try a silent token refresh first.
    // If the IdP cookie is also gone, the AS returns login_required and
    // handleCallback will fall back to the interactive login screen.
    if (atClaims?.exp && atClaims.exp * 1000 < Date.now()) {
      sessionStorage.clear();
      await startSilentLogin();
      return;
    }

    mountApp();
    return;
  }

  showView("login");
}

// ── Tool-readiness signal ──────────────────────────────────────
// WebMCP's producer-side discovery aid: waitForToolsUntil(promise) tells a
// compatible host "this document is still assembling its tool set — defer
// your first tool observation until this settles." Without it, a fast agent
// can observe the page mid-boot and see zero/partial tools, then never
// re-query (the spec does NOT guarantee toolchange-triggered rediscovery).
// boot() is the single lifecycle gate: whichever branch it takes — callback,
// signed-out, or mountApp — the tool set is final when it settles.
// Optional API: guarded because the polyfill (0.1.1) predates it.
const toolsReady = boot();
try { document.modelContext?.waitForToolsUntil?.(toolsReady); } catch (_) { /* older impls */ }
