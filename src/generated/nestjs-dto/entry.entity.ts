
import {Prisma} from '@prisma/client'
import {ApiProperty} from '@nestjs/swagger'
import {ArcaAccountEntity} from './arca-account.entity'
import {VehicleCategoryEntity} from './vehicle-category.entity'
import {ReservationEntity} from './reservation.entity'
import {WhitelistEntity} from './whitelist.entity'
import {RateEntity} from './rate.entity'
import {CashSessionEntity} from './cash-session.entity'
import {PaymentTransactionEntity} from './payment-transaction.entity'
import {InvoiceEntity} from './invoice.entity'
import {LprDetectionEventEntity} from './lpr-detection-event.entity'
import {PaymentIntentEntity} from './payment-intent.entity'
import {TenantEntity} from './tenant.entity'


export class EntryEntity {
  id: string ;
plate: string ;
color: string  | null;
cochera: string  | null;
notes: string  | null;
@ApiProperty({
  type: `string`,
  format: `date-time`,
})
enteredAt: Date ;
@ApiProperty({
  type: `string`,
  format: `date-time`,
})
leftAt: Date  | null;
@ApiProperty({
  type: `number`,
  format: `double`,
})
amountPaid: Prisma.Decimal  | null;
@ApiProperty({
  description: `Factura emitida fuera de Parkit; con ARCA vinculada solo el dueño puede registrarla.`,
})
manuallyInvoiced: boolean ;
manualInvoiceNumber: string  | null;
manualInvoiceType: string  | null;
manualInvoicePointOfSale: string  | null;
manualInvoiceArcaAccountId: string  | null;
manualInvoiceArcaAccount?: ArcaAccountEntity  | null;
manualInvoiceIssuerCuit: string  | null;
manualInvoiceIssuerName: string  | null;
source: string ;
vehicleType: string  | null;
vehicleTypeId: string  | null;
vehicleCategory: string  | null;
vehicleCategoryRef?: VehicleCategoryEntity  | null;
entryImageUrl: string  | null;
entryCameraId: string  | null;
exitImageUrl: string  | null;
exitCameraId: string  | null;
@ApiProperty({
  type: `integer`,
  format: `int32`,
})
version: number ;
@ApiProperty({
  type: `integer`,
  format: `int32`,
})
syncSeq: number ;
@ApiProperty({
  type: `string`,
  format: `date-time`,
})
updatedAt: Date ;
@ApiProperty({
  type: `string`,
  format: `date-time`,
})
deletedAt: Date  | null;
rateId: string  | null;
rateSnapshotName: string  | null;
@ApiProperty({
  type: `number`,
  format: `double`,
})
rateSnapshotHourPriceArs: Prisma.Decimal  | null;
@ApiProperty({
  type: `number`,
  format: `double`,
})
rateSnapshotStayPriceArs: Prisma.Decimal  | null;
@ApiProperty({
  type: `number`,
  format: `double`,
})
rateSnapshotFractionPriceArs: Prisma.Decimal  | null;
@ApiProperty({
  type: `number`,
  format: `double`,
})
rateSnapshotMediaEstadiaPriceArs: Prisma.Decimal  | null;
vehicleBrand: string  | null;
vehicleModel: string  | null;
cashSessionId: string  | null;
@ApiProperty({
  type: `integer`,
  format: `int32`,
})
ticketNumber: number  | null;
reservationId: string  | null;
reservation?: ReservationEntity  | null;
@ApiProperty({
  type: `number`,
  format: `double`,
})
prepaidAmountArs: Prisma.Decimal  | null;
whitelistId: string  | null;
whitelist?: WhitelistEntity  | null;
rate?: RateEntity  | null;
cashSession?: CashSessionEntity  | null;
paymentTransactions?: PaymentTransactionEntity[] ;
@ApiProperty({
  description: `La viva (\'voidedAt: null\') y las anuladas.`,
})
invoices?: InvoiceEntity[] ;
lprDetectionEvents?: LprDetectionEventEntity[] ;
paymentIntents?: PaymentIntentEntity[] ;
tenantId: string ;
tenant?: TenantEntity ;
}
