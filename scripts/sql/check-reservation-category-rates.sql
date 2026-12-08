-- Run only against a disposable local database after the migration.
\set ON_ERROR_STOP on
BEGIN;
DO $$ BEGIN
  IF current_database() <> 'parkit_reservation_tests' THEN RAISE EXCEPTION 'Use the isolated parkit_reservation_tests database'; END IF;
END $$;
INSERT INTO tenants(id,name,settings) VALUES
('00000000-0000-4000-8000-000000000011','Category test A','{"capacity":{"total":20}}'),
('00000000-0000-4000-8000-000000000012','Category test B','{"capacity":{"total":20}}');
INSERT INTO rates(id,tenant_id,name,hour_price_ars,stay_price_ars,fraction_price_ars,updated_at) VALUES
('00000000-0000-4000-8000-000000000013','00000000-0000-4000-8000-000000000011','Shared',1000,10000,100,now()),
('00000000-0000-4000-8000-000000000014','00000000-0000-4000-8000-000000000012','Other tenant',2000,20000,200,now());
INSERT INTO services(tenant_id,code,updated_at,reservable_spots) VALUES
('00000000-0000-4000-8000-000000000011','ADVANCE_RESERVATION',now(),10);
INSERT INTO reservation_category_rates(tenant_id,category,rate_id) VALUES
('00000000-0000-4000-8000-000000000011','car','00000000-0000-4000-8000-000000000013'),
('00000000-0000-4000-8000-000000000011','suv','00000000-0000-4000-8000-000000000013');
DO $$
DECLARE before_seq integer; after_seq integer;
BEGIN
  BEGIN
    UPDATE reservation_category_rates SET rate_id='00000000-0000-4000-8000-000000000014' WHERE tenant_id='00000000-0000-4000-8000-000000000011';
    RAISE EXCEPTION 'Cross-tenant rate accepted';
  EXCEPTION WHEN foreign_key_violation THEN NULL; END;
  BEGIN
    INSERT INTO reservation_category_rates(tenant_id,category) VALUES ('00000000-0000-4000-8000-000000000011','car');
    RAISE EXCEPTION 'Duplicate category accepted';
  EXCEPTION WHEN unique_violation THEN NULL; END;
  BEGIN
    UPDATE tenants SET settings='{"capacity":{"total":5}}' WHERE id='00000000-0000-4000-8000-000000000011';
    RAISE EXCEPTION 'Capacity below quota accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  BEGIN
    UPDATE services SET reservable_spots=21 WHERE tenant_id='00000000-0000-4000-8000-000000000011';
    RAISE EXCEPTION 'Quota above capacity accepted';
  EXCEPTION WHEN check_violation THEN NULL; END;
  SELECT sync_seq INTO before_seq FROM services WHERE tenant_id='00000000-0000-4000-8000-000000000011';
  UPDATE rates SET is_active=false WHERE id='00000000-0000-4000-8000-000000000013';
  SELECT sync_seq INTO after_seq FROM services WHERE tenant_id='00000000-0000-4000-8000-000000000011';
  IF after_seq <= before_seq THEN RAISE EXCEPTION 'Rate pause did not advance the service feed'; END IF;
  UPDATE rates SET is_active=true WHERE id='00000000-0000-4000-8000-000000000013';
  IF (SELECT count(*) FROM reservation_category_rates WHERE tenant_id='00000000-0000-4000-8000-000000000011') <> 2 THEN RAISE EXCEPTION 'Reactivation lost associations'; END IF;
END $$;
SET LOCAL ROLE authenticated;
DO $$ BEGIN
  BEGIN PERFORM * FROM reservation_category_rates; RAISE EXCEPTION 'Direct client read allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
  BEGIN DELETE FROM reservation_category_rates; RAISE EXCEPTION 'Direct client delete allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET LOCAL ROLE anon;
DO $$ BEGIN
  BEGIN PERFORM * FROM reservation_category_rates; RAISE EXCEPTION 'Anonymous read allowed';
  EXCEPTION WHEN insufficient_privilege THEN NULL; END;
END $$;
RESET ROLE;
SET LOCAL ROLE service_role;
SELECT count(*) AS backend_readable_categories FROM reservation_category_rates;
RESET ROLE;
ROLLBACK;
