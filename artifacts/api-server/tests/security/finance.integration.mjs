import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { createRequire } from "node:module";
import { createHash, randomBytes, randomUUID, randomInt } from "node:crypto";
import http from "node:http";
import pg from "pg";
import "./ip-blocklist.integration.mjs";
import "./network-defense.integration.mjs";
import {
  ADMIN_GATE_COOKIE,
  createAdminGateCookieValue,
  isAdminApiRequestPath,
} from "@workspace/admin-gate";

const runtimePath = process.env.SENDFLOW_ISOLATED_RUNTIME;
const socket = process.env.SENDFLOW_FIXTURE_SOCKET;
if (!runtimePath?.includes("/sendflow-isolated-finance-") || !socket?.includes("/sendflow-isolated-finance-")) {
  throw new Error("Run via run-isolated-finance.mjs; a disposable database is mandatory");
}
let externalCalls = 0;
let turnstileCalls = 0;
let syntheticRequesterSequence = 0;
const turnstileActions = new Map();
const turnstileResponses = new Map();
const consumedTurnstileTokens = new Set();
process.env.TURNSTILE_SECRET_KEY = "isolated-test-secret";
const previousAdminSecretPath = process.env.ADMIN_SECRET_PATH;
const previousAdminSecretToken = process.env.ADMIN_SECRET_TOKEN;
const isolatedAdminSecretPath = "/secure-entry-for-sendflow-finance-audit";
const isolatedAdminSecretToken = randomBytes(32).toString("base64url");
process.env.ADMIN_SECRET_PATH = isolatedAdminSecretPath;
process.env.ADMIN_SECRET_TOKEN = isolatedAdminSecretToken;
globalThis.fetch = async (input, init) => {
  if (String(input) === "https://challenges.cloudflare.com/turnstile/v0/siteverify") {
    turnstileCalls += 1;
    const form = new URLSearchParams(init?.body);
    assert.equal(form.get("secret"), process.env.TURNSTILE_SECRET_KEY);
    const token = form.get("response");
    let result;
    if (!token || consumedTurnstileTokens.has(token)) {
      result = { success: false, "error-codes": ["timeout-or-duplicate"] };
    } else {
      consumedTurnstileTokens.add(token);
      result = turnstileResponses.get(token) ?? {
        success: true,
        hostname: "sendflow-test.invalid",
        action: turnstileActions.get(token),
      };
    }
    if (result?.throw) throw new Error("Mocked Siteverify timeout");
    return new Response(JSON.stringify(result), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  externalCalls += 1;
  throw new Error("External network is forbidden in this suite");
};
const runtime = createRequire(import.meta.url)(runtimePath);
const owner = new pg.Pool({ host: socket, port: 15432, database: "postgres", user: "sf_fixture_owner" });
const {
  pool,
  executeAdminWalletAdjustment,
  creditConfirmedLinkFlowPayment,
  listAdminLinkFlowReconciliation,
  encryptSensitiveData,
  consumeTransferQuoteQuota,
  createAndDispatchPayout,
  reconcilePayout,
  payoutReservationError,
} = runtime;
const tokens = {}, transactions = {};
let server, logoServer;

before(async () => {
  for (const id of ["fixture-a", "fixture-b", "fixture-wallet"]) {
    await owner.query("INSERT INTO sf_users(id,status,display_name) VALUES($1,'active',$2)", [id, id]);
    await owner.query("INSERT INTO sf_wallets(user_id,balance_minor) VALUES($1,100)", [id]);
    await owner.query(`INSERT INTO sf_customer_credentials
      (user_id,password_hash,pin_hash,privacy_accepted_at,privacy_policy_version)
      VALUES($1,'fixture-unused-hash','fixture-unused-pin',now(),'fixture')`, [id]);
    tokens[id] = randomBytes(32).toString("base64url");
    await owner.query(`INSERT INTO sf_customer_sessions(user_id,token_hash,expires_at,pin_verified_until)
      VALUES($1,$2,now()+interval '1 hour',now()+interval '15 minutes')`,
    [id, runtime.hashCustomerSessionToken(tokens[id])]);
    const tx = await owner.query(`INSERT INTO sf_transactions
      (user_id,kind,status,sender_phone,recipient_phone,amount_minor,reference,idempotency_key)
      VALUES($1,'international','pending','fixture-origin','fixture-destination',10,$2,$3) RETURNING id`,
    [id, randomUUID(), randomUUID()]);
    transactions[id] = tx.rows[0].id;
  }
  // Configuration activation is explicit and restricted to this disposable cluster.
  await owner.query(`UPDATE sf_countries SET deposit_enabled=true,
    inter_network_enabled=true, international_enabled=true WHERE country_code='ci'`);
  for (const id of ["fixture-source", "fixture-destination"]) {
    await owner.query(`INSERT INTO sf_operator_catalog
      (operator_id,country_code,name,short_name,initials,brand,enabled,
       deposit_enabled,inter_network_enabled,international_enabled,created_by,updated_by)
      VALUES($1,'ci','Fixture operator','Fixture','FX','generic',true,true,true,true,'fixture','fixture')`, [id]);
  }
  await owner.query(`INSERT INTO sf_operator_pricing_rates
    (operator_id,country_code,category_id,fee_percent,version,created_by,updated_by)
    VALUES('fixture-source','ci','inter-network',2,1,'fixture','fixture'),
      ('fixture-source','ci','deposit',1.25,2,'fixture','fixture'),
      ('fixture-destination','ci','international',1.8,3,'fixture','fixture')`);
  const logoApp = runtime.express();
  logoApp.use("/api", runtime.operatorPricingRouter);
  logoApp.use("/api/admin", runtime.createAdminOperatorLogoRoutes((req, res) => {
    if (req.get("x-fixture-admin") === "authorized") return "fixture-admin";
    res.status(403).json({ error: "Fixture administrator required" });
    return null;
  }));
  logoApp.use((error, _req, res, next) => {
    if (res.headersSent) {
      next(error);
      return;
    }
    res.status(error?.status === 413 ? 413 : 400).json({
      error: error?.status === 413 ? "Logo exceeds 512 KiB" : "Invalid logo request",
    });
  });
  logoServer = logoApp.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => {
    logoServer.once("listening", resolve);
    logoServer.once("error", reject);
  });
  server = runtime.app.listen(0, "127.0.0.1");
  await new Promise((resolve, reject) => { server.once("listening", resolve); server.once("error", reject); });
});
after(async () => {
  if (server) await new Promise((resolve) => server.close(resolve));
  if (logoServer) await new Promise((resolve) => logoServer.close(resolve));
  if (previousAdminSecretPath === undefined)
    delete process.env.ADMIN_SECRET_PATH;
  else process.env.ADMIN_SECRET_PATH = previousAdminSecretPath;
  if (previousAdminSecretToken === undefined)
    delete process.env.ADMIN_SECRET_TOKEN;
  else process.env.ADMIN_SECRET_TOKEN = previousAdminSecretToken;
  await pool.end();
  await owner.end();
});

function rawRequest(path, { method = "GET", user, body, rawBody, headers = {} } = {}) {
  const data = rawBody ?? (body === undefined ? undefined : JSON.stringify(body));
  const requestHeaders = {
    Origin: "https://sendflow-test.invalid",
    ...(user ? { Cookie: `__Host-sendflow_session=${tokens[user]}` } : {}),
    ...(data ? { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(data) } : {}),
    ...headers,
  };
  if (isAdminApiRequestPath(path)) {
    const existingCookie = headerValue(requestHeaders, "cookie");
    const gateCookie = `${ADMIN_GATE_COOKIE}=${createAdminGateCookieValue(
      isolatedAdminSecretToken,
    )}`;
    for (const key of Object.keys(requestHeaders)) {
      if (key.toLowerCase() === "cookie") delete requestHeaders[key];
    }
    requestHeaders.Cookie = [existingCookie, gateCookie].filter(Boolean).join("; ");
  }
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1", port: server.address().port, path, method,
      headers: requestHeaders,
    }, (res) => {
      let text = "";
      res.setEncoding("utf8"); res.on("data", (chunk) => { text += chunk; });
      res.on("end", () => resolve({ status: res.statusCode, text, headers: res.headers }));
    });
    req.on("error", reject); req.end(data);
  });
}

function headerValue(headers, name) {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name.toLowerCase());
  return entry?.[1];
}

function nextSyntheticRequesterIp() {
  syntheticRequesterSequence += 1;
  return `198.51.100.${((syntheticRequesterSequence - 1) % 254) + 1}`;
}

