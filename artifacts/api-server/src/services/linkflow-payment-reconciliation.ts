import { and, count, db, desc, eq, isNull } from "@workspace/db";
import {
  customerIdentityRequestsTable,
  customerPaymentLinkAttemptsTable,
  customerPaymentLinksTable,
  paymentAttemptsTable,
  paymentConfirmationsTable,
  paymentIntentsTable,
  transactionsTable,
  usersTable,
  walletLedgerTable,
  walletsTable,
} from "@workspace/db";
import { recordAdminAudit } from "../lib/admin-audit";
import { addUnverifiedIncomingAmount } from "./payment-limits-policy";

const linkFlowQueueFilter = and(
  eq(paymentIntentsTable.kind, "deposit"),
  eq(paymentIntentsTable.state, "uncertain"),
  isNull(paymentIntentsTable.ledgerEntryId),
  eq(transactionsTable.status, "pending"),
  eq(paymentAttemptsTable.direction, "payin"),
  eq(paymentAttemptsTable.status, "succeeded"),
  eq(paymentConfirmationsTable.providerStatus, "succeeded"),
  eq(customerPaymentLinksTable.source, "linkflow"),
  eq(customerPaymentLinksTable.userId, transactionsTable.userId),
);

export class LinkFlowReconciliationError extends Error {
  constructor(
    public readonly statusCode: 400 | 404 | 409,
    message: string,
  ) {
    super(message);
    this.name = "LinkFlowReconciliationError";
  }
}

export async function listAdminLinkFlowReconciliation(page: number, pageSize: number) {
  const offset = (page - 1) * pageSize;
  const [total] = await db
    .select({ value: count() })
    .from(paymentIntentsTable)
    .innerJoin(transactionsTable, eq(transactionsTable.id, paymentIntentsTable.transactionId))
    .innerJoin(customerPaymentLinkAttemptsTable, eq(customerPaymentLinkAttemptsTable.intentId, paymentIntentsTable.id))
    .innerJoin(customerPaymentLinksTable, eq(customerPaymentLinksTable.id, customerPaymentLinkAttemptsTable.paymentLinkId))
    .innerJoin(paymentAttemptsTable, eq(paymentAttemptsTable.intentId, paymentIntentsTable.id))
    .innerJoin(
      paymentConfirmationsTable,
      and(
        eq(paymentConfirmationsTable.id, paymentAttemptsTable.finalConfirmationId),
        eq(paymentConfirmationsTable.attemptId, paymentAttemptsTable.id),
      ),
    )
    .where(linkFlowQueueFilter);

  const rows = await db
    .select({
      paymentIntentId: paymentIntentsTable.id,
      transactionId: transactionsTable.id,
      paymentLinkId: customerPaymentLinksTable.id,
      merchantUserId: transactionsTable.userId,
      merchantName: customerPaymentLinkAttemptsTable.merchantName,
      paymentLinkName: customerPaymentLinksTable.linkName,
      reference: transactionsTable.reference,
      amountMinor: paymentIntentsTable.amountMinor,
      feeMinor: paymentIntentsTable.feeMinor,
      creditMinor: paymentIntentsTable.recipientTotalMinor,
      currency: paymentIntentsTable.currency,
      providerCode: paymentIntentsTable.providerCode,
      createdAt: transactionsTable.createdAt,
      accountStatus: usersTable.status,
      phoneVerified: usersTable.phoneVerifiedAt,
      walletId: walletsTable.id,
      walletCurrency: walletsTable.currency,
      walletStatus: walletsTable.status,
      usageCount: customerPaymentLinksTable.usageCount,
      maximumUses: customerPaymentLinksTable.maximumUses,
    })
    .from(paymentIntentsTable)
    .innerJoin(transactionsTable, eq(transactionsTable.id, paymentIntentsTable.transactionId))
    .innerJoin(usersTable, eq(usersTable.id, transactionsTable.userId))
    .innerJoin(customerPaymentLinkAttemptsTable, eq(customerPaymentLinkAttemptsTable.intentId, paymentIntentsTable.id))
    .innerJoin(customerPaymentLinksTable, eq(customerPaymentLinksTable.id, customerPaymentLinkAttemptsTable.paymentLinkId))
    .innerJoin(paymentAttemptsTable, eq(paymentAttemptsTable.intentId, paymentIntentsTable.id))
    .innerJoin(
      paymentConfirmationsTable,
      and(
        eq(paymentConfirmationsTable.id, paymentAttemptsTable.finalConfirmationId),
        eq(paymentConfirmationsTable.attemptId, paymentAttemptsTable.id),
      ),
    )
    .leftJoin(walletsTable, eq(walletsTable.userId, transactionsTable.userId))
    .where(linkFlowQueueFilter)
    .orderBy(desc(transactionsTable.createdAt), desc(paymentIntentsTable.id))
    .limit(pageSize)
    .offset(offset);

  return {
    items: rows.map((row) => ({
      paymentIntentId: row.paymentIntentId,
      transactionId: row.transactionId,
      paymentLinkId: row.paymentLinkId,
      merchantUserId: row.merchantUserId,
      merchantName: row.merchantName,
      paymentLinkName: row.paymentLinkName,
      reference: row.reference,
      amountMinor: row.amountMinor,
      feeMinor: row.feeMinor,
      creditMinor: row.creditMinor,
      currency: row.currency,
      providerCode: row.providerCode,
      createdAt: row.createdAt,
      blocker: !row.walletId
        ? "wallet_missing"
        : row.walletCurrency !== row.currency
          ? "wallet_currency_mismatch"
          : row.accountStatus !== "active"
            ? "merchant_inactive"
            : !row.phoneVerified
              ? "phone_unverified"
              : row.walletStatus !== "active"
                ? "wallet_inactive"
                : row.maximumUses !== null && row.usageCount >= row.maximumUses
                  ? "link_limit_reached"
                  : "review_required",
      accountStatus: row.accountStatus,
      phoneVerified: row.phoneVerified !== null,
      walletStatus: row.walletStatus,
      usageCount: row.usageCount,
      maximumUses: row.maximumUses,
    })),
    page,
    pageSize,
    total: Number(total?.value ?? 0),
  };
}

