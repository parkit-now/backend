import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsIn, IsOptional, IsUUID } from 'class-validator';
import { RESERVABLE_VEHICLE_CATEGORIES } from '../../vehicle-categories/vehicle-categories';

export class ParkingCategoryQueryDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      'Vehículo del usuario autenticado; su modelo se clasifica en cada estacionamiento.',
  })
  @IsOptional()
  @IsUUID()
  vehicleId?: string;

  @ApiPropertyOptional({ enum: RESERVABLE_VEHICLE_CATEGORIES })
  @IsOptional()
  @IsIn(RESERVABLE_VEHICLE_CATEGORIES)
  vehicleCategory?: string;
}
