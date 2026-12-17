
import {Type} from 'class-transformer'
import {IsNotEmpty,IsOptional,IsRFC3339,IsString} from 'class-validator'
import {ApiProperty,getSchemaPath} from '@nestjs/swagger'




export class CreateClientPlateDto {
  @IsNotEmpty()
@IsString()
plate: string;
@ApiProperty({
  description: `Última factura emitida a este cliente por esta patente. La patente puede
tener varios clientes (autos compartidos): el más reciente es el CUIT que
se propone al facturar.`,
  type: `string`,
  format: `date-time`,
})
@IsOptional()
@IsRFC3339()
lastInvoicedAt?: Date;
@ApiProperty({
  type: `string`,
  format: `date-time`,
})
@IsOptional()
@IsRFC3339()
deletedAt?: Date;
}
