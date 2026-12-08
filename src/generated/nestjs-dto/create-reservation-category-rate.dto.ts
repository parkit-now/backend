
import {Type} from 'class-transformer'
import {IsNotEmpty,IsString} from 'class-validator'




export class CreateReservationCategoryRateDto {
  @IsNotEmpty()
@IsString()
category: string;
}
