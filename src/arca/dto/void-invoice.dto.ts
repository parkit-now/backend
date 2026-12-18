import { ApiProperty } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsInt, IsNotEmpty, IsString, MaxLength, Min } from 'class-validator';

const trim = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.trim() : value;

/**
 * `POST /tenants/:tenantId/invoices/:invoiceId/void`: anular una factura
 * emitida porque ya se hizo la nota de crédito en ARCA, fuera de Parkit.
 */
export class VoidInvoiceDto {
  @ApiProperty({
    description: 'Por qué se anula (queda en la factura y en la auditoría).',
    maxLength: 500,
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(500)
  reason: string;

  @ApiProperty({
    description:
      'Número de la nota de crédito hecha en ARCA, p. ej. 0003-00000045.',
    maxLength: 40,
  })
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(40)
  creditNoteNumber: string;

  @ApiProperty({ description: 'Versión de la factura que vio el dueño.' })
  @IsInt()
  @Min(1)
  expectedVersion: number;
}
