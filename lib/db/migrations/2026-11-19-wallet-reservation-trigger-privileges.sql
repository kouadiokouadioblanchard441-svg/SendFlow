-- The runtime role must not access reservation totals or call these routines
-- directly. Trigger functions need owner privileges to update/read the private
-- aggregate while the application can only mutate the rows protected by them.
BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
DECLARE
  owner_count integer;
BEGIN
  IF to_regprocedure('public.sf_wallet_reservation_total_apply(uuid,bigint,bigint)') IS NULL
    OR to_regprocedure('public.sf_wallet_payment_reservation_total_guard()') IS NULL
    OR to_regprocedure('public.sf_payout_reservation_total_guard()') IS NULL
    OR to_regprocedure('public.sf_wallet_reservation_total_floor()') IS NULL THEN
    RAISE EXCEPTION 'Wallet reservation trigger prerequisites are missing';
  END IF;

  SELECT count(DISTINCT proowner) INTO owner_count
  FROM pg_proc
  WHERE oid IN (
    to_regprocedure('public.sf_wallet_reservation_total_apply(uuid,bigint,bigint)')::oid,
    to_regprocedure('public.sf_wallet_payment_reservation_total_guard()')::oid,
    to_regprocedure('public.sf_payout_reservation_total_guard()')::oid,
    to_regprocedure('public.sf_wallet_reservation_total_floor()')::oid
  );
  IF owner_count <> 1 THEN
    RAISE EXCEPTION 'Wallet reservation trigger routines must share one owner';
  END IF;
END $$;

ALTER FUNCTION public.sf_wallet_payment_reservation_total_guard() SECURITY DEFINER;
ALTER FUNCTION public.sf_wallet_payment_reservation_total_guard()
  SET search_path TO pg_catalog, public;
ALTER FUNCTION public.sf_payout_reservation_total_guard() SECURITY DEFINER;
ALTER FUNCTION public.sf_payout_reservation_total_guard()
  SET search_path TO pg_catalog, public;
ALTER FUNCTION public.sf_wallet_reservation_total_floor() SECURITY DEFINER;
ALTER FUNCTION public.sf_wallet_reservation_total_floor()
  SET search_path TO pg_catalog, public;

REVOKE ALL ON FUNCTION public.sf_wallet_reservation_total_apply(uuid,bigint,bigint) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sf_wallet_payment_reservation_total_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sf_payout_reservation_total_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sf_wallet_reservation_total_floor() FROM PUBLIC;
COMMIT;