export async function creditConfirmedLinkFlowPayment(
  paymentIntentId: string,
  adminUserId: string,
  reason: string,
) {
  return db.transaction(async (tx) => {
    const [mapping] = await tx
      .select({
        paymentLinkId: customerPaymentLinkAttemptsTable.paymentLinkId,
        intentId: customerPaymentLinkAttemptsTable.intentId,
      })
      .from(customerPaymentLinkAttemptsTable)
      .where(eq(customerPaymentLinkAttemptsTable.intentId, paymentIntentId))
      .for("update")
      .limit(1);
    const [intent] = await tx
      .select()
      .from(paymentIntentsTable)
      .where(eq(paymentIntentsTable.id, paymentIntentId))
      .for("update")
      .limit(1);
    if (!mapping || !intent || intent.kind !== "deposit") {
      throw new LinkFlowReconciliationError(404, "Confirmed LinkFlow payment not found");
    }

    const stableIdempotencyKey = `payment:${intent.id}:credit`;
    if (intent.state === "succeeded" && intent.ledgerEntryId) {
      const [transaction] = await tx
        .select({ userId: transactionsTable.userId, status: transactionsTable.status })
        .from(transactionsTable)
        .where(eq(transactionsTable.id, intent.transactionId))
        .limit(1);
      const [existing] = await tx
        .select()
        .from(walletLedgerTable)
        .where(eq(walletLedgerTable.id, intent.ledgerEntryId))
        .limit(1);
      const [existingWallet] = existing
        ? await tx.select({
          userId: walletsTable.userId,
          currency: walletsTable.currency,
        }).from(walletsTable).where(eq(walletsTable.id, existing.walletId)).limit(1)
        : [];
      if (
        !transaction
        || transaction.status !== "succeeded"
        || !existing
        || existing.idempotencyKey !== stableIdempotencyKey
        || existing.userId !== transaction.userId
        || existing.direction !== "credit"
        || existing.amountMinor !== intent.recipientTotalMinor
        || existing.currency !== intent.currency
        || !existingWallet
        || existingWallet.userId !== transaction.userId
        || existingWallet.currency !== intent.currency
      ) {
        throw new LinkFlowReconciliationError(409, "Existing payment credit does not match its confirmed amount");
      }
      return {
        paymentIntentId: intent.id,
        ledgerEntryId: existing.id,
        creditMinor: existing.amountMinor,
        currency: existing.currency,
        balanceBeforeMinor: existing.balanceBeforeMinor,
        balanceAfterMinor: existing.balanceAfterMinor,
        duplicate: true,
      };
    }
    if (intent.state !== "uncertain" || intent.ledgerEntryId) {
      throw new LinkFlowReconciliationError(409, "Payment is not awaiting administrator credit");
    }

    const [attempt] = await tx
      .select()
      .from(paymentAttemptsTable)
      .where(and(
        eq(paymentAttemptsTable.intentId, intent.id),
        eq(paymentAttemptsTable.direction, "payin"),
      ))
      .for("update")
      .limit(1);
    if (!attempt || attempt.status !== "succeeded" || !attempt.finalConfirmationId) {
      throw new LinkFlowReconciliationError(409, "Provider confirmation is not complete");
    }
    const [confirmation] = await tx
      .select()
      .from(paymentConfirmationsTable)
      .where(and(
        eq(paymentConfirmationsTable.id, attempt.finalConfirmationId),
        eq(paymentConfirmationsTable.attemptId, attempt.id),
      ))
      .limit(1);
    if (
      !confirmation
      || confirmation.providerStatus !== "succeeded"
      || !attempt.providerReferenceHash
      || confirmation.providerReferenceHash !== attempt.providerReferenceHash
      || confirmation.amountMinor !== attempt.amountMinor
      || confirmation.amountMinor !== intent.amountMinor
      || confirmation.currency !== attempt.currency
      || confirmation.currency !== intent.currency
    ) {
      throw new LinkFlowReconciliationError(409, "Provider confirmation does not match this payment");
    }

    const [transaction] = await tx
      .select()
      .from(transactionsTable)
      .where(eq(transactionsTable.id, intent.transactionId))
      .for("update")
      .limit(1);
    const [link] = await tx
      .select()
      .from(customerPaymentLinksTable)
      .where(eq(customerPaymentLinksTable.id, mapping.paymentLinkId))
      .for("update")
      .limit(1);
    if (
      !transaction
      || !link
      || transaction.status !== "pending"
      || transaction.kind !== "deposit"
      || transaction.userId !== link.userId
      || link.source !== "linkflow"
      || transaction.amountMinor !== intent.amountMinor
      || transaction.feeMinor !== intent.feeMinor
      || transaction.currency !== intent.currency
      || link.amountMinor !== intent.amountMinor
      || link.currency !== intent.currency
      || attempt.amountMinor !== intent.amountMinor
      || attempt.currency !== intent.currency
    ) {
      throw new LinkFlowReconciliationError(409, "Payment, transaction, and LinkFlow link do not match");
    }

    const [merchant] = await tx
      .select({ id: usersTable.id })
      .from(usersTable)
      .where(eq(usersTable.id, transaction.userId))
      .for("update")
      .limit(1);
    const [wallet] = await tx
      .select()
      .from(walletsTable)
      .where(eq(walletsTable.userId, transaction.userId))
      .for("update")
      .limit(1);
    if (!merchant || !wallet) {
      throw new LinkFlowReconciliationError(409, "Merchant wallet is unavailable; payment remains tracked");
    }
    if (wallet.currency !== intent.currency) {
      throw new LinkFlowReconciliationError(409, "Merchant wallet currency does not match the confirmed payment");
    }

    const [alreadyCredited] = await tx
      .select()
      .from(walletLedgerTable)
      .where(eq(walletLedgerTable.idempotencyKey, stableIdempotencyKey))
      .limit(1);
    if (alreadyCredited) {
      throw new LinkFlowReconciliationError(409, "A payment ledger entry exists without a completed intent; manual review is required");
    }

    const balanceBeforeMinor = wallet.balanceMinor;
    const balanceAfterMinor = balanceBeforeMinor + intent.recipientTotalMinor;
    if (
      !Number.isSafeInteger(intent.recipientTotalMinor)
      || intent.recipientTotalMinor <= 0
      || !Number.isSafeInteger(balanceBeforeMinor)
      || balanceBeforeMinor < 0
      || !Number.isSafeInteger(balanceAfterMinor)
    ) {
      throw new LinkFlowReconciliationError(409, "Wallet balance cannot safely accept this payment");
    }
    const [approvedIdentity] = await tx
      .select({ id: customerIdentityRequestsTable.id })
      .from(customerIdentityRequestsTable)
      .where(and(
        eq(customerIdentityRequestsTable.userId, transaction.userId),
        eq(customerIdentityRequestsTable.status, "approved"),
      ))
      .limit(1);
    const unverifiedReceivedAfterMinor = addUnverifiedIncomingAmount(
      wallet.unverifiedReceivedMinor,
      intent.recipientTotalMinor,
      Boolean(approvedIdentity),
    );
    const [ledgerEntry] = await tx
      .insert(walletLedgerTable)
      .values({
        walletId: wallet.id,
        userId: transaction.userId,
        direction: "credit",
        amountMinor: intent.recipientTotalMinor,
        balanceBeforeMinor,
        balanceAfterMinor,
        currency: intent.currency,
        reason,
        adminUserId,
        idempotencyKey: stableIdempotencyKey,
      })
      .returning();
    if (!ledgerEntry) throw new Error("LinkFlow reconciliation credit was not recorded");

    await tx
      .update(walletsTable)
      .set({
        balanceMinor: balanceAfterMinor,
        unverifiedReceivedMinor: unverifiedReceivedAfterMinor,
        updatedAt: new Date(),
      })
      .where(eq(walletsTable.id, wallet.id));
    await tx
      .update(paymentIntentsTable)
      .set({
        state: "succeeded",
        ledgerEntryId: ledgerEntry.id,
        updatedAt: new Date(),
      })
      .where(eq(paymentIntentsTable.id, intent.id));
    await tx
      .update(transactionsTable)
      .set({ status: "succeeded", updatedAt: new Date() })
      .where(eq(transactionsTable.id, transaction.id));

    if (link.maximumUses === null || link.usageCount < link.maximumUses) {
      await tx
        .update(customerPaymentLinksTable)
        .set({ usageCount: link.usageCount + 1, updatedAt: new Date() })
        .where(eq(customerPaymentLinksTable.id, link.id));
    }

    await recordAdminAudit({
      adminUserId,
      action: "credit_linkflow_reconciliation",
      resourceType: "payment_intent",
      resourceId: intent.id,
      reason,
      amountMinor: intent.recipientTotalMinor,
      currency: intent.currency,
    }, tx);

    return {
      paymentIntentId: intent.id,
      ledgerEntryId: ledgerEntry.id,
      creditMinor: intent.recipientTotalMinor,
      currency: intent.currency,
      balanceBeforeMinor,
      balanceAfterMinor,
      duplicate: false,
    };
  });
}
