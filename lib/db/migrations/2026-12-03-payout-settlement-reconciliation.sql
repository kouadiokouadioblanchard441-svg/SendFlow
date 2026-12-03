-- Allow an unresolved confirmed payout to be recorded for reconciliation
-- without releasing its wallet reservation or creating a debit.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.sf_payout_requests
  DROP CONSTRAINT IF EXISTS sf_payout_requests_failure_code_check;

ALTER TABLE public.sf_payout_requests
  ADD CONSTRAINT sf_payout_requests_failure_code_check CHECK (
    failure_code IS NULL OR failure_code IN (
      'merchant_rejected',
      'admin_rejected',
      'execution_rejected',
      'execution_failed',
      'insufficient_funds',
      'daily_limit_exceeded',
      'execution_unavailable',
      'settlement_balance_unavailable'
    )
  );

COMMIT;
