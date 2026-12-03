// This runner NEVER accepts a database URL. It creates and destroys its own
// PostgreSQL cluster on a private Unix socket with TCP disabled.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import { build } from "esbuild";
import pg from "pg";
import assert from "node:assert/strict";
import { applyPaymentStructures, planPaymentStructures } from "../../scripts/payment-structures-migration.mjs";
import { applyPaymentTestAccess, planPaymentTestAccess } from "../../scripts/payment-test-access-migration.mjs";
import {
  applyLinkFlowPaymentAssociation,
  planLinkFlowPaymentAssociation,
} from "../../scripts/linkflow-payment-attempts-migration.mjs";
import {
  applyDeveloperIntegrations,
  planDeveloperIntegrations,
} from "../../scripts/developer-integrations-migration.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const apiDir = join(root, "artifacts/api-server");
const temp = mkdtempSync(join(tmpdir(), "sendflow-isolated-finance-"));
const data = join(temp, "data"), socket = join(temp, "socket");
const postgresTlsCertificate = join(temp, "postgres-test-cert.pem");
const postgresTlsPrivateKey = join(temp, "postgres-test-key.pem");
mkdirSync(socket, { mode: 0o700 });
const baseEnv = { PATH: process.env.PATH, HOME: temp, LANG: "C.UTF-8" };
const customerAuthEmailOnly = process.argv.includes("--customer-auth-email-only");
const signupEndpointsOnly = process.argv.includes("--signup-endpoints-only");
let started = false, owner;
let exitCode = 1;
try {
  execFileSync("initdb", ["-D", data, "--username=sf_fixture_owner", "--auth=trust", "--no-locale", "--encoding=UTF8"],
    { env: baseEnv, stdio: "pipe" });
  execFileSync("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", postgresTlsPrivateKey,
    "-out", postgresTlsCertificate,
    "-days", "1",
    "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost",
  ], { env: baseEnv, stdio: "pipe" });
  execFileSync("pg_ctl", ["-D", data, "-l", join(temp, "postgres.log"), "-o",
    `-F -h localhost -k ${socket} -p 15432 -c ssl=on -c ssl_cert_file=${postgresTlsCertificate} -c ssl_key_file=${postgresTlsPrivateKey} -c max_connections=30`, "-w", "start"],
    { env: baseEnv, stdio: "pipe" });
  started = true;
  owner = new pg.Pool({ host: socket, port: 15432, database: "postgres", user: "sf_fixture_owner" });
  const schema = execFileSync("pnpm", ["--filter", "@workspace/db", "exec", "drizzle-kit", "export",
    "--dialect", "postgresql", "--schema", "./src/schema/index.ts"],
  { cwd: root, env: baseEnv, encoding: "utf8", maxBuffer: 8_000_000 });
  await owner.query(schema);
  if (customerAuthEmailOnly) {
    await owner.query(`ALTER TABLE sf_users DROP COLUMN last_login_completed_at;
      ALTER TABLE sf_phone_otp_challenges
        DROP COLUMN user_id,
        DROP CONSTRAINT sf_phone_otp_purpose_check,
        ADD CONSTRAINT sf_phone_otp_purpose_check
          CHECK (purpose IN ('signup', 'password_reset', 'pin_reset')) NOT VALID`);
    const customerLoginOtpMigration = readFileSync(join(root,
      "lib/db/migrations/2026-11-18-customer-login-email-otp.sql"), "utf8");
    await owner.query(customerLoginOtpMigration);
    await owner.query(customerLoginOtpMigration);
    const loginOtpSchema = await owner.query(`SELECT
      (SELECT count(*)::int FROM information_schema.columns
       WHERE table_schema='public' AND table_name='sf_users'
         AND column_name='last_login_completed_at') AS login_timestamp_column,
      (SELECT count(*)::int FROM information_schema.columns
       WHERE table_schema='public' AND table_name='sf_phone_otp_challenges'
         AND column_name='user_id') AS challenge_user_column,
      (SELECT count(*)::int FROM pg_constraint
       WHERE conname='sf_phone_otp_user_id_fk'
         AND conrelid='public.sf_phone_otp_challenges'::regclass) AS user_foreign_key`);
    assert.deepEqual(loginOtpSchema.rows[0], {
      login_timestamp_column: 1,
      challenge_user_column: 1,
      user_foreign_key: 1,
    });
    await owner.query(`INSERT INTO sf_countries
      (country_code,country_name,phone_prefix,min_phone_digits,max_phone_digits,enabled,signup_enabled,created_by,updated_by)
      VALUES ('ci','Fixture Country','+225',8,10,true,true,'fixture','fixture')`);
    await owner.query(`INSERT INTO sf_registration_settings (id,default_country_code,updated_by)
      VALUES ('signup','ci','fixture')`);
    await owner.query("ALTER TABLE sf_registration_settings DROP COLUMN email_verification_enabled");
    const emailVerificationRepair = readFileSync(join(root,
      "lib/db/migrations/2026-11-07-registration-email-verification-repair.sql"), "utf8");
    await owner.query(emailVerificationRepair);
    await owner.query(emailVerificationRepair);
    const repairedSetting = (await owner.query(`SELECT email_verification_enabled, sms_verification_enabled
      FROM sf_registration_settings WHERE id='signup'`)).rows[0];
    assert.deepEqual(repairedSetting, {
      email_verification_enabled: true,
      sms_verification_enabled: true,
    });
  }
  await owner.query(`ALTER TABLE sf_payment_limits
      DROP CONSTRAINT IF EXISTS sf_payment_limits_unverified_incoming_max_check,
      DROP COLUMN IF EXISTS maximum_unverified_incoming_minor;
    ALTER TABLE sf_wallets
      DROP CONSTRAINT IF EXISTS sf_wallets_unverified_received_minor_nonnegative_check,
      DROP CONSTRAINT IF EXISTS sf_wallets_unverified_received_minor_safe_integer_check,
      DROP COLUMN IF EXISTS unverified_received_minor`);
  const migrationProvider = "fixture-receipt-migration";
  await owner.query(`INSERT INTO sf_payment_aggregators
    (code,name,enabled,created_by,updated_by)
    VALUES($1,'Receipt migration fixture',false,'fixture','fixture')`, [migrationProvider]);
  const receiptFixtureUsers = [
    { id: "unverified-receipt-migration", amount: 25_000, approved: false },
    { id: "approved-receipt-migration", amount: 50_000, approved: true },
  ];
  for (const fixture of receiptFixtureUsers) {
    await owner.query("INSERT INTO sf_users(id,status,display_name) VALUES($1,'active',$2)", [fixture.id, fixture.id]);
    const wallet = (await owner.query(`INSERT INTO sf_wallets(user_id,balance_minor)
      VALUES($1,$2) RETURNING id`, [fixture.id, fixture.amount])).rows[0];
    const ledgerEntry = (await owner.query(`INSERT INTO sf_wallet_ledger
      (wallet_id,user_id,direction,amount_minor,balance_before_minor,balance_after_minor,
       currency,reason,admin_user_id,idempotency_key)
      VALUES($1,$2,'credit',$3,0,$3,'XOF','Confirmed payment fixture','fixture',$4)
      RETURNING id`,
    [wallet.id, fixture.id, fixture.amount, `receipt-migration-${fixture.id}`])).rows[0];
    const transaction = (await owner.query(`INSERT INTO sf_transactions
      (user_id,kind,status,sender_phone,recipient_phone,amount_minor,reference,idempotency_key)
      VALUES($1,'deposit','succeeded','fixture-sender','fixture-recipient',$2,$3,$4)
      RETURNING id`,
    [fixture.id, fixture.amount, `receipt-migration-${fixture.id}`, `receipt-migration-${fixture.id}`])).rows[0];
    await owner.query(`INSERT INTO sf_payment_intents
      (transaction_id,provider_code,request_hash,kind,currency,amount_minor,fee_minor,fee_payer,
       sender_total_minor,recipient_total_minor,state,ledger_entry_id)
      VALUES($1,$2,$3,'deposit','XOF',$4,0,'sender',$4,$4,'succeeded',$5)`,
    [transaction.id, migrationProvider, "a".repeat(64), fixture.amount, ledgerEntry.id]);
    if (fixture.approved) {
      await owner.query(`INSERT INTO sf_customer_identity_requests
        (user_id,idempotency_key,personal_data_encrypted,status)
        VALUES($1,$2,'encrypted fixture','approved')`,
      [fixture.id, `receipt-migration-${fixture.id}`]);
    }
  }
  const unverifiedReceiptMigration = readFileSync(join(root,
    "lib/db/migrations/2026-11-09-unverified-wallet-receipt-limit.sql"), "utf8");
  await owner.query(unverifiedReceiptMigration);
  await owner.query(unverifiedReceiptMigration);
  const seededLimits = (await owner.query(`SELECT minimum_deposit_minor, minimum_payout_minor,
      maximum_payout_daily_minor, minimum_inter_network_minor, maximum_transfer_minor,
      maximum_payin_minor, maximum_unverified_incoming_minor, version
    FROM sf_payment_limits WHERE id='global'`)).rows[0];
  assert.deepEqual(seededLimits, {
    minimum_deposit_minor: 200,
    minimum_payout_minor: 200,
    maximum_payout_daily_minor: null,
    minimum_inter_network_minor: 1,
    maximum_transfer_minor: 10_000_000,
    maximum_payin_minor: 2_000_000,
    maximum_unverified_incoming_minor: 20_000,
    version: 1,
  });
  const migratedWalletTotals = await owner.query(`SELECT user_id, unverified_received_minor
    FROM sf_wallets
    WHERE user_id IN ('unverified-receipt-migration','approved-receipt-migration')
    ORDER BY user_id`);
  assert.deepEqual(migratedWalletTotals.rows.map((row) => ({
    user_id: row.user_id,
    unverified_received_minor: Number(row.unverified_received_minor),
  })), [
    { user_id: "approved-receipt-migration", unverified_received_minor: 0 },
    { user_id: "unverified-receipt-migration", unverified_received_minor: 25_000 },
  ]);
  const receiptFixtureIds = receiptFixtureUsers.map((fixture) => fixture.id);
  await owner.query("DELETE FROM sf_customer_identity_requests WHERE user_id = ANY($1::text[])", [receiptFixtureIds]);
  await owner.query(`DELETE FROM sf_payment_intents
    WHERE transaction_id IN (SELECT id FROM sf_transactions WHERE user_id = ANY($1::text[]))`, [receiptFixtureIds]);
  await owner.query("DELETE FROM sf_wallet_ledger WHERE user_id = ANY($1::text[])", [receiptFixtureIds]);
  await owner.query("DELETE FROM sf_transactions WHERE user_id = ANY($1::text[])", [receiptFixtureIds]);
  await owner.query("DELETE FROM sf_wallets WHERE user_id = ANY($1::text[])", [receiptFixtureIds]);
  await owner.query("DELETE FROM sf_users WHERE id = ANY($1::text[])", [receiptFixtureIds]);
  await owner.query("DELETE FROM sf_payment_aggregators WHERE code=$1", [migrationProvider]);
  await owner.query("DROP TABLE IF EXISTS sf_wallet_reservation_totals");
  await owner.query(`ALTER TABLE sf_countries DROP COLUMN payout_enabled;
    ALTER TABLE sf_operator_catalog DROP COLUMN payout_enabled;
    ALTER TABLE sf_payment_limits DROP CONSTRAINT sf_payment_limits_daily_payout_check;
    ALTER TABLE sf_payment_limits DROP COLUMN maximum_payout_daily_minor`);
  await owner.query(`DROP TABLE sf_developer_webhook_deliveries;
    DROP TABLE sf_payout_confirmations, sf_payout_state_events, sf_payout_attempts, sf_payout_requests;
    DROP TABLE sf_developer_payment_sessions;
    DROP TABLE sf_developer_webhook_endpoints;
    DROP TABLE sf_developer_api_keys`);
  await owner.query("DROP TABLE sf_customer_payment_link_payments");
  await owner.query("DROP TABLE sf_customer_payment_links");
  const paymentLinksMigration = readFileSync(join(root,
    "lib/db/migrations/2026-10-24-customer-payment-links.sql"), "utf8");
  await owner.query(paymentLinksMigration);
  await owner.query(paymentLinksMigration);
  const paymentLinkNameMigration = readFileSync(join(root,
    "lib/db/migrations/2026-10-25-customer-payment-link-name.sql"), "utf8");
  await owner.query(paymentLinkNameMigration);
  await owner.query(paymentLinkNameMigration);
  const paymentLinkSoftDeleteMigration = readFileSync(join(root,
    "lib/db/migrations/2026-10-25-customer-payment-link-soft-delete.sql"), "utf8");
  await owner.query(paymentLinkSoftDeleteMigration);
  await owner.query(paymentLinkSoftDeleteMigration);
  const variableAmountMigration = readFileSync(join(root,
    "lib/db/migrations/2026-10-26-linkflow-variable-amount.sql"), "utf8");
  await owner.query(variableAmountMigration);
  await owner.query(variableAmountMigration);
  const paymentLimitsMigration = readFileSync(join(root,
    "lib/db/migrations/2026-10-29-payment-limits.sql"), "utf8");
  await owner.query(paymentLimitsMigration);
  await owner.query(paymentLimitsMigration);
  const developerMigrationClient = await owner.connect();
  try {
    const developerPlan = await planDeveloperIntegrations(developerMigrationClient);
    assert.deepEqual(developerPlan.conflicts, []);
    assert.equal(developerPlan.alreadyApplied, false);
    await applyDeveloperIntegrations(developerMigrationClient, developerPlan.fingerprint);
    const developerRepeat = await planDeveloperIntegrations(developerMigrationClient);
    assert.equal(developerRepeat.alreadyApplied, true);
    assert.deepEqual(
      await applyDeveloperIntegrations(developerMigrationClient, developerRepeat.fingerprint),
      { applied: false, alreadyApplied: true, paymentExecutionEnabled: false },
    );
  } finally { developerMigrationClient.release(); }
  // Exercise the scoped migration rather than accepting Drizzle's approximation
  // of its triggers, cross-table guards and operational registry.
  await owner.query("DROP TABLE sf_replit_payment_test_access CASCADE");
  await owner.query(`DROP TABLE sf_wallet_payment_reservations,sf_payment_confirmations,
    sf_payment_attempts,sf_payment_intents CASCADE`);
  await owner.query("ALTER TABLE sf_operator_catalog DROP COLUMN logo_data, DROP COLUMN logo_content_type");
  const operatorLogoMigration = readFileSync(join(root, "lib/db/migrations/2026-10-22-operator-logos.sql"), "utf8");
  await owner.query(operatorLogoMigration);
  await owner.query(operatorLogoMigration);
  await owner.query(`ALTER TABLE sf_registration_settings
      DROP CONSTRAINT IF EXISTS sf_registration_settings_default_country_code_sf_countries_coun,
      DROP CONSTRAINT IF EXISTS sf_registration_settings_default_country_code_fk;
    DROP TABLE sf_countries, sf_operation_aggregator_routes;
    ALTER TABLE sf_operator_catalog DROP COLUMN deposit_enabled,
      DROP COLUMN inter_network_enabled, DROP COLUMN international_enabled;
    INSERT INTO sf_payment_aggregator_routes
      (scope_type,scope_key,country_code,aggregator_code,version,created_by,updated_by)
    VALUES ('country','legacy-fixture','ci','legacy-provider',7,'fixture','fixture')`);
  const catalogMigration = readFileSync(join(root,
    "lib/db/migrations/2026-10-22-country-operations-and-routing.sql"), "utf8");
  await owner.query(catalogMigration);
  const ussdMigration = readFileSync(join(root,
    "lib/db/migrations/2026-10-25-linkflow-ussd-settings.sql"), "utf8");
  await owner.query(ussdMigration);
  await owner.query(ussdMigration);
  assert.equal((await owner.query(`SELECT count(*)::int AS n
    FROM sf_operation_aggregator_routes WHERE scope_key='legacy-fixture' AND version=7`)).rows[0].n, 3);
  // A rerun must not propagate a newly configured deposit to other operations.
  await owner.query(`INSERT INTO sf_operation_aggregator_routes
    (scope_type,scope_key,country_code,operation,aggregator_code,created_by,updated_by)
    VALUES ('country','rerun-fixture','ci','deposit','fixture-provider','fixture','fixture')`);
  await owner.query(catalogMigration);
  assert.equal((await owner.query(`SELECT count(*)::int AS n
    FROM sf_operation_aggregator_routes WHERE scope_key='rerun-fixture'`)).rows[0].n, 1);
  assert.equal((await owner.query(`SELECT count(*)::int AS n
    FROM sf_payment_aggregator_routes WHERE scope_key='legacy-fixture' AND version=7`)).rows[0].n, 1);
  await owner.query(`DELETE FROM sf_operation_aggregator_routes
    WHERE scope_key IN ('legacy-fixture','rerun-fixture');
    DELETE FROM sf_payment_aggregator_routes WHERE scope_key='legacy-fixture'`);
  // Simulate upgrading the old schema, including an existing metadata-only receipt.
  await owner.query(`DROP TABLE sf_api_request_limits;
    ALTER TABLE sf_identity_verifications DROP COLUMN last_provider_event_at;
    ALTER TABLE sf_identity_webhook_events DROP COLUMN payload_digest, DROP COLUMN encrypted_payload,
      DROP COLUMN status, DROP COLUMN status_applied;
    INSERT INTO sf_identity_webhook_events(event_id,provider_session_id,event_type)
      VALUES('legacy-fixture','legacy-session','status.updated')`);
  const migration = readFileSync(join(root, "lib/db/migrations/2026-10-22-financial-audit-hardening.sql"), "utf8");
  await owner.query(migration);
  await owner.query(migration);
  const reconciliationMigration = readFileSync(join(root,
    "lib/db/migrations/2026-10-22-identity-reconciliation.sql"), "utf8");
  await owner.query(reconciliationMigration);
  await owner.query(reconciliationMigration);
  const previewMigration = readFileSync(join(root, "lib/db/migrations/2026-10-22-preview-access.sql"), "utf8");
  await owner.query(previewMigration);
  await owner.query(previewMigration);
  const ipMigration = readFileSync(join(root, "lib/db/migrations/2026-10-22-ip-blocklist.sql"), "utf8");
  await owner.query("DROP TABLE sf_ip_blocklist");
  await owner.query(ipMigration);
  await owner.query(ipMigration);
  await owner.query("DROP TABLE sf_network_defense, sf_network_defense_allowlist, sf_network_defense_events");
  const defenseMigration = readFileSync(join(root, "lib/db/migrations/2026-10-22-network-defense.sql"), "utf8");
  await owner.query(defenseMigration);
  await owner.query(defenseMigration);
  await owner.query(`INSERT INTO sf_network_defense(ip_address,ban_count,blocked_until) VALUES
    ('198.51.100.240',1,'2000-01-01'),('198.51.100.241',1,now()+interval '1 hour'),('198.51.100.242',1,NULL)`);
  const permanentMigration=readFileSync(join(root,"lib/db/migrations/2026-10-22-network-defense-permanent.sql"),"utf8");
  await owner.query(permanentMigration);
  await owner.query(permanentMigration);
  const migrationClient = await owner.connect();
  try {
    const plan = await planPaymentStructures(migrationClient);
    // Prove DDL is rolled back if the final migration record cannot be written.
    const failBeforeCommit = { query: (text, values) => {
      if (String(text).includes("INSERT INTO public.sf_payment_schema_versions")) {
        throw Object.assign(new Error("Synthetic isolated migration failure"), { code: "FIXTURE_REGISTRY_FAILURE" });
      }
      return migrationClient.query(text, values);
    } };
    await assert.rejects(applyPaymentStructures(failBeforeCommit, plan.fingerprint),
      { code: "FIXTURE_REGISTRY_FAILURE" });
    assert.equal((await planPaymentStructures(migrationClient)).fingerprint, plan.fingerprint);
    await applyPaymentStructures(migrationClient, plan.fingerprint);
    const repeat = await planPaymentStructures(migrationClient);
    assert.equal(repeat.alreadyApplied, true);
    assert.deepEqual(await applyPaymentStructures(migrationClient, repeat.fingerprint), { applied: false, alreadyApplied: true });
    const accessPlan = await planPaymentTestAccess(migrationClient);
    const failAccessBeforeCommit = { query: (text, values) => {
      if (String(text).includes("INSERT INTO public.sf_payment_schema_versions") &&
        values?.[0] === "replit-payment-test-access") {
        throw Object.assign(new Error("Synthetic isolated access migration failure"), { code: "FIXTURE_REGISTRY_FAILURE" });
      }
      return migrationClient.query(text, values);
    } };
    await assert.rejects(
      applyPaymentTestAccess(failAccessBeforeCommit, accessPlan.fingerprint),
      { code: "FIXTURE_REGISTRY_FAILURE" },
    );
    assert.equal((await planPaymentTestAccess(migrationClient)).fingerprint, accessPlan.fingerprint);
    await applyPaymentTestAccess(migrationClient, accessPlan.fingerprint);
    const accessRepeat = await planPaymentTestAccess(migrationClient);
    assert.equal(accessRepeat.alreadyApplied, true);
    assert.deepEqual(
      await applyPaymentTestAccess(migrationClient, accessRepeat.fingerprint),
      { applied: false, alreadyApplied: true },
    );
    const linkFlowPlan = await planLinkFlowPaymentAssociation(migrationClient);
    assert.deepEqual(linkFlowPlan.conflicts, []);
    assert.equal(linkFlowPlan.missingPrerequisites.length, 0);
    await applyLinkFlowPaymentAssociation(migrationClient, linkFlowPlan.fingerprint);
    const linkFlowRepeat = await planLinkFlowPaymentAssociation(migrationClient);
    assert.equal(linkFlowRepeat.alreadyApplied, true);
    assert.deepEqual(
      await applyLinkFlowPaymentAssociation(migrationClient, linkFlowRepeat.fingerprint),
      { applied: false, alreadyApplied: true },
    );
    await migrationClient.query("ALTER TABLE public.sf_payment_attempts DROP COLUMN IF EXISTS otp_confirmed_at");
    const otpColumnMigration = readFileSync(join(root,
      "lib/db/migrations/2026-11-09-linkflow-otp-confirmed-at.sql"), "utf8");
    await migrationClient.query(`BEGIN;\n${otpColumnMigration}\nCOMMIT;`);
    await migrationClient.query(`BEGIN;\n${otpColumnMigration}\nCOMMIT;`);
  } finally { migrationClient.release(); }
  const payoutMigration = readFileSync(join(root, "lib/db/migrations/2026-11-08-payout-schema-additive.sql"), "utf8");
  await owner.query(payoutMigration);
  await owner.query(payoutMigration);
  await owner.query(`ALTER TABLE public.sf_payout_requests
    DROP CONSTRAINT sf_payout_requests_failure_code_check;
    ALTER TABLE public.sf_payout_requests
      ADD CONSTRAINT sf_payout_requests_failure_code_check CHECK (
        failure_code IS NULL OR failure_code IN (
          'merchant_rejected','admin_rejected','execution_rejected','execution_failed',
          'insufficient_funds','daily_limit_exceeded','execution_unavailable'
        )
      )`);
  const payoutReconciliationMigration = readFileSync(join(root,
    "lib/db/migrations/2026-12-03-payout-settlement-reconciliation.sql"), "utf8");
  await owner.query(payoutReconciliationMigration);
  await owner.query(payoutReconciliationMigration);
  const payoutFailureConstraint = await owner.query(`SELECT pg_get_constraintdef(oid) AS definition
    FROM pg_constraint WHERE conname='sf_payout_requests_failure_code_check'
      AND conrelid='public.sf_payout_requests'::regclass`);
  assert.match(payoutFailureConstraint.rows[0].definition, /settlement_balance_unavailable/);
  const reservationTotalsMigration = readFileSync(join(root,
    "lib/db/migrations/2026-11-09-wallet-reservation-totals.sql"), "utf8");
  await owner.query(reservationTotalsMigration);
  await owner.query(reservationTotalsMigration);
  const reservationTriggerPrivilegesMigration = readFileSync(join(root,
    "lib/db/migrations/2026-11-19-wallet-reservation-trigger-privileges.sql"), "utf8");
  await owner.query(reservationTriggerPrivilegesMigration);
  await owner.query(reservationTriggerPrivilegesMigration);
  await owner.query(`CREATE ROLE sf_fixture_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE;
    GRANT USAGE ON SCHEMA public TO sf_fixture_app;
    GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO sf_fixture_app`);
  await owner.query("ALTER TABLE public.sf_countries DROP COLUMN IF EXISTS signup_enabled");
  await owner.query(readFileSync(
    join(root, "lib/db/migrations/2026-11-09-country-signup-visibility.sql"),
    "utf8",
  ));
  await owner.query("REVOKE ALL ON sf_payment_schema_versions FROM sf_fixture_app");
  // Exercise the real activation ACL script, not a hand-written approximation.
  execFileSync("psql", ["-X", "-h", socket, "-p", "15432", "-U", "sf_fixture_owner",
    "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-v", "app_role=sf_fixture_app",
    "-v", "approve_permissions=yes", "-f", join(root, "scripts/financial-activation/permissions.sql")],
  { env: baseEnv, stdio: "pipe" });

  const require = createRequire(join(apiDir, "package.json"));
  const runtime = join(temp, "runtime.cjs");
  await build({
    stdin: { contents: `
      export { default as app } from "./src/app";
      export { default as operatorPricingRouter } from "./src/routes/operator-pricing";
      export { default as registrationSettingsRouter } from "./src/routes/registration-settings";
      export { default as countryManagementRouter, createAdminCountryRoutes } from "./src/routes/country-management";
      export { createAdminAggregatorRoutes } from "./src/routes/admin-aggregators";
      export { createAdminOperatorLogoRoutes } from "./src/routes/admin-operator-logos";
      export { pool } from "@workspace/db";
      export { executeAdminWalletAdjustment } from "./src/services/wallet-adjustment";
      export { creditConfirmedLinkFlowPayment, listAdminLinkFlowReconciliation } from "./src/services/linkflow-payment-reconciliation";
      export { createAndDispatchPayout, reconcilePayout } from "./src/services/payout-execution";
      export { payoutReservationError } from "./src/services/payout-errors";
      export { consumeTransferQuoteQuota } from "./src/data/transfer-quote-quota";
      export { getAccountLimitSnapshot } from "./src/lib/account-limit";
      export { hashCustomerSessionToken } from "./src/lib/customer-auth-crypto";
      export { hashCustomerSecret } from "./src/lib/customer-auth-crypto";
       export { hashCustomerPassword } from "./src/lib/customer-auth-crypto";
      export { provisionPreviewAccount } from "./src/services/provision-preview-account";
      export { createSensitiveDataLookupIndex } from "./src/lib/sensitive-data-crypto";
      export { decryptSensitiveData } from "./src/lib/sensitive-data-crypto";
       export { encryptSensitiveData } from "./src/lib/sensitive-data-crypto";
      export { createIpBlock, revokeIpBlock, listIpBlocks } from "./src/services/ip-blocklist";
      export { isIpBlocked, enforceIpAccess } from "@workspace/db/ip-blocklist";
      export { createAdminIpBlocklistRouter } from "./src/routes/admin-ip-blocklist";
      export { createSiteServer } from "../sendflow/server/site-server";
      export { default as express } from "express";
      export { authorizeAndReleaseNetworkIp, createNetworkException, revokeNetworkException, releaseAutomaticBlock, readNetworkDefense } from "./src/services/network-defense";
      export { createAdminNetworkDefenseRouter } from "./src/routes/admin-network-defense";
      export { evaluateNetworkDefense } from "@workspace/db/network-defense";
    `, resolveDir: apiDir },
    outfile: runtime, bundle: true, platform: "node", format: "cjs", logLevel: "silent",
    plugins: [
      { name: "isolated-runtime-module-url", setup(builder) {
        builder.onLoad({ filter: /identity-verification\.ts$/ }, (args) => ({
          contents: readFileSync(args.path, "utf8").replace(
            "createRequire(import.meta.url)",
            `createRequire(${JSON.stringify(pathToFileURL(join(apiDir, "package.json")).href)})`,
          ),
          loader: "ts",
          resolveDir: dirname(args.path),
        }));
      } },
      { name: "external-installed-packages", setup(builder) {
        builder.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith("@workspace/") || args.path.startsWith("node:")) return;
          try { return { path: require.resolve(args.path), external: true }; } catch { return; }
        });
      } },
    ],
  });
  const databaseUrl = customerAuthEmailOnly
    ? new URL("postgresql://localhost:15432/postgres?sslmode=verify-full")
    : new URL("postgresql://localhost/postgres");
  const pleskRuntimeDatabaseUrl = new URL(
    "postgresql://localhost:15432/postgres?sslmode=verify-full",
  );
  pleskRuntimeDatabaseUrl.searchParams.set("user", "sf_fixture_app");
  if (!customerAuthEmailOnly) {
    databaseUrl.searchParams.set("host", socket);
    databaseUrl.searchParams.set("port", "15432");
  }
  databaseUrl.searchParams.set("user", "sf_fixture_app");
  const turnstileOnly = process.argv.includes("--turnstile-only");
  const catalogOnly = process.argv.includes("--catalog-only");
  const testFiles = customerAuthEmailOnly
    ? [join(apiDir, "tests/security/customer-auth-email.integration.mjs")]
    : signupEndpointsOnly
    ? [join(apiDir, "tests/security/routes-security.integration.mjs")]
    : turnstileOnly
    ? [join(apiDir, "tests/security/finance.integration.mjs")]
    : process.argv.includes("--routes-security-only")
    ? [join(apiDir, "tests/security/routes-security.integration.mjs")]
    : process.argv.includes("--payment-structures-only")
    ? [join(apiDir, "tests/security/payment-structures.integration.mjs")]
    : process.argv.includes("--feexpay-configuration-only")
    ? [join(apiDir, "tests/security/feexpay-configuration.integration.mjs")]
    : process.argv.includes("--payment-links-only")
    ? [join(apiDir, "tests/security/payment-links.integration.mjs")]
    : catalogOnly
    ? [join(apiDir, "tests/security/catalog.integration.mjs")]
    : [join(apiDir, "tests/security/finance.integration.mjs"),
       join(apiDir, "tests/security/catalog.integration.mjs")];
  const testArgs = ["--experimental-strip-types", "--test"];
  if (turnstileOnly) testArgs.push("--test-name-pattern=Turnstile");
  if (signupEndpointsOnly) {
    testArgs.push("--test-name-pattern=public Turnstile config|signup country and registration settings|signup country and settings endpoints|site listener serves all registration endpoints|built single Plesk site distribution");
  }
  // Link-flow tests temporarily switch the isolated app to its Replit preview
  // policy; keep those process-environment changes from racing sibling tests.
  if (process.argv.includes("--payment-links-only") || customerAuthEmailOnly) {
    testArgs.push("--test-concurrency=1");
  }
  testArgs.push(...testFiles);
  const result = spawnSync(process.execPath, testArgs, {
    cwd: root, stdio: "inherit", env: {
      ...baseEnv, NODE_PATH: join(apiDir, "node_modules"),
      NODE_ENV: customerAuthEmailOnly ? "production" : "development",
      SENDFLOW_DATABASE_TARGET: customerAuthEmailOnly ? "production" : "development",
      ...(customerAuthEmailOnly
        ? { SUPABASE_DATABASE_URL: databaseUrl.toString() }
        : { DATABASE_URL: databaseUrl.toString() }),
      SENDFLOW_ISOLATED_RUNTIME: runtime,
      DATABASE_CA_CERT: customerAuthEmailOnly ? readFileSync(postgresTlsCertificate, "utf8") : undefined,
      SENDFLOW_PLESK_FIXTURE_DATABASE_URL: pleskRuntimeDatabaseUrl.toString(),
      SENDFLOW_PLESK_FIXTURE_DATABASE_CA_CERT: readFileSync(postgresTlsCertificate, "utf8"),
      SENDFLOW_FIXTURE_SOCKET: socket, SESSION_SECRET: randomBytes(32).toString("hex"),
      CUSTOMER_PII_ENCRYPTION_KEY: randomBytes(32).toString("hex"),
      TURNSTILE_SECRET_KEY: "isolated-test-turnstile-secret",
       SENDFLOW_PLESK_SITE_DIST: process.env.SENDFLOW_PLESK_SITE_DIST,
      RESEND_API_KEY: customerAuthEmailOnly ? "isolated-test-resend-key" : undefined,
      RESEND_FROM_EMAIL: customerAuthEmailOnly ? "SendFlow Test <test@sendflow.invalid>" : undefined,
       CORS_ALLOWED_ORIGINS: "https://sendflow-test.invalid", TRUST_PROXY_HOPS: "1",
      TRUST_PROXY_HOPS: "1", LOG_LEVEL: process.env.SENDFLOW_TEST_LOG_LEVEL ?? "silent",
    },
  });
  if (result.error) throw result.error;
  exitCode = result.status ?? 1;
} finally {
  if (owner) await owner.end();
  if (started) execFileSync("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"],
    { env: baseEnv, stdio: "pipe" });
  rmSync(temp, { recursive: true, force: true });
}
process.exitCode = exitCode;