async function request(path, options = {}) {
  const { method = "GET", user, headers = {}, skipTurnstile = false } = options;
  if (["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase())) {
    return rawRequest(path, options);
  }

  let requestBody = options.body;
  let action;
  if (path === "/api/auth/sign-in") action = "login";
  else if (path === "/api/auth/register") action = "signup";
  else if (path === "/api/auth/reset-password") action = "password_reset";
  else if (path === "/api/auth/send-otp" && options.body?.purpose === "signup") action = "signup";
  else if (path === "/api/auth/send-otp" && options.body?.purpose === "password_reset") action = "password_reset";
  if (
    action
    && !skipTurnstile
    && requestBody && typeof requestBody === "object"
    && !Object.hasOwn(requestBody, "turnstileToken")
  ) {
    const token = `isolated-${randomUUID()}`;
    turnstileActions.set(token, action);
    requestBody = { ...requestBody, turnstileToken: token };
  }

  const suppliedCookie = headerValue(headers, "cookie")
    ?? (user ? `__Host-sendflow_session=${tokens[user]}` : undefined);
  const suppliedOrigin = headerValue(headers, "origin") ?? "https://sendflow-test.invalid";
  const requesterIp = headerValue(headers, "x-forwarded-for")
    ?? nextSyntheticRequesterIp();
  const bootstrap = await rawRequest("/api/auth/session", {
    method: "GET",
    headers: {
      Origin: suppliedOrigin,
      "X-Forwarded-For": requesterIp,
      ...(suppliedCookie ? { Cookie: suppliedCookie } : {}),
    },
  });
  const csrfToken = bootstrap.headers["x-csrf-token"];
  if (typeof csrfToken !== "string") {
    throw new Error("The isolated API did not issue a CSRF token");
  }

  const csrfCookie = (bootstrap.headers["set-cookie"] ?? [])
    .find((cookie) => cookie.startsWith("__Host-sendflow_csrf="))
    ?.split(";")[0];
  const cookieParts = [suppliedCookie, csrfCookie].filter(Boolean);
  const requestHeaders = { ...headers };
  for (const key of Object.keys(requestHeaders)) {
    if (["cookie", "x-csrf-token"].includes(key.toLowerCase())) delete requestHeaders[key];
  }
  if (!headerValue(requestHeaders, "x-forwarded-for")) {
    requestHeaders["X-Forwarded-For"] = requesterIp;
  }
  requestHeaders.Cookie = cookieParts.join("; ");
  requestHeaders["X-CSRF-Token"] = csrfToken;
  return rawRequest(path, { ...options, body: requestBody, headers: requestHeaders });
}

async function createLinkFlowReconciliationFixture(
  merchantId,
  { confirmed = true, walletCurrency = "XOF" } = {},
) {
  const providerCode = "fixture-linkflow-reconciliation";
  await owner.query(`INSERT INTO sf_payment_aggregators
    (code,name,enabled,created_by,updated_by)
    VALUES($1,'LinkFlow reconciliation fixture',false,'fixture','fixture')
    ON CONFLICT (code) DO NOTHING`, [providerCode]);
  await owner.query(`INSERT INTO sf_users(id,status,phone_verified_at,display_name)
    VALUES($1::text,'active',now(),$1::varchar)`, [merchantId]);
  await owner.query("INSERT INTO sf_wallets(user_id,balance_minor,currency) VALUES($1,100,$2)", [
    merchantId,
    walletCurrency,
  ]);

  const paymentLinkId = randomUUID();
  const intentId = randomUUID();
  const transactionId = randomUUID();
  const amountMinor = 1_000;
  const feeMinor = 100;
  const publicToken = randomBytes(32).toString("base64url");
  const linkRequestHash = createHash("sha256").update(`link-${merchantId}`).digest("hex");
  await owner.query(`INSERT INTO sf_customer_payment_links
    (id,user_id,public_token,idempotency_key,request_hash,currency,amount_minor,link_name,
     description,payment_method,source,maximum_uses,usage_count,status)
    VALUES($1,$2,$3,$4,$5,'XOF',$6,'Fixture link','Fixture payment link','mobile_money',
      'linkflow',1,1,'exhausted')`,
  [paymentLinkId, merchantId, publicToken, randomUUID(), linkRequestHash, amountMinor]);
  await owner.query(`INSERT INTO sf_transactions
    (id,user_id,kind,status,sender_phone,recipient_phone,currency,amount_minor,fee_minor,reference,idempotency_key)
    VALUES($1,$2,'deposit','pending',$3,$4,'XOF',$5,$6,$7,$8)`,
  [
    transactionId,
    merchantId,
    encryptSensitiveData("+2250102030405", "transaction-sender-phone"),
    encryptSensitiveData("+2250506070809", "transaction-recipient-phone"),
    amountMinor,
    feeMinor,
    `LF-${randomUUID()}`,
    randomUUID(),
  ]);
  await owner.query(`INSERT INTO sf_payment_intents
    (id,transaction_id,provider_code,request_hash,kind,currency,amount_minor,fee_minor,fee_payer,
     sender_total_minor,recipient_total_minor,state)
    VALUES($1,$2,$3,$4,'deposit','XOF',$5::bigint,$6::bigint,'recipient',$5::bigint,$5::bigint-$6::bigint,'created')`,
  [intentId, transactionId, providerCode, createHash("sha256").update(`intent-${merchantId}`).digest("hex"), amountMinor, feeMinor]);
  await owner.query(`INSERT INTO sf_customer_payment_link_payments
    (payment_link_id,intent_id,idempotency_key,request_hash,poll_token_hash,merchant_name,
     payer_first_name_encrypted,payer_last_name_encrypted)
    VALUES($1,$2,$3,$4,$5,'Fixture merchant',$6,$7)`,
  [
    paymentLinkId,
    intentId,
    randomUUID(),
    createHash("sha256").update(`request-${merchantId}`).digest("hex"),
    createHash("sha256").update(`poll-${merchantId}`).digest("hex"),
    encryptSensitiveData("Payer", "linkflow-payer-name"),
    encryptSensitiveData("Fixture", "linkflow-payer-name"),
  ]);
  await owner.query(`UPDATE sf_payment_intents SET state='collecting' WHERE id=$1`, [intentId]);
  const attemptId = randomUUID();
  const operationReference = `LF${randomBytes(10).toString("hex")}`.toUpperCase();
  await owner.query(`INSERT INTO sf_payment_attempts
    (id,intent_id,direction,country_code,channel_id,operation_reference,amount_minor,currency,status)
    VALUES($1,$2,'payin','ci','fixture-channel',$3,$4,'XOF','prepared')`,
  [attemptId, intentId, operationReference, amountMinor]);
  const providerReference = `fixture-provider-${randomUUID()}`;
  const providerReferenceHash = createHash("sha256").update(providerReference).digest("hex");
  await owner.query(`UPDATE sf_payment_attempts
    SET status='dispatching',provider_reference=$2,provider_reference_hash=$3 WHERE id=$1`,
  [attemptId, encryptSensitiveData(providerReference, "provider-reference"), providerReferenceHash]);
  await owner.query("UPDATE sf_payment_attempts SET status='pending' WHERE id=$1", [attemptId]);
  if (confirmed) {
    const confirmationId = randomUUID();
    await owner.query(`INSERT INTO sf_payment_confirmations
      (id,attempt_id,event_fingerprint,source,provider_status,provider_reference_hash,
       amount_minor,currency,encrypted_payload,verified_at)
      VALUES($1,$2,$3,'provider_status','succeeded',$4,$5,'XOF',$6,now())`,
    [
      confirmationId,
      attemptId,
      createHash("sha256").update(`event-${merchantId}`).digest("hex"),
      providerReferenceHash,
      amountMinor,
      encryptSensitiveData(JSON.stringify({ status: "succeeded" }), "payment-confirmation-payload"),
    ]);
    await owner.query(`UPDATE sf_payment_attempts
      SET status='succeeded',final_confirmation_id=$2 WHERE id=$1`,
    [attemptId, confirmationId]);
  }
  await owner.query("UPDATE sf_payment_intents SET state='uncertain' WHERE id=$1", [intentId]);
  await owner.query("UPDATE sf_users SET status='suspended',phone_verified_at=NULL WHERE id=$1", [merchantId]);
  return { intentId, transactionId, paymentLinkId, merchantId };
}

function makeTurnstileToken(action, response) {
  const token = `scenario-${randomUUID()}`;
  turnstileActions.set(token, action);
  if (response) turnstileResponses.set(token, response);
  return token;
}

function logoRequest(path, { method = "GET", body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: "127.0.0.1",
      port: logoServer.address().port,
      path,
      method,
      headers: {
        ...(body ? { "Content-Length": body.length } : {}),
        ...headers,
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolve({
        status: res.statusCode,
        headers: res.headers,
        body: Buffer.concat(chunks),
      }));
    });
    req.on("error", reject);
    req.end(body);
  });
}

test("operator logos validate, store bytes in the database, use version checks, and serve safely from the public catalog", async () => {
  const png = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000b49444154789c636000020000050001a5f645400000000049454e44ae426082",
    "hex",
  );
  const adminPrefix = "/api/admin/operators/fixture-source/logo";
  const response = await logoRequest(`${adminPrefix}/1`, {
    method: "PUT",
    body: png,
    headers: {
      "Content-Type": "image/png",
      Origin: "https://sendflow-test.invalid",
      "X-Fixture-Admin": "authorized",
    },
  });
  assert.equal(response.status, 200);
  const managed = JSON.parse(response.body.toString("utf8"));
  assert.equal(managed.logoUrl, "/api/operators/fixture-source/logo?v=2");

  const stored = await owner.query(
    "SELECT logo_data, logo_content_type, version FROM sf_operator_catalog WHERE operator_id='fixture-source'",
  );
  assert.deepEqual(stored.rows[0].logo_data, png);
  assert.equal(stored.rows[0].logo_content_type, "image/png");
  assert.equal(stored.rows[0].version, 2);

  const pricingResponse = await logoRequest("/api/pricing");
  assert.equal(pricingResponse.status, 200);
  const pricing = JSON.parse(pricingResponse.body.toString("utf8"));
  const sourceOperator = pricing.operators.find((item) => item.id === "fixture-source");
  assert.equal(sourceOperator.logoUrl, managed.logoUrl);
  assert.equal(sourceOperator.fees.deposit, 0.0125);
  assert.equal(pricingResponse.body.includes(png.toString("base64")), false);

  const publicLogo = await logoRequest(managed.logoUrl);
  assert.equal(publicLogo.status, 200);
  assert.equal(publicLogo.headers["content-type"], "image/png");
  assert.equal(publicLogo.headers["x-content-type-options"], "nosniff");
  assert.deepEqual(publicLogo.body, png);
  const cachedLogo = await logoRequest(managed.logoUrl, {
    headers: { "If-None-Match": publicLogo.headers.etag },
  });
  assert.equal(cachedLogo.status, 304);

  const invalidImage = await logoRequest(`${adminPrefix}/2`, {
    method: "PUT",
    body: Buffer.from("not an image"),
    headers: {
      "Content-Type": "image/png",
      Origin: "https://sendflow-test.invalid",
      "X-Fixture-Admin": "authorized",
    },
  });
  assert.equal(invalidImage.status, 400);
  const unsupportedType = await logoRequest(`${adminPrefix}/2`, {
    method: "PUT",
    body: Buffer.from("<svg></svg>"),
    headers: {
      "Content-Type": "image/svg+xml",
      Origin: "https://sendflow-test.invalid",
      "X-Fixture-Admin": "authorized",
    },
  });
  assert.equal(unsupportedType.status, 415);
  const oversized = await logoRequest(`${adminPrefix}/2`, {
    method: "PUT",
    body: Buffer.alloc(512 * 1024 + 1, 0),
    headers: {
      "Content-Type": "image/png",
      Origin: "https://sendflow-test.invalid",
      "X-Fixture-Admin": "authorized",
    },
  });
  assert.equal(oversized.status, 413);
  const staleVersion = await logoRequest(`${adminPrefix}/1`, {
    method: "PUT",
    body: png,
    headers: {
      "Content-Type": "image/png",
      Origin: "https://sendflow-test.invalid",
      "X-Fixture-Admin": "authorized",
    },
  });
  assert.equal(staleVersion.status, 409);

  const removed = await logoRequest(`${adminPrefix}/2`, {
    method: "DELETE",
    headers: {
      Origin: "https://sendflow-test.invalid",
      "X-Fixture-Admin": "authorized",
    },
  });
  assert.equal(removed.status, 200);
  assert.equal(JSON.parse(removed.body.toString("utf8")).logoUrl, null);
  const removedImage = await logoRequest(managed.logoUrl);
  assert.equal(removedImage.status, 404);
  const audits = await owner.query(
    "SELECT count(*)::int AS count FROM sf_admin_audit_logs WHERE admin_user_id='fixture-admin' AND action='update_operator_logo'",
  );
  assert.equal(audits.rows[0].count, 2);

  const unauthorized = await request(`${adminPrefix}/3`, {
    method: "PUT",
    rawBody: png,
    headers: { "Content-Type": "image/png", Origin: "https://sendflow-test.invalid" },
  });
  assert.equal(unauthorized.status, 401);
});

