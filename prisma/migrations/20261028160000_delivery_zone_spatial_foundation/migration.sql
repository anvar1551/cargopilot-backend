-- Requires the separately approved PostgreSQL/PostGIS image installation.
-- No operational data changes; failure leaves the transaction unapplied.
BEGIN;
SET LOCAL lock_timeout = '2s';
SET LOCAL statement_timeout = '30s';
CREATE EXTENSION IF NOT EXISTS postgis;
DO $$ BEGIN
  IF split_part(postgis_lib_version(), '.', 1)::integer <> 3 THEN
    RAISE EXCEPTION 'Delivery coverage requires validated PostGIS 3.x';
  END IF;
END $$;
COMMIT;
