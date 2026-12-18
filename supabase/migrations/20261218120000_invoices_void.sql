-- Anular una factura emitida porque se hizo una nota de crédito fuera de
-- Parkit (por ejemplo, se facturó 143.000 en vez de 14.000).
--
-- Hasta ahora `invoices.entry_id` era UNIQUE: una factura emitida dejaba la
-- estadía atada a ella para siempre, y no se podía registrar ni emitir la
-- factura que la reemplaza. Ahora la factura se ANULA, no se borra:
--
--   * existe en ARCA, conserva su número y sigue visible (tachada) en la
--     estadía, con el número de la nota de crédito y el motivo;
--   * la estadía queda libre para una factura nueva: el único que vale es el
--     de las facturas no anuladas.
--
-- La fila se actualiza, nunca se borra: los desktops bajan las facturas por
-- `sync_seq` y no se enteran de las bajas. El trigger de UPDATE ya sube
-- `version` y `sync_seq`.
--
-- Postgres no deja usar un valor de enum en la misma transacción que lo crea
-- ("unsafe use of new value"). Por eso ni el índice ni el CHECK nombran
-- 'voided' como enum: el índice filtra por `voided_at` y el CHECK compara el
-- texto.

ALTER TYPE invoice_status ADD VALUE IF NOT EXISTS 'voided';

ALTER TABLE invoices
    ADD COLUMN voided_at           timestamptz,
    ADD COLUMN voided_by_user_id   uuid,
    ADD COLUMN void_reason         text,
    ADD COLUMN credit_note_number  varchar(40);

-- Anulada <=> con fecha, motivo y nota de crédito: no hay estados a medias.
ALTER TABLE invoices
    ADD CONSTRAINT invoices_void_consistency CHECK (
        (status::text = 'voided') = (voided_at IS NOT NULL)
        AND (voided_at IS NULL OR (
            nullif(btrim(void_reason), '') IS NOT NULL
            AND nullif(btrim(credit_note_number), '') IS NOT NULL
        ))
    );

-- Una factura viva por estadía, y cualquier cantidad de anuladas.
ALTER TABLE invoices DROP CONSTRAINT invoices_entry_id_key;
CREATE UNIQUE INDEX invoices_entry_live_uidx
    ON invoices (entry_id)
    WHERE voided_at IS NULL;
CREATE INDEX invoices_entry_idx ON invoices (entry_id);