const adjustment = (extra = {}) => ({
  direction: "debit", amountMinor: 1, expectedBalanceMinor: 100,
  reason: "Isolated financial integrity test", idempotencyKey: randomUUID(), ...extra,
});

test("direct private API access requires server authentication; foreign transactions remain inaccessible", async () => {
  assert.equal((await request("/api/me")).status, 401);
  assert.equal((await request(`/api/me/transactions/${transactions["fixture-a"]}`, { user: "fixture-a" })).status, 200);
  assert.equal((await request(`/api/me/transactions/${transactions["fixture-b"]}`, { user: "fixture-a" })).status, 404);
  assert.equal((await request("/api/me/transfer-quote", { method: "POST", body: {} })).status, 401);
});
test("browser flags cannot unlock the administrator or forge a payment status", async () => {
  const before = await owner.query("SELECT status FROM sf_transactions WHERE id=$1", [transactions["fixture-a"]]);
  assert.equal((await request("/api/admin/overview", { user: "fixture-a" })).status, 401);
  assert.equal((await request("/api/admin/users/fixture-a/wallet-adjustments", {
    user: "fixture-a", method: "POST", body: { isAdmin: true, ...adjustment() },
    headers: { Origin: "https://sendflow-test.invalid" },
  })).status, 401);
  assert.equal((await request(`/api/me/transactions/${transactions["fixture-a"]}`, {
    user: "fixture-a", method: "PATCH", body: { status: "succeeded" },
  })).status, 404);
  assert.deepEqual((await owner.query("SELECT status FROM sf_transactions WHERE id=$1",
    [transactions["fixture-a"]])).rows, before.rows);
});
test("direct quotes ignore forged prices, reject limits and locked sessions, then enforce the HTTP quota", async () => {
  const body = { kind: "inter-network", amountMinor: 10_000, senderPaysFees: true,
    sourceOperatorId: "fixture-source", destinationOperatorId: "fixture-destination",
    senderPhone: "+2250000000000", recipientPhone: "+2250000000001",
    feeMinor: 0, totalDebitMinor: 1, userId: "fixture-b", status: "succeeded" };
  const quote = await request("/api/me/transfer-quote", { method: "POST", user: "fixture-a", body });
  assert.equal(quote.status, 200);
  assert.equal(JSON.parse(quote.text).feeMinor, 200);
  assert.equal(JSON.parse(quote.text).totalDebitMinor, 10_200);
  assert.equal((await request("/api/me/transfer-quote", { method: "POST", user: "fixture-a",
    body: { ...body, amountMinor: 150_001 } })).status, 409);
  await owner.query("UPDATE sf_customer_sessions SET pin_verified_until=NULL WHERE user_id='fixture-b'");
  assert.equal((await request("/api/me/transfer-quote", { method: "POST", user: "fixture-b", body })).status, 403);
  const attempts = await Promise.all(Array.from({ length: 65 }, () =>
    request("/api/me/transfer-quote", { method: "POST", user: "fixture-a", body })));
  const statusCounts = attempts.reduce((counts, response) => {
    counts[response.status] = (counts[response.status] ?? 0) + 1;
    return counts;
  }, {});
  assert.deepEqual(statusCounts, { 200: 58, 429: 7 });
  assert.equal(attempts.find((r) => r.status === 429).headers["retry-after"], "60");
  assert.equal((await owner.query("SELECT count(*) FROM sf_transactions")).rows[0].count, "3");
  await owner.query("UPDATE sf_api_request_limits SET window_started_at=now()-interval '2 minutes'");
});
test("SQL row locks reject concurrent stale balances without a second debit", async () => {
  const results = await Promise.allSettled(Array.from({ length: 40 }, () =>
    executeAdminWalletAdjustment("fixture-admin", "fixture-wallet", adjustment())));
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  for (const r of results.filter((r) => r.status === "rejected")) assert.equal(r.reason.statusCode, 409);
  assert.equal(Number((await owner.query("SELECT balance_minor FROM sf_wallets WHERE user_id='fixture-wallet'")).rows[0].balance_minor), 99);
});
test("payout reservations serialize against one SendFlow wallet and cannot exceed its balance", async () => {
  const merchantUserId = "fixture-payout";
  await owner.query("INSERT INTO sf_users(id,status,phone_verified_at) VALUES($1,'active',now())", [merchantUserId]);
  await owner.query("INSERT INTO sf_wallets(user_id,balance_minor,currency) VALUES($1,100,'XOF')", [merchantUserId]);
  await owner.query("UPDATE sf_countries SET payout_enabled=true WHERE country_code='ci'");
  await owner.query("UPDATE sf_operator_catalog SET payout_enabled=true WHERE operator_id='fixture-source'");

  const publicKey = `sfpk_test_${randomBytes(32).toString("base64url")}`;
  const secretKey = `sfsk_test_${randomBytes(32).toString("base64url")}`;
  const [apiKey] = (await owner.query(`INSERT INTO sf_developer_api_keys
    (user_id,label,public_key,public_key_prefix,public_key_hash,secret_key_prefix,secret_key_hash)
    VALUES($1,'isolated payout fixture',$2,'sfpk_test_fixture1',$3,'sfsk_test_fixture1',$4)
    RETURNING id`, [
    merchantUserId,
    publicKey,
    createHash("sha256").update(publicKey).digest("hex"),
    createHash("sha256").update(secretKey).digest("hex"),
  ])).rows;
  const encryptedPhone = "sfenc-v2.primary.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAA.AA";
  const phoneHash = createHash("sha256").update("+2250102030405").digest("hex");
  const requestIds = [];
  for (let index = 0; index < 2; index += 1) {
    const id = randomUUID();
    requestIds.push(id);
    const reference = `SFPO${randomBytes(8).toString("hex").toUpperCase()}`;
    const requestHash = createHash("sha256").update(`payout-fixture-${index}`).digest("hex");
    await owner.query(`INSERT INTO sf_payout_requests (
      id,reference,merchant_user_id,api_key_id,wallet_id,idempotency_key,request_hash,
      country_code,operator_id,beneficiary_phone_encrypted,beneficiary_phone_hash,
      amount_minor,currency,fee_rate_units,fee_payer,fee_minor,total_debit_minor,
      beneficiary_amount_minor,pricing_version,status,reservation_state
    ) SELECT $1,$2,$3,$4,w.id,$5,$6,'ci','fixture-source',$7,$8,80,'XOF',0,'merchant',0,80,80,1,'created','none'
      FROM sf_wallets AS w WHERE w.user_id=$3`, [
      id,
      reference,
      merchantUserId,
      apiKey.id,
      randomUUID(),
      requestHash,
      encryptedPhone,
      phoneHash,
    ]);
  }
  await owner.query(`UPDATE sf_payout_requests SET status='validated',updated_at=now()
    WHERE merchant_user_id=$1`, [merchantUserId]);

  async function reserve(requestId) {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`UPDATE sf_payout_requests
        SET status='funds_reserved',reservation_state='active',reserved_at=now(),updated_at=now()
        WHERE id=$1`, [requestId]);
      await client.query("COMMIT");
      return true;
    } catch (error) {
      await client.query("ROLLBACK");
      if (error?.code === "23514") return false;
      throw error;
    } finally {
      client.release();
    }
  }

  const outcomes = await Promise.all(requestIds.map((id) => reserve(id)));
  assert.equal(outcomes.filter(Boolean).length, 1);
  assert.equal(outcomes.filter((accepted) => !accepted).length, 1);
  const wallet = (await owner.query(`SELECT w.balance_minor,
    (SELECT coalesce(sum(p.total_debit_minor),0) FROM sf_payout_requests p
      WHERE p.wallet_id=w.id AND p.reservation_state='active') AS payout_reserved
    FROM sf_wallets w WHERE w.user_id=$1`, [merchantUserId])).rows[0];
  assert.equal(Number(wallet.balance_minor), 100);
  assert.equal(Number(wallet.payout_reserved), 80);
  assert.ok(Number(wallet.balance_minor) - Number(wallet.payout_reserved) >= 0);
  const reservationTotal = (await owner.query(`SELECT reserved_minor
    FROM sf_wallet_reservation_totals r
    JOIN sf_wallets w ON w.id=r.wallet_id
    WHERE w.user_id=$1`, [merchantUserId])).rows[0];
  assert.equal(Number(reservationTotal.reserved_minor), 80);
  const activePayout = (await owner.query(`SELECT id FROM sf_payout_requests
    WHERE merchant_user_id=$1 AND reservation_state='active'`, [merchantUserId])).rows[0];
  await assert.rejects(owner.query(`UPDATE sf_payout_requests
    SET status='succeeded',reservation_state='consumed' WHERE id=$1`, [activePayout.id]),
  (error) => error.code === "23514");
  await assert.rejects(owner.query(`UPDATE sf_wallets SET balance_minor=79
    WHERE user_id=$1`, [merchantUserId]), (error) => error.code === "23514");
  await owner.query(`UPDATE sf_payout_requests
    SET status='cancelled',reservation_state='released',updated_at=now()
    WHERE id=$1`, [activePayout.id]);
  const releasedTotal = (await owner.query(`SELECT reserved_minor
    FROM sf_wallet_reservation_totals r
    JOIN sf_wallets w ON w.id=r.wallet_id
    WHERE w.user_id=$1`, [merchantUserId])).rows[0];
  assert.equal(Number(releasedTotal.reserved_minor), 0);
});

