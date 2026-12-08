BEGIN;

CREATE TABLE public.reservation_category_rates (
  tenant_id uuid NOT NULL,
  category varchar(20) NOT NULL CHECK (category IN ('car', 'suv', 'pickup', 'van', 'motorcycle')),
  service_code public.service_code NOT NULL DEFAULT 'ADVANCE_RESERVATION'
    CHECK (service_code = 'ADVANCE_RESERVATION'),
  rate_id uuid,
  PRIMARY KEY (tenant_id, category),
  FOREIGN KEY (tenant_id, service_code) REFERENCES public.services(tenant_id, code) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, rate_id) REFERENCES public.rates(tenant_id, id) ON DELETE RESTRICT
);

-- Backend-only, like the parent service. No direct client writes.
ALTER TABLE public.reservation_category_rates ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.reservation_category_rates FROM anon, authenticated;
GRANT ALL ON public.reservation_category_rates TO service_role;

-- Preserve enabled categories, but require the owner to explicitly assign rates.
INSERT INTO public.reservation_category_rates (tenant_id, category)
SELECT tenant_id, unnest(reservation_vehicle_categories)
FROM public.services WHERE code = 'ADVANCE_RESERVATION';

CREATE FUNCTION public.touch_reservation_category_service() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  UPDATE public.services SET updated_at = now()
  WHERE tenant_id = COALESCE(NEW.tenant_id, OLD.tenant_id) AND code = 'ADVANCE_RESERVATION';
  RETURN NULL;
END;
$$;
CREATE TRIGGER reservation_category_rates_service_changed
AFTER INSERT OR UPDATE OR DELETE ON public.reservation_category_rates
FOR EACH ROW EXECUTE FUNCTION public.touch_reservation_category_service();

CREATE FUNCTION public.touch_reservation_rate_services() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  UPDATE public.services SET updated_at = now()
  WHERE tenant_id = NEW.tenant_id AND code = 'ADVANCE_RESERVATION'
    AND EXISTS (SELECT 1 FROM public.reservation_category_rates r
                WHERE r.tenant_id = NEW.tenant_id AND r.rate_id = NEW.id);
  RETURN NULL;
END;
$$;
CREATE TRIGGER rates_reservation_service_changed
AFTER UPDATE OF is_active, deleted_at, name, hour_price_ars, fraction_price_ars, media_estadia_price_ars, stay_price_ars ON public.rates
FOR EACH ROW EXECUTE FUNCTION public.touch_reservation_rate_services();

-- Both writes lock the tenant row, preventing concurrent quota/capacity races.
CREATE FUNCTION public.check_reservable_capacity() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
DECLARE capacity integer;
BEGIN
  SELECT COALESCE((settings->'capacity'->>'total')::integer, 0) INTO capacity
    FROM public.tenants WHERE id = NEW.tenant_id FOR UPDATE;
  IF NEW.reservable_spots > 0 AND (capacity <= 0 OR NEW.reservable_spots > capacity) THEN
    RAISE EXCEPTION 'Reservable spots exceed declared capacity' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER services_reservable_capacity
BEFORE INSERT OR UPDATE OF reservable_spots ON public.services
FOR EACH ROW EXECUTE FUNCTION public.check_reservable_capacity();

CREATE FUNCTION public.check_capacity_reservations() RETURNS trigger
LANGUAGE plpgsql SET search_path = public AS $$
BEGIN
  IF COALESCE((NEW.settings->'capacity'->>'total')::integer, 0)
     < COALESCE((OLD.settings->'capacity'->>'total')::integer, 0)
     AND EXISTS (
       SELECT 1 FROM public.services WHERE tenant_id = NEW.id
       AND code = 'ADVANCE_RESERVATION'
       AND reservable_spots > COALESCE((NEW.settings->'capacity'->>'total')::integer, 0)
     ) THEN
    RAISE EXCEPTION 'Capacity is below reservable spots' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER tenants_reservation_capacity
BEFORE UPDATE OF settings ON public.tenants
FOR EACH ROW EXECUTE FUNCTION public.check_capacity_reservations();

UPDATE public.services SET updated_at = now() WHERE code = 'ADVANCE_RESERVATION';
COMMIT;
