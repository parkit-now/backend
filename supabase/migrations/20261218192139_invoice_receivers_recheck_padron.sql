-- Vence la caché del padrón de los CUIT que quedaron "sin datos".
--
-- Hasta acá, a una persona que existe pero a la que ARCA no le emite la
-- constancia (domicilio fiscal con problemas, sin nombre cargado) Parkit la
-- guardaba igual que a un CUIT inexistente: `condicion_iva_receptor_id` NULL.
-- Ahora se le factura como consumidor final con su CUIT, pero esas filas
-- seguirían diciendo "sin datos" hasta que venza su TTL. Con `fetched_at` en
-- epoch, la próxima consulta vuelve a ARCA.
--
-- Solo datos, idempotente, y no toca `last_used_at` (las sugerencias).
UPDATE invoice_receivers
SET fetched_at = 'epoch'
WHERE condicion_iva_receptor_id IS NULL;
