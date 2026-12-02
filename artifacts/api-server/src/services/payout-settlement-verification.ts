import { isMatchingPayoutSettlementEvidence } from "./payout-policy.ts";
import { feexpayChannelForOperator, feexpayCountries } from "../providers/feexpay/catalog.ts";
import type { FeexpayReceipt } from "../providers/feexpay/client.ts";
import {
  createSensitiveDataLookupIndex,
  decryptSensitiveData,
} from "../lib/sensitive-data-crypto.ts";

type PayoutSettlementRequest = {
  id: string;
  executionReferenceEncrypted: string | null;
  beneficiaryPhoneEncrypted: string;
  beneficiaryPhoneHash: string;
  beneficiaryAmountMinor: number;
  currency: string;
  countryCode: string;
  operatorId: string;
};

type PayoutSettlementAttempt = {
  executionReferenceHash: string | null;
  expectedExecutionAccountHash: string;
  expectedExecutionChannelId: string;
};

export function resolveVerifiedFinalStatus(
  payout: PayoutSettlementRequest,
  attempt: PayoutSettlementAttempt,
  receipt: FeexpayReceipt,
) {
  const channel = feexpayChannelForOperator(payout.countryCode, payout.operatorId);
  const country = feexpayCountries.find((entry) => entry.countryCode === channel?.countryCode);
  if (receipt.status === "PENDING" ||
    !attempt.executionReferenceHash ||
    !payout.executionReferenceEncrypted ||
    receipt.verifiedStatusOperation !== "payout" ||
    receipt.amountMinor !== payout.beneficiaryAmountMinor ||
    payout.currency !== "XOF" || country?.currency !== "XOF" || !channel?.payoutPath ||
    (receipt.currency !== undefined && receipt.currency !== payout.currency) ||
    channel.id !==
      attempt.expectedExecutionChannelId) return false;
  const expectedReference = decryptSensitiveData(
    payout.executionReferenceEncrypted,
    "provider-reference",
    { authenticatedContext: payout.id },
  );
  if (receipt.reference !== expectedReference ||
    createSensitiveDataLookupIndex(expectedReference, "provider-reference") !==
      attempt.executionReferenceHash) return false;
  const expectedPhone = decryptSensitiveData(payout.beneficiaryPhoneEncrypted, "payout-beneficiary-phone", {
    authenticatedContext: payout.id,
  });
  const phoneDigits = expectedPhone.replace(/\D/g, "");
  // Official v2 payout status includes phoneNumber, but omits currency.
  // Currency omission is permitted only for the server-bound XOF channel above.
  if (receipt.phoneNumber !== phoneDigits ||
    createSensitiveDataLookupIndex(expectedPhone, "payout-beneficiary-phone") !==
      payout.beneficiaryPhoneHash) return false;
  const expected = {
    executionReferenceHash: attempt.executionReferenceHash,
    beneficiaryAmountMinor: payout.beneficiaryAmountMinor,
    currency: payout.currency,
    countryCode: payout.countryCode,
    operatorId: payout.operatorId,
    beneficiaryPhoneHash: payout.beneficiaryPhoneHash,
    expectedExecutionAccountHash: attempt.expectedExecutionAccountHash,
    expectedExecutionChannelId: attempt.expectedExecutionChannelId,
  };
  const evidence = {
    executionReferenceHash: attempt.executionReferenceHash,
    executionStatus: receipt.status === "SUCCESSFUL" ? "SUCCEEDED" as const : "FAILED" as const,
    amountMinor: receipt.amountMinor,
    currency: payout.currency,
    countryCode: payout.countryCode,
    operatorId: payout.operatorId,
    beneficiaryPhoneHash: payout.beneficiaryPhoneHash,
    executionAccountHash: attempt.expectedExecutionAccountHash,
    executionChannelId: attempt.expectedExecutionChannelId,
    operation: "payout",
    verificationPassed: true,
  };
  return isMatchingPayoutSettlementEvidence(
    expected,
    evidence,
    evidence.executionStatus,
  );
}
