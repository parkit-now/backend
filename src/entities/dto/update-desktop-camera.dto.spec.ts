import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { UpdateDesktopCameraDto } from './update-desktop-camera.dto';

const camera = {
  mode: 'webcam',
  deviceIndex: 0,
  host: '',
  port: 554,
  username: '',
  streamPath: '',
  cameraId: 'entrada',
  location: 'entrada',
};

// Mismas opciones que el ValidationPipe global de `main.ts`.
function errorsOf(payload: Record<string, unknown>): string[] {
  const dto = plainToInstance(UpdateDesktopCameraDto, payload);
  return validateSync(dto, {
    whitelist: true,
    forbidNonWhitelisted: true,
  }).map((e) => e.property);
}

describe('UpdateDesktopCameraDto', () => {
  it('acepta la config de cámara', () => {
    expect(errorsOf({ desktopCameraConfig: camera })).toEqual([]);
  });

  it('exige la config de cámara', () => {
    expect(errorsOf({})).toEqual(['desktopCameraConfig']);
  });

  // Lo llama un operador: nada del perfil puede colarse por acá, tampoco la
  // plantilla del ticket, que sigue siendo del dueño.
  it.each([
    ['ticketTemplate', { version: 1, fields: [] }],
    ['name', 'Otro nombre'],
    ['cuit', '30123456789'],
    ['status', 'maintenance'],
    ['capacity', { total: 1 }],
    ['lprImageRetentionDays', 90],
  ])('rechaza el campo %s', (field, value) => {
    expect(errorsOf({ desktopCameraConfig: camera, [field]: value })).toEqual([
      field,
    ]);
  });
});
