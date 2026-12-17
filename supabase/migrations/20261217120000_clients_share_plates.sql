-- Una patente puede tener varios clientes (autos compartidos).
--
-- Hasta ahora una patente tenía un solo cliente, y al emitir una factura a otro
-- CUIT el trigger le MOVÍA la patente a ese CUIT y, si el anterior quedaba sin
-- patentes, lo BORRABA. Con un auto compartido (un matrimonio que factura un
-- día a cada uno) cada factura le sacaba la patente al otro.
--
-- Ahora la patente agrupa a sus clientes: facturar a un CUIT nuevo lo AGREGA y
-- `last_invoiced_at` recuerda a quién se le facturó último esa patente, que es
-- el CUIT que los fronts proponen por defecto.

-- 1. Muchos-a-muchos: la patente se repite, pero no dos veces en el mismo cliente.
DROP INDEX public.client_plates_tenant_plate_uidx;
CREATE UNIQUE INDEX client_plates_tenant_client_plate_uidx
    ON public.client_plates(tenant_id, client_id, plate)
    WHERE deleted_at IS NULL;
CREATE INDEX client_plates_tenant_plate_idx
    ON public.client_plates(tenant_id, plate)
    WHERE deleted_at IS NULL;

-- 2. Última factura de esa patente a ese cliente.
ALTER TABLE public.client_plates ADD COLUMN last_invoiced_at timestamptz;

-- 3. Que el cambio de `last_invoiced_at` también llegue a los desktops.
--    Agregar, mover o quitar una patente sube la versión del cliente (como
--    antes). Que cambie SOLO `last_invoiced_at` no la sube: toca `updated_at`,
--    y el BEFORE UPDATE de `clients` le da un `sync_seq` nuevo. Si subiera la
--    versión, cada factura (y el backfill de abajo) invalidaría la versión que
--    tienen cacheada los desktops, y una edición offline pendiente terminaría
--    en conflicto.
CREATE OR REPLACE FUNCTION public.touch_client_for_plate() RETURNS trigger AS $$
BEGIN
    IF TG_OP = 'INSERT' THEN
        UPDATE public.clients SET version = version + 1 WHERE id = NEW.client_id;
    ELSIF TG_OP = 'UPDATE' AND (
        OLD.client_id IS DISTINCT FROM NEW.client_id
        OR OLD.deleted_at IS DISTINCT FROM NEW.deleted_at
    ) THEN
        UPDATE public.clients SET version = version + 1 WHERE id = OLD.client_id;
        IF OLD.client_id IS DISTINCT FROM NEW.client_id THEN
            UPDATE public.clients SET version = version + 1 WHERE id = NEW.client_id;
        END IF;
    ELSIF TG_OP = 'UPDATE'
        AND OLD.last_invoiced_at IS DISTINCT FROM NEW.last_invoiced_at THEN
        UPDATE public.clients SET updated_at = now() WHERE id = NEW.client_id;
    END IF;
    RETURN NEW;
END;
$$ LANGUAGE plpgsql;

-- 4. Facturar asocia el CUIT a la patente sin sacársela a nadie. Misma firma:
--    se conservan los REVOKE de la migración original.
CREATE OR REPLACE FUNCTION public.associate_invoiced_client_plate(
    target_tenant uuid, target_plate text, target_cuit text, target_name text
) RETURNS void AS $$
DECLARE
    normalized_plate text := upper(regexp_replace(target_plate, '[^a-zA-Z0-9]', '', 'g'));
    destination uuid;
    clean_name text := nullif(left(trim(target_name), 200), '');
BEGIN
    IF normalized_plate !~ '^[A-Z0-9]{1,20}$' OR NOT public.valid_client_cuit(target_cuit) THEN
        RETURN;
    END IF;
    PERFORM pg_advisory_xact_lock(hashtextextended(target_tenant::text || ':' || normalized_plate, 0));
    SELECT id INTO destination FROM public.clients
    WHERE tenant_id = target_tenant AND cuit = target_cuit AND deleted_at IS NULL
    FOR UPDATE;
    IF destination IS NULL THEN
        INSERT INTO public.clients (id, tenant_id, cuit, name)
        VALUES (gen_random_uuid(), target_tenant, target_cuit, clean_name)
        ON CONFLICT (tenant_id, cuit) WHERE deleted_at IS NULL AND cuit IS NOT NULL DO NOTHING
        RETURNING id INTO destination;
        IF destination IS NULL THEN
            SELECT id INTO destination FROM public.clients
            WHERE tenant_id = target_tenant AND cuit = target_cuit AND deleted_at IS NULL
            FOR UPDATE;
        END IF;
    ELSIF clean_name IS NOT NULL THEN
        UPDATE public.clients SET name = clean_name
        WHERE id = destination AND name_edited = false AND name IS DISTINCT FROM clean_name;
    END IF;

    UPDATE public.client_plates SET last_invoiced_at = now()
    WHERE tenant_id = target_tenant AND client_id = destination
      AND plate = normalized_plate AND deleted_at IS NULL;
    IF NOT FOUND THEN
        INSERT INTO public.client_plates (tenant_id, client_id, plate, last_invoiced_at)
        VALUES (target_tenant, destination, normalized_plate, now());
    END IF;
END;
$$ LANGUAGE plpgsql SECURITY DEFINER SET search_path = '';

-- 5. Backfill: la última factura emitida de cada patente a cada cliente que
--    todavía la tiene. No se restauran vínculos que el trigger viejo movió:
--    no se distinguen de los que quitó el dueño a mano.
UPDATE public.client_plates link
SET last_invoiced_at = history.last_invoiced_at
FROM (
    SELECT c.tenant_id,
           c.id AS client_id,
           upper(regexp_replace(e.plate, '[^a-zA-Z0-9]', '', 'g')) AS plate,
           max(coalesce(i.issued_at, i.updated_at)) AS last_invoiced_at
    FROM public.invoices i
    JOIN public.entries e ON e.id = i.entry_id AND e.tenant_id = i.tenant_id
    JOIN public.clients c
      ON c.tenant_id = i.tenant_id AND c.cuit = i.receptor_doc_nro AND c.deleted_at IS NULL
    WHERE i.status = 'issued' AND i.receptor_doc_tipo = 80
    GROUP BY 1, 2, 3
) history
WHERE link.tenant_id = history.tenant_id
  AND link.client_id = history.client_id
  AND link.plate = history.plate
  AND link.deleted_at IS NULL;
