import { ApiProperty } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { IsDefined, ValidateNested } from 'class-validator';
import { UpdateDesktopCameraConfigDto } from './update-entity-profile.dto';

/**
 * Config de cámara del desktop: lo que el operador tiene que poder arreglar
 * solo si la cámara falla y el dueño no está.
 *
 * Es un subset estricto de `UpdateEntityProfileDto` a propósito: este endpoint
 * lo puede llamar un operador, así que no acepta nada más del perfil (ni la
 * plantilla del ticket, que sigue siendo del dueño). El whitelist del
 * ValidationPipe rechaza cualquier otro campo.
 */
export class UpdateDesktopCameraDto {
  @ApiProperty({
    type: UpdateDesktopCameraConfigDto,
    description:
      'Desktop camera configuration, excluding the password (kept on the device).',
  })
  @IsDefined()
  @ValidateNested()
  @Type(() => UpdateDesktopCameraConfigDto)
  desktopCameraConfig!: UpdateDesktopCameraConfigDto;
}
