
import {ApiProperty} from '@nestjs/swagger'


export class ClientPlateDto {
  id: string ;
plate: string ;
@ApiProperty({
  description: `Última factura emitida a este cliente por esta patente. La patente puede
tener varios clientes (autos compartidos): el más reciente es el CUIT que
se propone al facturar.`,
  type: `string`,
  format: `date-time`,
})
lastInvoicedAt: Date  | null;
@ApiProperty({
  type: `string`,
  format: `date-time`,
})
deletedAt: Date  | null;
@ApiProperty({
  type: `string`,
  format: `date-time`,
})
createdAt: Date ;
}
