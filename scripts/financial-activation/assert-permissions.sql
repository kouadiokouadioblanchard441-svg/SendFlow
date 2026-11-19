DO $acl$
DECLARE
  app oid := (SELECT oid FROM pg_roles WHERE rolname=current_setting('sendflow.activation_role'));
  tbl regclass;
  routine regprocedure;
BEGIN
  FOREACH tbl IN ARRAY ARRAY['public.sf_wallet_ledger'::regclass,'public.sf_admin_audit_logs'::regclass] LOOP
    IF has_table_privilege(app,tbl,'UPDATE') OR has_any_column_privilege(app,tbl,'UPDATE')
      OR has_table_privilege(app,tbl,'DELETE') OR has_table_privilege(app,tbl,'TRUNCATE')
      OR has_table_privilege(app,tbl,'TRIGGER')
      OR NOT has_table_privilege(app,tbl,'SELECT') OR NOT has_table_privilege(app,tbl,'INSERT') THEN
      RAISE EXCEPTION 'Incorrect effective append-only ACL: %',tbl;
    END IF;
  END LOOP;
  IF NOT has_schema_privilege(app,'public','USAGE')
    OR NOT has_table_privilege(app,'public.sf_api_request_limits','SELECT')
    OR NOT has_table_privilege(app,'public.sf_api_request_limits','INSERT')
    OR NOT has_table_privilege(app,'public.sf_api_request_limits','UPDATE') THEN
    RAISE EXCEPTION 'Application lacks schema/quota privileges';
  END IF;
  tbl := to_regclass('public.sf_wallet_reservation_totals');
  IF tbl IS NOT NULL AND (
    has_table_privilege(app,tbl,'SELECT') OR has_table_privilege(app,tbl,'INSERT')
    OR has_table_privilege(app,tbl,'UPDATE') OR has_table_privilege(app,tbl,'DELETE')
    OR has_table_privilege(app,tbl,'TRUNCATE') OR has_table_privilege(app,tbl,'REFERENCES')
    OR has_table_privilege(app,tbl,'TRIGGER')
    OR has_any_column_privilege(app,tbl,'SELECT') OR has_any_column_privilege(app,tbl,'INSERT')
    OR has_any_column_privilege(app,tbl,'UPDATE') OR has_any_column_privilege(app,tbl,'REFERENCES')
  ) THEN
    RAISE EXCEPTION 'Application can access private wallet reservation totals';
  END IF;
  FOR routine IN
    SELECT candidate FROM unnest(ARRAY[
      to_regprocedure('public.sf_wallet_reservation_total_apply(uuid,bigint,bigint)'),
      to_regprocedure('public.sf_wallet_payment_reservation_total_guard()'),
      to_regprocedure('public.sf_payout_reservation_total_guard()'),
      to_regprocedure('public.sf_wallet_reservation_total_floor()')
    ]) AS candidate
    WHERE candidate IS NOT NULL
  LOOP
    IF has_function_privilege(app,routine,'EXECUTE') THEN
      RAISE EXCEPTION 'Application can directly invoke private wallet reservation routine: %',routine;
    END IF;
  END LOOP;
END;
$acl$;
