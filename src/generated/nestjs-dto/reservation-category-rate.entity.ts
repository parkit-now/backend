
import {ServiceCode} from '@prisma/client'
import {ApiProperty} from '@nestjs/swagger'
import {ServiceEntity} from './service.entity'
import {RateEntity} from './rate.entity'


export class ReservationCategoryRateEntity {
  tenantId: string ;
category: string ;
@ApiProperty({
  enum: ServiceCode,
})
serviceCode: ServiceCode ;
rateId: string  | null;
service?: ServiceEntity ;
rate?: RateEntity  | null;
}
