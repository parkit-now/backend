import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional } from 'class-validator';

/**
 * Qué cobros devuelve el listado.
 *
 * - `approved` (default): los pagos huérfanos, plata ya acreditada que
 *   todavía no es una transacción. Es el comportamiento histórico y el que
 *   usa la recuperación al reabrir el modal de cobro.
 * - `open`: los que están esperando a que el cliente escanee. Hay a lo sumo
 *   uno por playa (`payment_intents_tenant_live_idx`), y es el que bloquea el
 *   cartel del mostrador mientras viva.
 */
export type PaymentIntentsFilter = 'approved' | 'open';

export class PaymentIntentsQueryDto {
  @ApiPropertyOptional({
    description:
      'Which charges to list. `approved` (default) returns credited payments not applied yet; `open` returns the one waiting to be scanned, if any.',
    enum: ['approved', 'open'],
    default: 'approved',
  })
  @IsOptional()
  @IsIn(['approved', 'open'])
  filter: PaymentIntentsFilter = 'approved';
}
