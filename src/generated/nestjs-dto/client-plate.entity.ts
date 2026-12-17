
import {ApiProperty} from '@nestjs/swagger'
import {TenantEntity} from './tenant.entity'
import {ClientEntity} from './client.entity'


export class ClientPlateEntity {
  id: string ;
tenantId: string ;
tenant?: TenantEntity ;
clientId: string ;
client?: ClientEntity ;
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
