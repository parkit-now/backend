import {
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOkResponse,
  ApiOperation,
  ApiParam,
  ApiTags,
  ApiUnprocessableEntityResponse,
} from '@nestjs/swagger';
import { ProblemDetailsDto } from '../utils/exceptions/dto/problem-details.dto';
import { type User } from '@prisma/client';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { DriverService } from './driver.service';
import {
  DriverNearbyParkingDto,
  DriverParkingSearchResultDto,
  DriverParkingDetailDto,
} from './dto/driver-parking.dto';
import { NearbyParkingsQueryDto } from './dto/nearby-parkings-query.dto';
import { SearchParkingsQueryDto } from './dto/search-parkings-query.dto';
import { CreateQuoteDto, QuoteDto } from './dto/quote.dto';
import { ParkingCategoryQueryDto } from './dto/parking-category-query.dto';

// Cualquier usuario logueado (el conductor no es miembro de ninguna playa):
// sólo JwtAuthGuard, sin TenantMembershipGuard. Todo es de solo lectura.
@ApiTags('Driver')
@Controller('driver')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth('bearer')
export class DriverController {
  constructor(private readonly driverService: DriverService) {}

  @Get('parkings')
  @ApiOperation({
    summary: 'Nearby active parking lots for drivers, ordered by distance',
  })
  @ApiOkResponse({ type: [DriverNearbyParkingDto] })
  findNearby(
    @Query() query: NearbyParkingsQueryDto,
    @CurrentUser() user: User,
  ) {
    return this.driverService.findNearby(query, new Date(), user);
  }

  // Antes de `parkings/:parkingId`: si no, `search` se tomaría como un id.
  @Get('parkings/search')
  @ApiOperation({
    summary: 'Search active parking lots by name or address',
    description:
      'Case-insensitive match on name or address, active lots only, at most 20. With `latitude` and `longitude` each item carries `distanceMeters` and the list is ordered by it; otherwise ordered by name and `distanceMeters` is null. Items have the same fields as `GET /driver/parkings`.',
  })
  @ApiOkResponse({ type: [DriverParkingSearchResultDto] })
  search(@Query() query: SearchParkingsQueryDto, @CurrentUser() user: User) {
    return this.driverService.searchByName(query, new Date(), user);
  }

  @Get('parkings/:parkingId')
  @ApiOperation({ summary: 'Public parking lot detail with opening hours' })
  @ApiParam({ name: 'parkingId', format: 'uuid' })
  @ApiOkResponse({ type: DriverParkingDetailDto })
  findOne(
    @Param('parkingId', ParseUUIDPipe) parkingId: string,
    @Query() query: ParkingCategoryQueryDto,
    @CurrentUser() user: User,
  ) {
    return this.driverService.findOne(
      parkingId,
      new Date(),
      query.vehicleCategory,
      query.vehicleId,
      user,
    );
  }

  @Post('parkings/:parkingId/quote')
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary:
      'Quote a stay: validates the window (7 days ahead, opening hours) and prices it with the lot reservation rate and pricing engine',
  })
  @ApiParam({ name: 'parkingId', format: 'uuid' })
  @ApiOkResponse({ type: QuoteDto })
  @ApiUnprocessableEntityResponse({
    type: ProblemDetailsDto,
    description:
      'RESERVATION_VEHICLE_CATEGORY_NOT_ACCEPTED, RESERVATION_OUTSIDE_RESERVATION_HOURS, ' +
      'RESERVATION_OUTSIDE_OPENING_HOURS, DRIVER_RESERVATIONS_DISABLED o ' +
      'RESERVATION_VEHICLE_NOT_FOUND.',
  })
  quote(
    @Param('parkingId', ParseUUIDPipe) parkingId: string,
    @CurrentUser() user: User,
    @Body() dto: CreateQuoteDto,
  ) {
    return this.driverService.quote(parkingId, dto, user);
  }
}