test("payout service rechecks reservations after locking and returns a clear funds refusal", async () => {
  const merchantUserId = "fixture-payout-service";
  await owner.query("INSERT INTO sf_users(id,status,phone_verified_at) VALUES($1,'active',now())", [merchantUserId]);
  await owner.query("INSERT INTO sf_wallets(user_id,balance_minor,currency) VALUES($1,500,'XOF')", [merchantUserId]);
  await owner.query("UPDATE sf_countries SET payout_enabled=true WHERE country_code='ci'");
  await owner.query(`INSERT INTO sf_operator_catalog
    (operator_id,country_code,name,short_name,initials,brand,enabled,payout_enabled,
     deposit_enabled,inter_network_enabled,international_enabled,created_by,updated_by)
    VALUES('mtn-ci','ci','Fixture MTN','MTN','MT','generic',true,true,true,true,true,'fixture','fixture')
    ON CONFLICT DO NOTHING`);
  await owner.query("UPDATE sf_operator_catalog SET enabled=true,payout_enabled=true WHERE operator_id='mtn-ci'");

  const publicKey = `sfpk_test_${randomBytes(32).toString("base64url")}`;
  const secretKey = `sfsk_test_${randomBytes(32).toString("base64url")}`;
  const [apiKey] = (await owner.query(`INSERT INTO sf_developer_api_keys
    (user_id,label,public_key,public_key_prefix,public_key_hash,secret_key_prefix,secret_key_hash)
    VALUES($1,'isolated payout service',$2,'sfpk_test_fixture1',$3,'sfsk_test_fixture1',$4)
    RETURNING id`, [
    merchantUserId,
    publicKey,
    createHash("sha256").update(publicKey).digest("hex"),
    createHash("sha256").update(secretKey).digest("hex"),
  ])).rows;

  const providerReference = `fixture-${randomUUID()}`;
  let fakeProviderCalls = 0;
  const savedFetch = globalThis.fetch;
  const savedEnvironment = Object.fromEntries([
    "NODE_ENV", "SENDFLOW_DATABASE_TARGET", "FEEXPAY_EXECUTION_HOST", "FEEXPAY_MODE",
    "FEEXPAY_API_KEY", "FEEXPAY_SHOP_ID",
  ].map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    NODE_ENV: "production",
    SENDFLOW_DATABASE_TARGET: "production",
    FEEXPAY_EXECUTION_HOST: "plesk",
    FEEXPAY_MODE: "live",
    FEEXPAY_API_KEY: "fixture-provider-key",
    FEEXPAY_SHOP_ID: "fixture-provider-shop",
  });
  globalThis.fetch = async (input, init) => {
    fakeProviderCalls += 1;
    const url = new URL(String(input));
    if (url.pathname === "/api/payouts/public/mtn_ci" && init?.method === "POST") {
      const requestBody = JSON.parse(String(init.body));
      return new Response(JSON.stringify({
        reference: providerReference,
        status: "PENDING",
        amount: requestBody.amount,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname === `/api/payouts/status/public/${providerReference}` && init?.method === "GET") {
      return new Response(JSON.stringify({
        reference: providerReference,
        status: "PENDING",
        amount: 300,
        phoneNumber: "2250102030405",
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("Unexpected provider request in isolated payout test");
  };

  const configuration = {
    country: {
      countryCode: "ci", phonePrefix: "+225", minPhoneDigits: 8, maxPhoneDigits: 10,
      enabled: true, payoutEnabled: true,
    },
    operator: { operatorId: "mtn-ci", countryCode: "ci", enabled: true, payoutEnabled: true },
    feePercent: 0,
    pricingVersion: 1,
    minimumPayoutMinor: 200,
    maximumTransferMinor: 1_000_000,
    maximumPayoutDailyMinor: 1_000_000,
    executionRouteEnabled: true,
    routedAggregatorCode: "feexpay",
  };
  const input = (amountMinor, idempotencyKey) => ({
    merchantUserId,
    apiKeyId: apiKey.id,
    idempotencyKey,
    merchantReference: null,
    amountMinor,
    countryCode: "ci",
    operatorId: "mtn-ci",
    currency: "XOF",
    feePayer: "merchant",
    beneficiaryPhone: "+2250102030405",
    beneficiaryName: null,
    configuration,
    feePercent: 0,
    pricingVersion: 1,
    feeMinor: 0,
    totalDebitMinor: amountMinor,
    beneficiaryAmountMinor: amountMinor,
  });

  let results;
  try {
    results = await Promise.allSettled([
      createAndDispatchPayout(input(300, randomUUID())),
      createAndDispatchPayout(input(250, randomUUID())),
    ]);
  } finally {
    globalThis.fetch = savedFetch;
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const fulfilled = results.filter((result) => result.status === "fulfilled");
  const rejected = results.filter((result) => result.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.statusCode, 422);
  assert.match(rejected[0].reason.message, /solde disponible.*réservés/i);
  assert.equal(fakeProviderCalls, 2, "only the single accepted payout reaches the mocked provider");

  const rows = await owner.query(`SELECT status,reservation_state,total_debit_minor
    FROM sf_payout_requests WHERE merchant_user_id=$1`, [merchantUserId]);
  assert.equal(rows.rows.length, 1);
  assert.equal(rows.rows[0].reservation_state, "active");
  assert.equal(Number(rows.rows[0].total_debit_minor), 300);
  assert.equal(Number((await owner.query("SELECT balance_minor FROM sf_wallets WHERE user_id=$1",
    [merchantUserId])).rows[0].balance_minor), 500);

  const databaseError = Object.assign(new Error("Insufficient unreserved wallet funds"), { code: "23514" });
  const mapped = payoutReservationError({ cause: { cause: databaseError } });
  assert.equal(mapped.statusCode, 422);
  assert.equal(payoutReservationError(Object.assign(new Error("different constraint"), { code: "23514" })), null);
});

test("confirmed payout with an unavailable debit enters visible reconciliation and later settles once", async () => {
  const merchantUserId = "fixture-payout-reconcile";
  await owner.query("INSERT INTO sf_users(id,status,phone_verified_at) VALUES($1,'active',now())", [merchantUserId]);
  await owner.query("INSERT INTO sf_wallets(user_id,balance_minor,currency) VALUES($1,500,'XOF')", [merchantUserId]);
  const publicKey = `sfpk_test_${randomBytes(32).toString("base64url")}`;
  const secretKey = `sfsk_test_${randomBytes(32).toString("base64url")}`;
  const [apiKey] = (await owner.query(`INSERT INTO sf_developer_api_keys
    (user_id,label,public_key,public_key_prefix,public_key_hash,secret_key_prefix,secret_key_hash)
    VALUES($1,'isolated payout reconciliation',$2,'sfpk_test_fixture2',$3,'sfsk_test_fixture2',$4)
    RETURNING id`, [
    merchantUserId,
    publicKey,
    createHash("sha256").update(publicKey).digest("hex"),
    createHash("sha256").update(secretKey).digest("hex"),
  ])).rows;
  const providerReference = `fixture-${randomUUID()}`;
  let reduceBalanceOnStatus = true;
  const providerCalls = [];
  const savedFetch = globalThis.fetch;
  const savedEnvironment = Object.fromEntries([
    "NODE_ENV", "SENDFLOW_DATABASE_TARGET", "FEEXPAY_EXECUTION_HOST", "FEEXPAY_MODE",
    "FEEXPAY_API_KEY", "FEEXPAY_SHOP_ID",
  ].map((key) => [key, process.env[key]]));
  Object.assign(process.env, {
    NODE_ENV: "production",
    SENDFLOW_DATABASE_TARGET: "production",
    FEEXPAY_EXECUTION_HOST: "plesk",
    FEEXPAY_MODE: "live",
    FEEXPAY_API_KEY: "fixture-provider-key",
    FEEXPAY_SHOP_ID: "fixture-provider-shop",
  });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    providerCalls.push({ method: init?.method ?? "GET", path: url.pathname });
    if (url.pathname === "/api/payouts/public/mtn_ci" && init?.method === "POST") {
      return new Response(JSON.stringify({
        reference: providerReference, status: "PENDING", amount: 300,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    if (url.pathname === `/api/payouts/status/public/${providerReference}` && init?.method === "GET") {
      if (reduceBalanceOnStatus) {
        reduceBalanceOnStatus = false;
        await owner.query("ALTER TABLE public.sf_wallets DISABLE TRIGGER ALL");
        try {
          await owner.query("UPDATE sf_wallets SET balance_minor=250 WHERE user_id=$1", [merchantUserId]);
        } finally {
          await owner.query("ALTER TABLE public.sf_wallets ENABLE TRIGGER ALL");
        }
      }
      return new Response(JSON.stringify({
        reference: providerReference,
        status: "SUCCESSFUL",
        amount: 300,
        phoneNumber: "2250102030405",
        // FeexPay's documented v2 payout status omits currency.
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("Unexpected provider request in isolated payout reconciliation test");
  };

  const configuration = {
    country: {
      countryCode: "ci", phonePrefix: "+225", minPhoneDigits: 8, maxPhoneDigits: 10,
      enabled: true, payoutEnabled: true,
    },
    operator: { operatorId: "mtn-ci", countryCode: "ci", enabled: true, payoutEnabled: true },
    feePercent: 0,
    pricingVersion: 1,
    minimumPayoutMinor: 200,
    maximumTransferMinor: 1_000_000,
    maximumPayoutDailyMinor: 1_000_000,
    executionRouteEnabled: true,
    routedAggregatorCode: "feexpay",
  };
  const result = await createAndDispatchPayout({
    merchantUserId,
    apiKeyId: apiKey.id,
    idempotencyKey: randomUUID(),
    merchantReference: null,
    amountMinor: 300,
    countryCode: "ci",
    operatorId: "mtn-ci",
    currency: "XOF",
    feePayer: "merchant",
    beneficiaryPhone: "+2250102030405",
    beneficiaryName: null,
    configuration,
    feePercent: 0,
    pricingVersion: 1,
    feeMinor: 0,
    totalDebitMinor: 300,
    beneficiaryAmountMinor: 300,
  }).finally(() => {
    globalThis.fetch = savedFetch;
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  assert.equal(result.kind, "created");

  let payout = (await owner.query(`SELECT id,status,failure_code,reservation_state,final_confirmation_id
    FROM sf_payout_requests WHERE merchant_user_id=$1`, [merchantUserId])).rows[0];
  assert.equal(payout.failure_code, "settlement_balance_unavailable");
  assert.deepEqual(providerCalls, [
    { method: "POST", path: "/api/payouts/public/mtn_ci" },
    { method: "GET", path: `/api/payouts/status/public/${providerReference}` },
  ]);
  assert.equal(payout.status, "uncertain");
  assert.equal(payout.reservation_state, "active");
  assert.equal(payout.final_confirmation_id, null);
  assert.equal((await owner.query("SELECT count(*) FROM sf_payout_confirmations WHERE payout_request_id=$1",
    [payout.id])).rows[0].count, "0");
  assert.equal((await owner.query("SELECT count(*) FROM sf_wallet_ledger WHERE user_id=$1 AND idempotency_key LIKE 'payout:%'",
    [merchantUserId])).rows[0].count, "0");
  assert.equal((await owner.query(`SELECT count(*) FROM sf_payout_state_events
    WHERE payout_request_id=$1 AND reason_code='settlement_balance_unavailable'`, [payout.id])).rows[0].count, "1");

  await owner.query("UPDATE sf_wallets SET balance_minor=500 WHERE user_id=$1", [merchantUserId]);
  process.env.NODE_ENV = "production";
  process.env.SENDFLOW_DATABASE_TARGET = "production";
  process.env.FEEXPAY_EXECUTION_HOST = "plesk";
  process.env.FEEXPAY_MODE = "live";
  process.env.FEEXPAY_API_KEY = "fixture-provider-key";
  process.env.FEEXPAY_SHOP_ID = "fixture-provider-shop";
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === `/api/payouts/status/public/${providerReference}` && init?.method === "GET") {
      return new Response(JSON.stringify({
        reference: providerReference, status: "SUCCESSFUL", amount: 300,
        phoneNumber: "2250102030405",
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    throw new Error("Unexpected provider request during isolated payout recovery");
  };
  try {
    await reconcilePayout(payout.id, true);
  } finally {
    globalThis.fetch = savedFetch;
    for (const [key, value] of Object.entries(savedEnvironment)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  payout = (await owner.query(`SELECT status,failure_code,reservation_state,final_confirmation_id,ledger_entry_id
    FROM sf_payout_requests WHERE id=$1`, [payout.id])).rows[0];
  assert.equal(payout.status, "succeeded");
  assert.equal(payout.failure_code, null);
  assert.equal(payout.reservation_state, "consumed");
  assert.ok(payout.final_confirmation_id);
  assert.ok(payout.ledger_entry_id);
  assert.equal(Number((await owner.query("SELECT balance_minor FROM sf_wallets WHERE user_id=$1",
    [merchantUserId])).rows[0].balance_minor), 200);
  assert.equal((await owner.query("SELECT count(*) FROM sf_wallet_ledger WHERE id=$1",
    [payout.ledger_entry_id])).rows[0].count, "1");
});
test("LinkFlow reconciliation only credits exact provider-confirmed payments once", async () => {
  const confirmed = await createLinkFlowReconciliationFixture("linkflow-fixture-confirmed");
  const unresolved = await createLinkFlowReconciliationFixture(
    "linkflow-fixture-unresolved",
    { confirmed: false },
  );
  const currencyMismatch = await createLinkFlowReconciliationFixture(
    "linkflow-fixture-currency-mismatch",
    { walletCurrency: "XAF" },
  );
  const page = await listAdminLinkFlowReconciliation(1, 20);
  const confirmedItem = page.items.find((item) => item.paymentIntentId === confirmed.intentId);
  assert.ok(confirmedItem);
  assert.equal(confirmedItem.blocker, "merchant_inactive");
  assert.equal(confirmedItem.creditMinor, 900);
  assert.equal(page.items.some((item) => item.paymentIntentId === unresolved.intentId), false);
  const mismatchItem = page.items.find((item) => item.paymentIntentId === currencyMismatch.intentId);
  assert.equal(mismatchItem?.blocker, "wallet_currency_mismatch");
  await assert.rejects(
    creditConfirmedLinkFlowPayment(unresolved.intentId, "fixture-admin", "Confirmed manual review"),
    (error) => error.statusCode === 409,
  );
  await assert.rejects(
    creditConfirmedLinkFlowPayment(currencyMismatch.intentId, "fixture-admin", "Currency mismatch review"),
    (error) => error.statusCode === 409,
  );

  const unauthorizedRead = await rawRequest("/api/admin/linkflow-reconciliation");
  assert.equal(unauthorizedRead.status, 401);
  const unauthorizedCredit = await request(
    `/api/admin/linkflow-reconciliation/${confirmed.intentId}/credit`,
    {
      method: "POST",
      body: { reason: "Confirmed manual review", confirmation: "CREDITER" },
    },
  );
  assert.equal(unauthorizedCredit.status, 401);

  const results = await Promise.all(Array.from({ length: 12 }, () =>
    creditConfirmedLinkFlowPayment(confirmed.intentId, "fixture-admin", "Confirmed manual review")));
  assert.equal(results.filter((result) => !result.duplicate).length, 1);
  assert.equal(results.filter((result) => result.duplicate).length, 11);
  assert.equal(results[0].creditMinor, 900);
  const wallet = (await owner.query(`SELECT balance_minor,unverified_received_minor,status
    FROM sf_wallets WHERE user_id=$1`, [confirmed.merchantId])).rows[0];
  assert.equal(Number(wallet.balance_minor), 1_000);
  assert.equal(Number(wallet.unverified_received_minor), 900);
  assert.equal(wallet.status, "active");
  const settled = (await owner.query(`SELECT i.state,i.ledger_entry_id,t.status AS transaction_status,
      l.usage_count
    FROM sf_payment_intents i
    JOIN sf_transactions t ON t.id=i.transaction_id
    JOIN sf_customer_payment_link_payments m ON m.intent_id=i.id
    JOIN sf_customer_payment_links l ON l.id=m.payment_link_id
    WHERE i.id=$1`, [confirmed.intentId])).rows[0];
  assert.equal(settled.state, "succeeded");
  assert.equal(settled.transaction_status, "succeeded");
  assert.equal(Number(settled.usage_count), 1, "a full LinkFlow link must not exceed its maximum use count");
  assert.equal((await owner.query(`SELECT count(*) FROM sf_wallet_ledger
    WHERE idempotency_key=$1`, [`payment:${confirmed.intentId}:credit`])).rows[0].count, "1");
  assert.equal((await owner.query(`SELECT count(*) FROM sf_admin_audit_logs
    WHERE admin_user_id='fixture-admin' AND action='credit_linkflow_reconciliation'
      AND resource_id=$1`, [confirmed.intentId])).rows[0].count, "1");
  assert.ok(settled.ledger_entry_id);
});

test("LinkFlow reconciliation rolls back the credit if the audit write fails", async () => {
  const fixture = await createLinkFlowReconciliationFixture("linkflow-fixture-audit-failure");
  await owner.query("REVOKE INSERT ON sf_admin_audit_logs FROM sf_fixture_app");
  try {
    await assert.rejects(
      creditConfirmedLinkFlowPayment(fixture.intentId, "fixture-admin", "Confirmed audit rollback"),
    );
    assert.equal((await owner.query(`SELECT state FROM sf_payment_intents WHERE id=$1`,
      [fixture.intentId])).rows[0].state, "uncertain");
    assert.equal((await owner.query(`SELECT status FROM sf_transactions WHERE id=$1`,
      [fixture.transactionId])).rows[0].status, "pending");
    assert.equal((await owner.query(`SELECT count(*) FROM sf_wallet_ledger
      WHERE idempotency_key=$1`, [`payment:${fixture.intentId}:credit`])).rows[0].count, "0");
    assert.equal(Number((await owner.query("SELECT balance_minor FROM sf_wallets WHERE user_id=$1",
      [fixture.merchantId])).rows[0].balance_minor), 100);
  } finally {
    await owner.query("GRANT INSERT ON sf_admin_audit_logs TO sf_fixture_app");
  }
});

test("SQL idempotency and audit are atomic, including altered replays and rollback", async () => {
  const input = adjustment({ expectedBalanceMinor: 99, amountMinor: 2 });
  const results = await Promise.all(Array.from({ length: 40 }, () =>
    executeAdminWalletAdjustment("fixture-admin", "fixture-wallet", input)));
  assert.equal(results.filter((r) => !r.duplicate).length, 1);
  assert.equal((await owner.query("SELECT count(*) FROM sf_wallet_ledger WHERE idempotency_key=$1",
    [input.idempotencyKey])).rows[0].count, "1");
  await assert.rejects(executeAdminWalletAdjustment("fixture-admin", "fixture-wallet",
    { ...input, amountMinor: 3 }), (e) => e.statusCode === 409);
  await owner.query("REVOKE INSERT ON sf_admin_audit_logs FROM sf_fixture_app");
  const rollback = adjustment({ expectedBalanceMinor: 97 });
  try {
    await assert.rejects(executeAdminWalletAdjustment("fixture-admin", "fixture-wallet", rollback));
    assert.equal((await owner.query("SELECT count(*) FROM sf_wallet_ledger WHERE idempotency_key=$1",
      [rollback.idempotencyKey])).rows[0].count, "0");
    assert.equal(Number((await owner.query("SELECT balance_minor FROM sf_wallets WHERE user_id='fixture-wallet'")).rows[0].balance_minor), 97);
  } finally { await owner.query("GRANT INSERT ON sf_admin_audit_logs TO sf_fixture_app"); }
});
test("SQL constraints and append-only triggers prevent alteration of financial history", async () => {
  await assert.rejects(owner.query("UPDATE sf_wallets SET balance_minor=-1 WHERE user_id='fixture-wallet'"), (e) => e.code === "23514");
  for (const table of ["sf_wallet_ledger", "sf_admin_audit_logs"]) {
    await assert.rejects(pool.query(`DELETE FROM ${table}`), (e) => e.code === "42501");
    await assert.rejects(owner.query(`DELETE FROM ${table}`), (e) => e.code === "23514");
    const field = table === "sf_wallet_ledger" ? "reason" : "action";
    await assert.rejects(owner.query(`UPDATE ${table} SET ${field}=${field}`), (e) => e.code === "23514");
    // Include referencing tables so the test reaches the append-only trigger,
    // rather than stopping earlier at PostgreSQL's FK/TRUNCATE protection.
    await assert.rejects(owner.query(`TRUNCATE ${table} CASCADE`), (e) => e.code === "23514");
  }
  const legacy = (await owner.query("SELECT payload_digest FROM sf_identity_webhook_events WHERE event_id='legacy-fixture'")).rows[0];
  assert.equal(legacy.payload_digest, null);
});
test("legacy identity records remain stored and keep the current unverified monthly limit", async () => {
  await owner.query(`INSERT INTO sf_identity_verifications(user_id,provider_session_id,vendor_data,verification_url,status,created_at)
    VALUES('fixture-b','fixture-old-approved','fixture-b','https://historical.invalid/session','Approved',now()-interval '2 days')`);
  assert.equal((await owner.query("SELECT status FROM sf_identity_verifications WHERE provider_session_id='fixture-old-approved'")).rows[0].status, "Approved");
  assert.equal((await runtime.getAccountLimitSnapshot("fixture-b")).monthlyLimit, 20_000);
});
test("Turnstile failures stop login, signup OTP, account creation, and password reset before auth state changes", async () => {
  const before = {
    users: (await owner.query("SELECT count(*) FROM sf_users")).rows[0].count,
    sessions: (await owner.query("SELECT count(*) FROM sf_customer_sessions")).rows[0].count,
    attempts: (await owner.query("SELECT count(*) FROM sf_customer_auth_attempts")).rows[0].count,
  };
  const beforeVerifications = turnstileCalls;
  const missing = await request("/api/auth/sign-in", {
    method: "POST",
    skipTurnstile: true,
    body: { email: "turnstile.missing@example.invalid", password: "invalid-test-password" },
  });
  assert.equal(missing.status, 403);
  assert.equal(turnstileCalls, beforeVerifications);

  const invalid = { success: false, "error-codes": ["invalid-input-response"] };
  const cases = [
    ["/api/auth/sign-in", "login", {
      email: "turnstile.login@example.invalid",
      password: "invalid-test-password",
    }],
    ["/api/auth/register", "signup", {
      phone: "+2250700000001",
      email: "turnstile.signup@example.invalid",
      fullName: "Turnstile Test",
      birthDate: "1990-01-01",
      password: "isolated-password-only-123",
      acceptedPrivacy: true,
    }],
    ["/api/auth/send-otp", "signup", {
      phone: "+2250700000002",
      email: "turnstile.otp@example.invalid",
      purpose: "signup",
    }],
    ["/api/auth/send-otp", "password_reset", {
      email: "turnstile.recovery@example.invalid",
      purpose: "password_reset",
    }],
    ["/api/auth/reset-password", "password_reset", {
      challengeId: randomUUID(),
      email: "turnstile.recovery@example.invalid",
      newPassword: "isolated-password-only-123",
    }],
  ];
  for (const [path, action, body] of cases) {
    const token = makeTurnstileToken(action, invalid);
    const response = await request(path, {
      method: "POST",
      body: { ...body, turnstileToken: token },
    });
    assert.equal(response.status, 403, `${path} must reject an invalid challenge`);
    assert.ok(!response.text.includes(token));
    assert.ok(!response.text.includes(process.env.TURNSTILE_SECRET_KEY));
  }

  assert.equal(turnstileCalls, beforeVerifications + cases.length);
  assert.equal((await owner.query("SELECT count(*) FROM sf_users")).rows[0].count, before.users);
  assert.equal((await owner.query("SELECT count(*) FROM sf_customer_sessions")).rows[0].count, before.sessions);
  assert.equal((await owner.query("SELECT count(*) FROM sf_customer_auth_attempts")).rows[0].count, before.attempts);
  assert.equal(externalCalls, 0);
});

test("successful legacy customer sign-in upgrades the stored password hash to Argon2id", async () => {
  const userId = randomUUID();
  const email = `legacy-password-${userId}@example.invalid`;
  const password = randomBytes(24).toString("base64url");
  const legacyHash = await runtime.hashCustomerSecret(password);
  await owner.query(`INSERT INTO sf_users(id,status,email_encrypted,email_lookup_hash,last_login_completed_at)
    VALUES($1,'active',$2,$3,now())`,
  [userId, runtime.encryptSensitiveData(email, "user-email"),
    runtime.createSensitiveDataLookupIndex(email, "user-email")]);
  await owner.query(`INSERT INTO sf_customer_credentials
    (user_id,password_hash,privacy_accepted_at,privacy_policy_version)
    VALUES($1,$2,now(),'argon2-upgrade-fixture')`, [userId, legacyHash]);

  const response = await request("/api/auth/sign-in", {
    method: "POST",
    body: { email, password },
  });
  assert.equal(response.status, 200);
  const credential = (await owner.query(
    "SELECT password_hash FROM sf_customer_credentials WHERE user_id=$1",
    [userId],
  )).rows[0];
  assert.match(credential.password_hash, /^\$argon2id\$v=19\$/);
  assert.notEqual(credential.password_hash, password);
  assert.notEqual(credential.password_hash, legacyHash);
});

test("Turnstile token replay and Siteverify outage fail closed on authentication routes", async () => {
  const replayToken = makeTurnstileToken("login");
  const signinBody = {
    email: "turnstile.replay@example.invalid",
    password: "isolated-invalid-password",
    turnstileToken: replayToken,
  };
  const first = await request("/api/auth/sign-in", { method: "POST", body: signinBody });
  assert.equal(first.status, 401);
  const attemptsAfterFirst = (await owner.query(
    "SELECT count(*) FROM sf_customer_auth_attempts",
  )).rows[0].count;
  const replay = await request("/api/auth/sign-in", { method: "POST", body: signinBody });
  assert.equal(replay.status, 403);
  assert.equal(
    (await owner.query("SELECT count(*) FROM sf_customer_auth_attempts")).rows[0].count,
    attemptsAfterFirst,
  );

  const timeoutToken = makeTurnstileToken("login", { throw: true });
  const timeout = await request("/api/auth/sign-in", {
    method: "POST",
    body: { ...signinBody, email: "turnstile.timeout@example.invalid", turnstileToken: timeoutToken },
  });
  assert.equal(timeout.status, 503);
  assert.ok(!timeout.text.includes(timeoutToken));
  assert.equal(externalCalls, 0);
});

test("Turnstile context mismatches are denied and a valid recovery token reaches the existing OTP check", async () => {
  const wrongHostToken = makeTurnstileToken("login", {
    success: true,
    hostname: "untrusted.example",
    action: "login",
  });
  assert.equal((await request("/api/auth/sign-in", {
    method: "POST",
    body: {
      email: "turnstile.host@example.invalid",
      password: "isolated-invalid-password",
      turnstileToken: wrongHostToken,
    },
  })).status, 403);

  const wrongActionToken = makeTurnstileToken("login", {
    success: true,
    hostname: "sendflow-test.invalid",
    action: "signup",
  });
  assert.equal((await request("/api/auth/sign-in", {
    method: "POST",
    body: {
      email: "turnstile.action@example.invalid",
      password: "isolated-invalid-password",
      turnstileToken: wrongActionToken,
    },
  })).status, 403);

  const validRecoveryToken = makeTurnstileToken("password_reset");
  const recovery = await request("/api/auth/reset-password", {
    method: "POST",
    body: {
      challengeId: randomUUID(),
      email: "turnstile.recovery@example.invalid",
      newPassword: "isolated-password-only-123",
      turnstileToken: validRecoveryToken,
    },
  });
  assert.equal(recovery.status, 409);
  assert.equal(externalCalls, 0);
});

test("identity verification submission rejects an invalid payload before processing", async () => {
  const before = externalCalls;
  const response = await request("/api/me/identity-verification", {
    method: "POST", user: "fixture-a", body: {},
  });
  assert.equal(response.status, 400);
  assert.deepEqual(JSON.parse(response.text), {
    error: "Invalid identity verification submission",
  });
  assert.equal(externalCalls, before);
});
test("persistent quote quota is atomic across connections and resets after expiry", async () => {
  const results = await Promise.all(Array.from({ length: 90 }, () => consumeTransferQuoteQuota("fixture-quota")));
  assert.equal(results.filter(Boolean).length, 60);
  await owner.query("UPDATE sf_api_request_limits SET window_started_at=now()-interval '2 minutes'");
  assert.equal(await consumeTransferQuoteQuota("fixture-quota"), true);
});
test("API errors do not expose database internals or secret configuration names", async () => {
  const previousTurnstileSecret = process.env.TURNSTILE_SECRET_KEY;
  const secretMarker = `isolated-secret-${randomUUID()}`;
  process.env.TURNSTILE_SECRET_KEY = secretMarker;
  let res;
  try {
    res = await request("/api/me/transfer-quote", {
      method: "POST",
      user: "fixture-a",
      body: { amountMinor: -1 },
    });
  } finally {
    if (previousTurnstileSecret === undefined) delete process.env.TURNSTILE_SECRET_KEY;
    else process.env.TURNSTILE_SECRET_KEY = previousTurnstileSecret;
  }
  assert.equal(res.status, 400);
  assert.doesNotMatch(res.text, /DATABASE_URL|CUSTOMER_PII_ENCRYPTION_KEY|postgresql|stack|sf_fixture/i);
  assert.equal(res.text.includes(secretMarker), false);
});
test("malformed and oversized HTTP bodies return safe JSON even in development", async () => {
  const marker = randomUUID();
  const malformed = await request("/api/me/transfer-quote", {
    method: "POST", user: "fixture-a", rawBody: `{"password":"${marker}"`,
  });
  assert.equal(malformed.status, 400);
  assert.deepEqual(JSON.parse(malformed.text), { error: "Malformed request body" });
  assert.equal(malformed.text.includes(marker), false);
  assert.match(malformed.headers["content-type"], /application\/json/);
  assert.match(malformed.headers["cache-control"], /no-store/);
  const oversized = await request("/api/me/transfer-quote", {
    method: "POST", user: "fixture-a", body: { fixture: "x".repeat(103_000) },
  });
  assert.equal(oversized.status, 413);
  assert.deepEqual(JSON.parse(oversized.text), { error: "Request body too large" });
  const missing = await request("/api/fixture-not-a-real-route");
  assert.equal(missing.status, 404);
  assert.deepEqual(JSON.parse(missing.text), { error: "API route not found" });
  const invalidPath = await request("/api/me/transactions/%E0%A4%A", { user: "fixture-a" });
  assert.ok([400, 404].includes(invalidPath.status));
  assert.doesNotMatch(invalidPath.text, /URIError|stack|node_modules/i);
});
test("deposit and international page payloads receive the real server totals for both fee choices", async () => {
  for (const senderPaysFees of [true, false]) {
    const deposit = await request("/api/me/transfer-quote", { method: "POST", user: "fixture-a", body: {
      kind: "deposit", sourceOperatorId: "fixture-source", senderPhone: "+2250000000000",
      amountMinor: 10_000, senderPaysFees,
    } });
    assert.equal(deposit.status, 200);
    const d = JSON.parse(deposit.text);
    assert.equal(d.feeMinor, 125);
    assert.equal(d.feePercent, 1.25);
    assert.equal(d.recipientAmountMinor, senderPaysFees ? 10_000 : 9_875);
    assert.equal(d.totalDebitMinor, senderPaysFees ? 10_125 : 10_000);
    const international = await request("/api/me/transfer-quote", { method: "POST", user: "fixture-a", body: {
      kind: "international", destinationOperatorId: "fixture-destination", destinationCountryCode: "CI",
      recipientPhone: "+2250000000001", amountMinor: 10_000, senderPaysFees,
    } });
    assert.equal(international.status, 200);
    const i = JSON.parse(international.text);
    assert.equal(i.feeMinor, 180);
    assert.equal(i.feePercent, 1.8);
    assert.equal(i.recipientAmountMinor, senderPaysFees ? 10_000 : 9_820);
    assert.equal(i.totalDebitMinor, senderPaysFees ? 10_180 : 10_000);
  }
});
test("registration rejects unknown, mismatched, disabled countries and invalid national lengths", async () => {
  await owner.query(`INSERT INTO sf_countries(country_code,country_name,phone_prefix,min_phone_digits,max_phone_digits,enabled,created_by,updated_by)
    VALUES('xy','Isolated disabled country','+989',8,8,false,'fixture','fixture')`);
  const before = (await owner.query("SELECT count(*) FROM sf_users")).rows[0].count;
  const body = { fullName: "Country Fixture", birthDate: "1990-01-01",
    phone: "+2250000000777", email: "country.fixture@example.invalid",
    password: "isolated-password-only-123", acceptedPrivacy: true };
  for (const [index, change] of [
    { countryCode: "xx" }, { countryCode: "sn" },
    { countryCode: "ci", phone: "+225000000777" },
    { countryCode: "xy", phone: "+98900000000" },
  ].entries()) {
    const response = await request("/api/auth/register", {
      method: "POST",
      headers: { Origin: "https://sendflow-test.invalid", "X-Forwarded-For": `198.51.100.${160 + index}` },
      body: { ...body, phone: `+225000000077${index}`, ...change },
    });
    assert.equal(response.status, 400);
  }
  assert.equal((await owner.query("SELECT count(*) FROM sf_users")).rows[0].count, before);
});

test("shared-database access is confined to one provisioned viewer, with real password/PIN and no provider or financial operation", async () => {
  const originalTarget = process.env.SENDFLOW_DATABASE_TARGET;
  const fixturePhone = "+2250000000002", otherPhone = "+2250000000009";
  const fixtureEmail = "preview.viewer@example.invalid";
  const otherEmail = "existing-fixture@example.invalid";
  const fixturePassword = randomBytes(20).toString("base64url");
  const normalPassword = randomBytes(20).toString("base64url");
  const pin = String(randomInt(1000, 10000));
  const origin = { Origin: "https://sendflow-test.invalid" };
  process.env.SENDFLOW_DATABASE_TARGET = "shared-external";
  try {
    await owner.query("UPDATE sf_users SET phone_lookup_hash=$1 WHERE id='fixture-a'",
      [runtime.createSensitiveDataLookupIndex(otherPhone, "user-phone")]);
    await owner.query("UPDATE sf_users SET email_encrypted=$1,email_lookup_hash=$2 WHERE id='fixture-a'",
      [runtime.encryptSensitiveData(otherEmail, "user-email"),
        runtime.createSensitiveDataLookupIndex(otherEmail, "user-email")]);
    await owner.query("UPDATE sf_customer_credentials SET password_hash=$1 WHERE user_id='fixture-a'",
      [await runtime.hashCustomerPassword(normalPassword)]);
    await assert.rejects(
      runtime.provisionPreviewAccount("collision@example.invalid", otherPhone, fixturePassword),
      /already in use/,
    );
    assert.equal((await owner.query("SELECT count(*) FROM sf_preview_access")).rows[0].count, "0");
    await runtime.provisionPreviewAccount(fixtureEmail, fixturePhone, fixturePassword);
    const { user_id: viewerId } = (await owner.query("SELECT user_id FROM sf_preview_access")).rows[0];
    await assert.rejects(
      runtime.provisionPreviewAccount(fixtureEmail, fixturePhone, fixturePassword),
      /already provisioned/,
    );
    assert.equal((await owner.query("SELECT balance_minor FROM sf_wallets WHERE user_id=$1", [viewerId])).rows[0].balance_minor, "0");
    const credential = (await owner.query("SELECT password_hash,privacy_policy_version FROM sf_customer_credentials WHERE user_id=$1", [viewerId])).rows[0];
    assert.ok(credential.password_hash.startsWith("argon2id$preview-v1$"));
    assert.equal(credential.privacy_policy_version, "internal-preview-authorization-v1");
    const storedUser = (await owner.query(
      "SELECT phone,email_encrypted,email_lookup_hash,phone_verified_at FROM sf_users WHERE id=$1",
      [viewerId],
    )).rows[0];
    assert.notEqual(storedUser.phone, fixturePhone);
    assert.notEqual(storedUser.email_encrypted, fixtureEmail);
    assert.equal(
      storedUser.email_lookup_hash,
      runtime.createSensitiveDataLookupIndex(fixtureEmail, "user-email"),
    );
    assert.equal(storedUser.phone_verified_at, null);
    // An older production API cannot promote this account via recovery or
    // mint a legacy session, even if it does not know the preview grant table.
    await assert.rejects(owner.query("UPDATE sf_customer_credentials SET password_hash=$1 WHERE user_id=$2",
      [await runtime.hashCustomerPassword(normalPassword), viewerId]), { code: "42501" });
    await assert.rejects(owner.query(`INSERT INTO sf_customer_sessions(user_id,token_hash,expires_at)
      VALUES($1,$2,now()+interval '1 hour')`,
    [viewerId, runtime.hashCustomerSessionToken(randomBytes(32).toString("base64url"))
      .replace(/^pv1_/, "0000")]), { code: "42501" });
    // Legacy application roles need no new grant-table privilege just to
    // continue ordinary customer authentication.
    await owner.query("REVOKE SELECT ON sf_preview_access FROM sf_fixture_app");
    try {
      assert.equal((await pool.query("UPDATE sf_customer_credentials SET password_hash=password_hash WHERE user_id='fixture-a'")).rowCount, 1);
      assert.equal((await pool.query(`INSERT INTO sf_customer_sessions(user_id,token_hash,expires_at)
        VALUES('fixture-a',$1,now()+interval '1 hour')`, [randomBytes(32).toString("hex")])).rowCount, 1);
    } finally { await owner.query("GRANT SELECT ON sf_preview_access TO sf_fixture_app"); }
    const signin = (email, password) => request("/api/auth/sign-in",
      { method: "POST", headers: origin, body: { email, password } });
    assert.equal((await signin(otherEmail, normalPassword)).status, 401);
    assert.equal((await signin(fixtureEmail, "wrong-fixture-value")).status, 401);
    assert.equal((await request("/api/me", { user: "fixture-a" })).status, 401);
    assert.equal((await request("/api/me/portal-eligibility")).status, 503);
    // Even a correctly scoped cookie belonging to another real customer is denied.
    await owner.query("UPDATE sf_customer_sessions SET token_hash=$1 WHERE user_id='fixture-b'",
      [runtime.hashCustomerSessionToken(tokens["fixture-b"])]);
    assert.equal((await request("/api/me", { user: "fixture-b" })).status, 401);
    const signedIn = await signin(fixtureEmail, fixturePassword);
    assert.equal(signedIn.status, 200);
    const setCookie = signedIn.headers["set-cookie"][0];
    for (const flag of ["HttpOnly", "Secure", "SameSite=None"]) assert.ok(setCookie.includes(flag));
    const cookie = setCookie.split(";")[0];
    const headers = { ...origin, Cookie: cookie };
    assert.equal(JSON.parse((await request("/api/auth/session", { headers })).text).pinConfigured, false);
    assert.equal((await request("/api/me", { headers })).status, 403);
    assert.equal((await request("/api/me/pin", { method: "PUT", headers, body: { newPin: pin } })).status, 200);
    const configuredPin = (await owner.query(
      "SELECT pin_hash FROM sf_customer_credentials WHERE user_id=$1", [viewerId],
    )).rows[0].pin_hash;
    assert.match(configuredPin, /^\$argon2id\$v=19\$/);
    assert.equal(JSON.parse((await request("/api/auth/session", { headers })).text).pinUnlocked, true);
    const fresh = await signin(fixtureEmail, fixturePassword);
    assert.equal(fresh.status, 200);
    const freshHeaders = { ...origin, Cookie: fresh.headers["set-cookie"][0].split(";")[0] };
    assert.equal((await request("/api/me", { headers: freshHeaders })).status, 403);
    assert.equal((await request("/api/auth/unlock", { method: "POST", headers: freshHeaders, body: { pin } })).status, 200);
    assert.equal((await request("/api/me", { headers: freshHeaders })).status, 200);
    const legacyPin = String(randomInt(1000, 10000));
    const legacyPinHash = await runtime.hashCustomerSecret(legacyPin);
    await owner.query("UPDATE sf_customer_credentials SET pin_hash=$1 WHERE user_id=$2", [legacyPinHash, viewerId]);
    await owner.query("UPDATE sf_customer_sessions SET pin_verified_until=NULL WHERE user_id=$1", [viewerId]);
    assert.equal((await request("/api/auth/unlock", {
      method: "POST", headers: freshHeaders, body: { pin: legacyPin },
    })).status, 200);
    const upgradedPin = (await owner.query(
      "SELECT pin_hash FROM sf_customer_credentials WHERE user_id=$1", [viewerId],
    )).rows[0].pin_hash;
    assert.match(upgradedPin, /^\$argon2id\$v=19\$/);
    assert.notEqual(upgradedPin, legacyPinHash);
    const viewerPortalEligibility = await request("/api/me/portal-eligibility", { headers: freshHeaders });
    assert.equal(viewerPortalEligibility.status, 503);
    assert.deepEqual(JSON.parse(viewerPortalEligibility.text), {
      error: "Les opérations sur les comptes ne sont pas disponibles dans cet aperçu.",
    });
    const profile = await request("/api/me", { headers: freshHeaders });
    assert.equal(profile.status, 200);
    assert.ok(!profile.text.includes("fixture-a"));
    assert.equal((await request(`/api/me/transactions/${transactions["fixture-a"]}`, { headers: freshHeaders })).status, 404);
    assert.equal((await request("/api/me/transactions", { headers: freshHeaders })).status, 200);
    assert.equal((await request("/api/me/transfer-quote", { method: "POST", headers: freshHeaders, body: {
      kind: "inter-network", amountMinor: 10_000, senderPaysFees: true,
      sourceOperatorId: "fixture-source", destinationOperatorId: "fixture-destination",
      senderPhone: fixturePhone, recipientPhone: "+2250000000001",
    } })).status, 200);
    for (const path of ["/api/auth/send-otp", "/api/auth/verify-otp", "/api/auth/register",
      "/api/auth/reset-password", "/api/auth/reset-pin", "/api/me/transfer", "/api/payments"]) {
      assert.equal((await request(path, { method: "POST", headers: freshHeaders, body: {} })).status, 503);
    }
    assert.equal((await request("/api/me/identity-verification", {
      method: "POST", headers: freshHeaders, body: {},
    })).status, 503);
    assert.equal((await request("/api/admin/overview", { headers: freshHeaders })).status, 503);
    assert.equal((await request("/api/me/future-route", { headers: freshHeaders })).status, 503);
    assert.equal((await request("/api/auth/sign-out", { method: "POST", headers: freshHeaders })).status, 200);
    assert.equal((await request("/api/auth/session", { headers: freshHeaders })).status, 401);
    // Neither the password nor the preview session works in the production realm.
    process.env.SENDFLOW_DATABASE_TARGET = "development";
    assert.equal((await signin(fixtureEmail, fixturePassword)).status, 401);
    assert.equal((await request("/api/auth/session", { headers })).status, 401);
    process.env.SENDFLOW_DATABASE_TARGET = "shared-external";
    // A mistaken grant to a normal credential cannot turn the dummy hash into access.
    await owner.query("UPDATE sf_preview_access SET user_id='fixture-a'");
    assert.equal((await signin(otherEmail, normalPassword)).status, 401);
    // Separate authorization cases from the real brute-force lockout.
    // This resets only the disposable fixture database, never the application policy.
    await owner.query("DELETE FROM sf_customer_auth_attempts");
    assert.equal((await signin(otherEmail, "sendflow-invalid-account-password")).status, 401);
    await owner.query("UPDATE sf_preview_access SET user_id=$1", [viewerId]);
    await owner.query("UPDATE sf_preview_access SET revoked_at=now()");
    assert.equal((await request("/api/auth/session", { headers })).status, 401);
    await owner.query("DELETE FROM sf_customer_auth_attempts");
    assert.equal((await signin(fixtureEmail, fixturePassword)).status, 401);
    await owner.query(`UPDATE sf_preview_access SET revoked_at=NULL,
      created_at=now()-interval '2 days',expires_at=now()-interval '1 day'`);
    assert.equal((await request("/api/auth/session", { headers })).status, 401);
    await owner.query("DELETE FROM sf_customer_auth_attempts");
    assert.equal((await signin(fixtureEmail, fixturePassword)).status, 401);
    assert.equal((await owner.query("SELECT count(*) FROM sf_transactions WHERE user_id LIKE 'fixture-%'")).rows[0].count, "3");
    assert.equal((await owner.query("SELECT count(*) FROM sf_wallet_ledger WHERE user_id=$1", [viewerId])).rows[0].count, "0");
    assert.equal((await owner.query("SELECT count(*) FROM sf_admin_audit_logs WHERE action='provision_preview_account'")).rows[0].count, "1");
    assert.equal(externalCalls, 0);
  } finally { process.env.SENDFLOW_DATABASE_TARGET = originalTarget; }
});

test("new customer PINs use Argon2id and successful legacy PIN unlock upgrades the stored hash", async () => {
  const originalTarget = process.env.SENDFLOW_DATABASE_TARGET;
  const userId = `pin-upgrade-${randomUUID()}`;
  const pin = String(randomInt(1000, 10000));
  const legacyPin = String(randomInt(1000, 10000));
  const token = randomBytes(32).toString("base64url");
  const headers = {
    Origin: "https://sendflow-test.invalid",
    Cookie: `__Host-sendflow_session=${token}`,
  };
  process.env.SENDFLOW_DATABASE_TARGET = "production";
  try {
    await owner.query("INSERT INTO sf_users(id,status) VALUES($1,'active')", [userId]);
    await owner.query(`INSERT INTO sf_customer_credentials
      (user_id,password_hash,privacy_accepted_at,privacy_policy_version)
      VALUES($1,'fixture-unused-password',now(),'pin-argon2-fixture')`, [userId]);
    await owner.query(`INSERT INTO sf_customer_sessions(user_id,token_hash,expires_at)
      VALUES($1,$2,now()+interval '1 hour')`,
    [userId, runtime.hashCustomerSessionToken(token)]);

    const configured = await request("/api/me/pin", {
      method: "PUT",
      headers,
      body: { newPin: pin },
    });
    assert.equal(configured.status, 200);
    const configuredHash = (await owner.query(
      "SELECT pin_hash FROM sf_customer_credentials WHERE user_id=$1", [userId],
    )).rows[0].pin_hash;
    assert.match(configuredHash, /^\$argon2id\$v=19\$/);

    const legacyHash = await runtime.hashCustomerSecret(legacyPin);
    await owner.query("UPDATE sf_customer_credentials SET pin_hash=$1 WHERE user_id=$2", [legacyHash, userId]);
    await owner.query("UPDATE sf_customer_sessions SET pin_verified_until=NULL WHERE user_id=$1", [userId]);
    const unlocked = await request("/api/auth/unlock", {
      method: "POST",
      headers,
      body: { pin: legacyPin },
    });
    assert.equal(unlocked.status, 200);
    const upgradedHash = (await owner.query(
      "SELECT pin_hash FROM sf_customer_credentials WHERE user_id=$1", [userId],
    )).rows[0].pin_hash;
    assert.match(upgradedHash, /^\$argon2id\$v=19\$/);
    assert.notEqual(upgradedHash, legacyHash);
  } finally {
    await owner.query("DELETE FROM sf_users WHERE id=$1", [userId]);
    if (originalTarget === undefined) delete process.env.SENDFLOW_DATABASE_TARGET;
    else process.env.SENDFLOW_DATABASE_TARGET = originalTarget;
  }
});
