import { ApiProperty } from '@nestjs/swagger';
import { IsIn, IsUUID } from 'class-validator';
import { RESERVABLE_VEHICLE_CATEGORIES } from '../../vehicle-categories/vehicle-categories';

export class ReservationCategoryRateInputDto {
  @ApiProperty({ enum: RESERVABLE_VEHICLE_CATEGORIES })
  @IsIn(RESERVABLE_VEHICLE_CATEGORIES)
  category: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  rateId: string;
}

export class ReservationCategoryRateDto {
  @ApiProperty({ enum: RESERVABLE_VEHICLE_CATEGORIES })
  category: string;

  @ApiProperty({ type: String, nullable: true, format: 'uuid' })
  rateId: string | null;

  @ApiProperty({ description: 'The assigned rate exists and is active.' })
  available: boolean;
}
