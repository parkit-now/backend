import { beforeEach, describe, expect, it, jest } from 'bun:test';
import { HttpStatus } from '@nestjs/common';
import {
  MpAccountStatus,
  Prisma,
  ScheduleDay,
  type User,
} from '@prisma/client';
import { PrismaService } from '../database/prisma.service';
import { FormattedException } from '../utils/exceptions/http-exception/formatted-exeption';
import { DriverVehiclesService } from './driver-vehicles.service';
import { DriverService } from './driver.service';
import { calcStayPrice } from '../entries/pricing';

const mockTenantClient = {
  schedule: { findMany: jest.fn() },
  service: { findFirst: jest.fn() },
  reservationHour: { findMany: jest.fn() },
  entry: { count: jest.fn() },
  reservation: { findMany: jest.fn() },
};

// `prismaForTenant(prisma, id)` es `prisma.$extends(...)`: el cliente acotado
// del test sale de ese `$extends` falso. Así se ejercita el camino real del
// service (una lectura acotada por playa) sin mockear módulos.

const USER = { id: 'user-1' } as User;

const ar = (iso: string) => new Date(`${iso}-03:00`);
const NOW = ar('2026-09-27T16:00:00');
// Fila de reserva que retiene lugar (lo que devuelve `holdingWhere`).
const held = (entryAt: Date, policySnapshot: unknown = null) => ({
  entryAt,
  status: 'confirmed',
  holdExpiresAt: null,
  policySnapshot,
});

const tenant = {
  id: 'tenant-once',
  name: 'Estacionamiento Once',
  address: 'Bartolomé Mitre 2500, CABA',
  latitude: new Prisma.Decimal(-34.6098),
  longitude: new Prisma.Decimal(-58.4079),
  settings: { capacity: { total: 20 } },
};

const reservationRate = (hour: number, overrides: object = {}) => ({
  name: 'RESERVAS',
  hourPriceArs: new Prisma.Decimal(hour),
  fractionPriceArs: new Prisma.Decimal(hour / 12),
  mediaEstadiaPriceArs: new Prisma.Decimal(hour * 6),
  stayPriceArs: new Prisma.Decimal(hour * 10),
  isActive: true,
  deletedAt: null,
  ...overrides,
});

/** Fila del servicio de reservas lista para tomar reservas (defaults de la migración). */
const reservationService = (
  overrides: {
    reservationRate?: ReturnType<typeof reservationRate> | null;
    reservationVehicleCategories?: string[];
    reservationCategoryRates?: unknown[];
    [key: string]: unknown;
  } = {},
) => ({
  enabled: true,
  reservableSpots: 5,
  reservationVehicleCategories: ['car', 'suv'],
  reservationHoursMode: 'opening',
  acceptanceMode: 'auto',
  freeCancelMinutes: 60,
  lateCancelRefundPct: 0,
  earlyArrivalMinutes: 15,
  graceMinutes: 30,
  earlyArrivalMaxMinutes: 60,
  reservationCategoryRates: (
    overrides.reservationVehicleCategories ?? ['car', 'suv']
  ).map((category) => ({
    category,
    rate:
      overrides.reservationRate === undefined
        ? reservationRate(1800)
        : overrides.reservationRate,
  })),
  ...overrides,
});

describe('DriverService', () => {
  const prisma = {
    tenant: { findMany: jest.fn(), findFirst: jest.fn() },
    mpAccount: { findUnique: jest.fn() },
    $extends: jest.fn(() => mockTenantClient),
  };
  const driverVehicles = {
    findOwnedCategory: jest.fn(),
    findOwnedForDiscovery: jest.fn(),
    resolveParkingCategory: jest.fn(),
  };
  const service = new DriverService(
    prisma as unknown as PrismaService,
    driverVehicles as unknown as DriverVehiclesService,
  );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.tenant.findFirst.mockResolvedValue(tenant);
    prisma.tenant.findMany.mockResolvedValue([tenant]);
    mockTenantClient.schedule.findMany.mockResolvedValue(
      Object.values(ScheduleDay).map((day) => ({
        day,
        openMinute: 7 * 60,
        closeMinute: 23 * 60,
      })),
    );
    mockTenantClient.service.findFirst.mockResolvedValue(reservationService());
    mockTenantClient.reservationHour.findMany.mockResolvedValue([]);
    prisma.mpAccount.findUnique.mockResolvedValue({
      status: MpAccountStatus.linked,
    });
    driverVehicles.findOwnedCategory.mockResolvedValue('car');
    mockTenantClient.entry.count.mockResolvedValue(8);
    mockTenantClient.reservation.findMany.mockResolvedValue([]);
  });

  describe('precios por categoría', () => {
    it('clasifica el vehículo identificado por modelo dentro de cada playa', async () => {
      driverVehicles.findOwnedForDiscovery.mockResolvedValue({
        brand: 'Toyota',
        model: 'Corolla Cross',
        category: 'car',
      });
      driverVehicles.resolveParkingCategory.mockResolvedValue('suv');
      const detail = await service.findOne(
        tenant.id,
        NOW,
        undefined,
        'vehicle-owned',
        USER,
      );
      expect(detail.resolvedVehicleCategory).toBe('suv');
      expect(detail.reservationHourPriceArs).toBe(1800);
      expect(driverVehicles.findOwnedForDiscovery).toHaveBeenCalledWith(
        USER,
        'vehicle-owned',
      );
      expect(driverVehicles.resolveParkingCategory).toHaveBeenCalledWith(
        tenant.id,
        { brand: 'Toyota', model: 'Corolla Cross', category: 'car' },
        undefined,
      );
    });

    it('si no se reconoce el modelo ofrece las tarifas por categoría sin elegir una', async () => {
      driverVehicles.findOwnedForDiscovery.mockResolvedValue({
        brand: 'Toyota',
        model: null,
        category: 'car',
      });
      driverVehicles.resolveParkingCategory.mockResolvedValue(null);
      const detail = await service.findOne(
        tenant.id,
        NOW,
        undefined,
        'vehicle-owned',
        USER,
      );
      expect(detail.reservationHourPriceArs).toBeNull();
      expect(detail.resolvedVehicleCategory).toBeNull();
      expect(detail.reservationRates?.map((rate) => rate.category)).toEqual([
        'car',
        'suv',
      ]);
    });

    it('publica tarifas por categoría sin inventar un precio único y oculta las pendientes', async () => {
      expect(await service.findOne(tenant.id, NOW)).toMatchObject({
        acceptsReservations: true,
        reservationRates: expect.arrayContaining([
          expect.objectContaining({ category: 'car' }),
          expect.objectContaining({ category: 'suv' }),
        ]) as unknown,
        reservationHourPriceArs: null,
      });
      mockTenantClient.service.findFirst.mockResolvedValue(
        reservationService({ reservationRate: null }),
      );
      expect(
        await service.searchByName(
          { q: 'Once', vehicleCategory: 'pickup' },
          NOW,
        ),
      ).toHaveLength(1);
    });

    it('solo oculta categorías no habilitadas; una tarifa pausada mantiene la playa visible y sin precio', async () => {
      mockTenantClient.service.findFirst.mockResolvedValue(
        reservationService({
          reservationCategoryRates: [
            {
              category: 'car',
              rate: reservationRate(1800, { isActive: false }),
            },
            { category: 'suv', rate: reservationRate(3000) },
          ],
        }),
      );
      const [paused] = await service.searchByName(
        { q: 'Once', vehicleCategory: 'car' },
        NOW,
      );
      expect(paused).toMatchObject({
        acceptsReservations: false,
        reservationHourPriceArs: null,
        reservationVehicleCategories: null,
      });
      const [available] = await service.searchByName(
        { q: 'Once', vehicleCategory: 'suv' },
        NOW,
      );
      expect(available.reservationHourPriceArs).toBe(3000);
      expect(
        await service.searchByName(
          { q: 'Once', vehicleCategory: 'pickup' },
          NOW,
        ),
      ).toEqual([]);
    });

    it('mantiene el límite previo de 24 horas para reservas', async () => {
      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(
        service.quote(
          tenant.id,
          {
            vehiclePlate: 'AB123CD',
            entryAt: ar('2026-09-28T00:00:00').toISOString(),
            exitAt: ar('2026-09-29T00:01:00').toISOString(),
          },
          USER,
          NOW,
        ),
      ).rejects.toMatchObject({
        response: expect.objectContaining({
          code: 'RESERVATION_STAY_TOO_LONG',
        }) as unknown,
      });
    });

    it('filtra compatibilidad antes de limitar el listado', async () => {
      prisma.tenant.findMany.mockResolvedValue(
        Array.from({ length: 25 }, (_, i) => ({ ...tenant, id: `lot-${i}` })),
      );
      for (let i = 0; i < 20; i++)
        mockTenantClient.service.findFirst.mockResolvedValueOnce(
          reservationService({ reservationVehicleCategories: ['suv'] }),
        );
      expect(
        await service.searchByName({ q: 'Once', vehicleCategory: 'car' }, NOW),
      ).toHaveLength(5);
    });

    it.each([1, 59, 60, 61, 65, 66, 359, 360, 719, 720, 721, 725, 1439, 1440])(
      'usa el motor completo para %i minutos',
      async (minutes) => {
        mockTenantClient.schedule.findMany.mockResolvedValue(
          Object.values(ScheduleDay).map((day) => ({
            day,
            openMinute: 0,
            closeMinute: 1440,
          })),
        );
        const entry = ar('2026-09-28T00:00:00');
        const dto = {
          vehiclePlate: 'AB123CD',
          entryAt: entry.toISOString(),
          exitAt: new Date(entry.getTime() + minutes * 60000).toISOString(),
        };
        const quote = await service.quote(tenant.id, dto, USER, NOW);
        expect(quote.totalArs).toBe(
          calcStayPrice(minutes, {
            hour: 1800,
            fraction: 150,
            mediaEstadia: 10800,
            stay: 18000,
          }),
        );
      },
    );
  });

  describe('searchByName', () => {
    const far = {
      ...tenant,
      id: 'tenant-lejos',
      name: 'Estacionamiento Lejano',
      latitude: new Prisma.Decimal(-34.7),
      longitude: new Prisma.Decimal(-58.6),
    };
    const noLocation = {
      ...tenant,
      id: 'tenant-sin-ubicacion',
      name: 'Estacionamiento Sin Mapa',
      latitude: null,
      longitude: null,
    };

    it('busca sólo entre las vivas y activas, por nombre o dirección sin distinguir mayúsculas', async () => {
      await service.searchByName({ q: 'once' }, NOW);

      expect(prisma.tenant.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: {
            deletedAt: null,
            status: 'active',
            OR: [
              { name: { contains: 'once', mode: 'insensitive' } },
              { address: { contains: 'once', mode: 'insensitive' } },
            ],
          },
        }),
      );
    });

    it('sin coordenadas ordena como viene (por nombre) y la distancia es null', async () => {
      prisma.tenant.findMany.mockResolvedValue([tenant, far]);

      const result = await service.searchByName({ q: 'esta' }, NOW);

      expect(result.map((p) => p.id)).toEqual(['tenant-once', 'tenant-lejos']);
      expect(result.every((p) => p.distanceMeters === null)).toBe(true);
      expect(result[0]).toMatchObject({ totalSpots: 20, openNow: true });
    });

    it('con coordenadas ordena por distancia, la informa y deja al final las playas sin ubicación', async () => {
      prisma.tenant.findMany.mockResolvedValue([noLocation, far, tenant]);

      const result = await service.searchByName(
        { q: 'esta', latitude: -34.6037, longitude: -58.3816 },
        NOW,
      );

      expect(result.map((p) => p.id)).toEqual([
        'tenant-once',
        'tenant-lejos',
        'tenant-sin-ubicacion',
      ]);
      expect(result[0].distanceMeters).toBeGreaterThan(0);
      expect(result[1].distanceMeters).toBeGreaterThan(
        result[0].distanceMeters as number,
      );
      expect(result[2].distanceMeters).toBeNull();
    });

    it('devuelve como mucho 20 resultados', async () => {
      prisma.tenant.findMany.mockResolvedValue(
        Array.from({ length: 30 }, (_, i) => ({ ...tenant, id: `t-${i}` })),
      );

      const result = await service.searchByName({ q: 'esta' }, NOW);

      expect(result).toHaveLength(20);
    });
  });

  describe('findNearby', () => {
    it('arma el contrato público con disponibilidad y precio de reserva', async () => {
      const [parking] = await service.findNearby(
        {
          latitude: -34.6037,
          longitude: -58.3816,
          radiusMeters: 5000,
          vehicleCategory: 'car',
        },
        NOW,
      );

      expect(parking).toMatchObject({
        id: 'tenant-once',
        availableSpots: 12,
        totalSpots: 20,
        acceptsReservations: true,
        reservationHourPriceArs: 1800,
        reservationFractionPriceArs: 150,
        reservationMediaEstadiaPriceArs: 10800,
        reservationStayPriceArs: 18000,
        reservationVehicleCategories: ['car', 'suv'],
        reservationRules: {
          acceptanceMode: 'auto',
          freeCancelMinutes: 60,
          lateCancelRefundPct: 0,
          earlyArrivalMinutes: 15,
          graceMinutes: 30,
        },
        openNow: true,
      });
      // Modo opening: el horario de reservas es el de apertura.
      expect(parking.reservationHours).toHaveLength(7);
      expect(parking.reservationHours?.[0]).toEqual({
        day: 'monday',
        openMinute: 7 * 60,
        closeMinute: 23 * 60,
      });
      expect(parking.distanceMeters).toBeGreaterThan(2400);
      expect(parking).not.toHaveProperty('settings');
    });

    it('descarta las playas de la caja que quedan fuera del radio', async () => {
      const result = await service.findNearby(
        { latitude: -34.6037, longitude: -58.3816, radiusMeters: 1000 },
        NOW,
      );
      expect(result).toEqual([]);
    });

    it.each([
      ['el servicio apagado', { enabled: false }],
      ['sin tarifa elegida', { reservationRate: null }],
      [
        'la tarifa inactiva',
        { reservationRate: reservationRate(1800, { isActive: false }) },
      ],
      [
        'la tarifa borrada',
        { reservationRate: reservationRate(1800, { deletedAt: NOW }) },
      ],
      ['sin cupo', { reservableSpots: 0 }],
      ['sin tipos de vehículo', { reservationVehicleCategories: [] }],
      ['más cupo que la capacidad', { reservableSpots: 21 }],
    ])('no toma reservas con %s', async (_, overrides) => {
      mockTenantClient.service.findFirst.mockResolvedValue(
        reservationService(overrides),
      );

      const [parking] = await service.findNearby(
        {
          latitude: -34.6037,
          longitude: -58.3816,
          radiusMeters: 5000,
          vehicleCategory: 'car',
        },
        NOW,
      );
      expect(parking).toMatchObject({
        acceptsReservations: false,
        reservationHourPriceArs: null,
        reservationFractionPriceArs: null,
        reservationVehicleCategories: null,
        reservationHours: null,
        reservationRules: null,
      });
    });

    it.each([
      ['sin cuenta de Mercado Pago', null],
      [
        'con la cuenta con token vencido',
        { status: MpAccountStatus.token_expired },
      ],
      ['con la cuenta revocada', { status: MpAccountStatus.revoked }],
    ])(
      'no toma reservas %s aunque el servicio esté activo',
      async (_, account) => {
        prisma.mpAccount.findUnique.mockResolvedValue(account);

        const [parking] = await service.findNearby(
          {
            latitude: -34.6037,
            longitude: -58.3816,
            radiusMeters: 5000,
            vehicleCategory: 'car',
          },
          NOW,
        );
        expect(parking.acceptsReservations).toBe(false);
        expect(prisma.mpAccount.findUnique).toHaveBeenCalledWith(
          expect.objectContaining({ where: { tenantId: 'tenant-once' } }),
        );
      },
    );

    it('con horario propio expone esos rangos y no los de apertura', async () => {
      mockTenantClient.service.findFirst.mockResolvedValue(
        reservationService({ reservationHoursMode: 'custom' }),
      );
      mockTenantClient.reservationHour.findMany.mockResolvedValue([
        { day: ScheduleDay.saturday, openMinute: 9 * 60, closeMinute: 13 * 60 },
        { day: ScheduleDay.monday, openMinute: 8 * 60, closeMinute: 20 * 60 },
      ]);

      const [parking] = await service.findNearby(
        {
          latitude: -34.6037,
          longitude: -58.3816,
          radiusMeters: 5000,
          vehicleCategory: 'car',
        },
        NOW,
      );
      expect(parking.reservationHours).toEqual([
        { day: 'monday', openMinute: 8 * 60, closeMinute: 20 * 60 },
        { day: 'saturday', openMinute: 9 * 60, closeMinute: 13 * 60 },
      ]);
    });

    it('en modo custom sin rangos no toma reservas', async () => {
      mockTenantClient.service.findFirst.mockResolvedValue(
        reservationService({ reservationHoursMode: 'custom' }),
      );
      const [parking] = await service.findNearby(
        {
          latitude: -34.6037,
          longitude: -58.3816,
          radiusMeters: 5000,
          vehicleCategory: 'car',
        },
        NOW,
      );
      expect(parking.acceptsReservations).toBe(false);
    });
  });

  it('la tolerancia de la reserva (su foto de reglas) decide cuánto tiempo ocupa lugar', async () => {
    // La misma que usa el sweeper para el no-show: si el dueño cambia la
    // tolerancia después, las reservas ya hechas conservan la suya.
    mockTenantClient.service.findFirst.mockResolvedValue(
      reservationService({ graceMinutes: 10 }),
    );
    mockTenantClient.reservation.findMany.mockResolvedValue([
      // vence 16:30 con 120 min: ocupa
      held(ar('2026-09-27T14:30:00'), { graceMinutes: 120 }),
    ]);
    const [parking] = await service.findNearby(
      {
        latitude: -34.6037,
        longitude: -58.3816,
        radiusMeters: 5000,
        vehicleCategory: 'car',
      },
      NOW,
    );
    expect(parking.availableSpots).toBe(11);
  });

  it('descuenta las reservas de hoy que todavía ocupan lugar', async () => {
    mockTenantClient.reservation.findMany.mockResolvedValue([
      held(ar('2026-09-27T18:00:00')), // más tarde hoy: ocupa
      held(ar('2026-09-27T15:40:00')), // vigente (vence 16:10)
      held(ar('2026-09-27T11:00:00')), // vencida: no ocupa
    ]);
    const [parking] = await service.findNearby(
      {
        latitude: -34.6037,
        longitude: -58.3816,
        radiusMeters: 5000,
        vehicleCategory: 'car',
      },
      NOW,
    );
    // 20 de capacidad − 8 adentro − 2 reservas vigentes.
    expect(parking.availableSpots).toBe(10);
  });

  it('una reserva con el auto adentro (checked_in) no descuenta otra vez: lo cuenta el ingreso', async () => {
    mockTenantClient.reservation.findMany.mockResolvedValue([
      { ...held(ar('2026-09-27T15:40:00')), status: 'checked_in' },
    ]);
    const [parking] = await service.findNearby(
      {
        latitude: -34.6037,
        longitude: -58.3816,
        radiusMeters: 5000,
        vehicleCategory: 'car',
      },
      NOW,
    );
    // 20 de capacidad − 8 adentro (incluido el de la reserva) − 0.
    expect(parking.availableSpots).toBe(12);
    const args = mockTenantClient.reservation.findMany.mock.calls[0][0] as {
      where: unknown;
    };
    expect(JSON.stringify(args.where)).toContain('"not":"checked_in"');
  });

  describe('quote', () => {
    const window = {
      vehiclePlate: 'AB123CD',
      entryAt: ar('2026-09-28T10:00:00').toISOString(),
      exitAt: ar('2026-09-28T13:00:00').toISOString(),
    };

    it('cotiza con el motor de cobro y la tarifa de reservas', async () => {
      const quote = await service.quote('tenant-once', window, USER, NOW);

      expect(quote).toMatchObject({
        durationMinutes: 180,
        totalArs: 5400,
        rate: { name: 'RESERVAS', hourPriceArs: 1800 },
      });
    });

    it.each([0.5, 60.9, 65.9])(
      'cotiza %s minutos sin redondear segundos hacia arriba',
      async (minutes) => {
        const quote = await service.quote(
          'tenant-once',
          {
            ...window,
            exitAt: new Date(
              Date.parse(window.entryAt) + minutes * 60_000,
            ).toISOString(),
          },
          USER,
          NOW,
        );
        expect(quote.durationMinutes).toBe(Math.floor(minutes));
        expect(quote.totalArs).toBe(
          calcStayPrice(minutes, {
            hour: quote.rate.hourPriceArs,
            fraction: quote.rate.fractionPriceArs,
            mediaEstadia: quote.rate.mediaEstadiaPriceArs,
            stay: quote.rate.stayPriceArs,
          }),
        );
      },
    );

    it('copia el tope de llegada anticipada al snapshot de la reserva', async () => {
      mockTenantClient.service.findFirst.mockResolvedValue(
        reservationService({ earlyArrivalMaxMinutes: 45 }),
      );
      const { policy } = await service.quoteForReservation(
        'tenant-once',
        window,
        NOW,
        'car',
      );
      expect(policy).toMatchObject({
        earlyArrivalMinutes: 15,
        graceMinutes: 30,
        earlyArrivalMaxMinutes: 45,
      });
    });

    const expectRejection = async (
      promise: Promise<unknown>,
      status: HttpStatus,
      code: string,
    ) => {
      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(promise).rejects.toBeInstanceOf(FormattedException);
      // eslint-disable-next-line @typescript-eslint/await-thenable
      await expect(promise).rejects.toMatchObject({
        status,
        response: expect.objectContaining({ code }) as unknown,
      });
    };

    it('rechaza una estadía que cruza el cierre', async () => {
      await expectRejection(
        service.quote(
          'tenant-once',
          {
            vehiclePlate: 'AB123CD',
            entryAt: ar('2026-09-28T21:00:00').toISOString(),
            exitAt: ar('2026-09-29T01:00:00').toISOString(),
          },
          USER,
          NOW,
        ),
        HttpStatus.UNPROCESSABLE_ENTITY,
        'RESERVATION_OUTSIDE_OPENING_HOURS',
      );
    });

    it('rechaza reservar si la playa no toma reservas', async () => {
      mockTenantClient.service.findFirst.mockResolvedValue(
        reservationService({ reservationRate: null }),
      );
      await expectRejection(
        service.quote('tenant-once', window, USER, NOW),
        HttpStatus.UNPROCESSABLE_ENTITY,
        'DRIVER_RESERVATIONS_DISABLED',
      );
    });

    it('rechaza una ventana a más de 7 días', async () => {
      await expectRejection(
        service.quote(
          'tenant-once',
          {
            vehiclePlate: 'AB123CD',
            entryAt: ar('2026-10-06T10:00:00').toISOString(),
            exitAt: ar('2026-10-06T12:00:00').toISOString(),
          },
          USER,
          NOW,
        ),
        HttpStatus.BAD_REQUEST,
        'RESERVATION_ENTRY_TOO_FAR',
      );
    });

    describe('con vehiclePlate', () => {
      const withPlate = { ...window, vehiclePlate: 'AB123CD' };

      it('cotiza si el tipo del vehículo está aceptado', async () => {
        driverVehicles.findOwnedCategory.mockResolvedValue('suv');
        const quote = await service.quote('tenant-once', withPlate, USER, NOW);
        expect(quote.totalArs).toBe(5400);
        expect(driverVehicles.findOwnedCategory).toHaveBeenCalledWith(
          USER,
          'AB123CD',
          'tenant-once',
        );
      });

      it('rechaza un tipo de vehículo que la playa no acepta', async () => {
        driverVehicles.findOwnedCategory.mockResolvedValue('motorcycle');
        await expectRejection(
          service.quote('tenant-once', withPlate, USER, NOW),
          HttpStatus.UNPROCESSABLE_ENTITY,
          'RESERVATION_VEHICLE_CATEGORY_NOT_ACCEPTED',
        );
      });

      it.each(['pickup', 'van'])(
        'rechaza la categoría %s si la playa sólo acepta auto y SUV (422)',
        async (category) => {
          driverVehicles.findOwnedCategory.mockResolvedValue(category);
          await expectRejection(
            service.quote('tenant-once', withPlate, USER, NOW),
            HttpStatus.UNPROCESSABLE_ENTITY,
            'RESERVATION_VEHICLE_CATEGORY_NOT_ACCEPTED',
          );
        },
      );

      it('rechaza una patente que no es del conductor', async () => {
        driverVehicles.findOwnedCategory.mockResolvedValue(null);
        await expectRejection(
          service.quote('tenant-once', withPlate, USER, NOW),
          HttpStatus.UNPROCESSABLE_ENTITY,
          'RESERVATION_VEHICLE_NOT_FOUND',
        );
      });

      it('sin patente no devuelve una tarifa arbitraria', async () => {
        await expectRejection(
          service.quote(
            'tenant-once',
            { ...window, vehiclePlate: undefined },
            USER,
            NOW,
          ),
          HttpStatus.UNPROCESSABLE_ENTITY,
          'RESERVATION_VEHICLE_NOT_FOUND',
        );
        expect(driverVehicles.findOwnedCategory).not.toHaveBeenCalled();
      });

      it('quoteForReservation valida el tipo que le pasan', async () => {
        await expectRejection(
          service.quoteForReservation('tenant-once', window, NOW, 'motorcycle'),
          HttpStatus.UNPROCESSABLE_ENTITY,
          'RESERVATION_VEHICLE_CATEGORY_NOT_ACCEPTED',
        );
      });
    });

    describe('con horario propio de reservas', () => {
      beforeEach(() => {
        mockTenantClient.service.findFirst.mockResolvedValue(
          reservationService({ reservationHoursMode: 'custom' }),
        );
        // Mar 09:00–13:00 (2026-09-29 es martes).
        mockTenantClient.reservationHour.findMany.mockResolvedValue([
          {
            day: ScheduleDay.tuesday,
            openMinute: 9 * 60,
            closeMinute: 13 * 60,
          },
        ]);
      });

      const tuesday = (from: string, to: string) => ({
        vehiclePlate: 'AB123CD',
        entryAt: ar(`2026-09-29T${from}:00`).toISOString(),
        exitAt: ar(`2026-09-29T${to}:00`).toISOString(),
      });

      it('cotiza una estadía dentro de los rangos', async () => {
        const quote = await service.quote(
          'tenant-once',
          tuesday('10:00', '12:00'),
          USER,
          NOW,
        );
        expect(quote.totalArs).toBe(3600);
      });

      it.each([
        ['empieza antes', '08:00', '10:00'],
        ['termina después', '12:00', '14:00'],
        ['queda del todo afuera', '15:00', '17:00'],
      ])('rechaza una estadía que %s', async (_n, from, to) => {
        await expectRejection(
          service.quote('tenant-once', tuesday(from, to), USER, NOW),
          HttpStatus.UNPROCESSABLE_ENTITY,
          'RESERVATION_OUTSIDE_RESERVATION_HOURS',
        );
      });

      it('mantiene el chequeo de la apertura (va primero)', async () => {
        await expectRejection(
          service.quote(
            'tenant-once',
            {
              vehiclePlate: 'AB123CD',
              entryAt: ar('2026-09-29T21:00:00').toISOString(),
              exitAt: ar('2026-09-30T01:00:00').toISOString(),
            },
            USER,
            NOW,
          ),
          HttpStatus.UNPROCESSABLE_ENTITY,
          'RESERVATION_OUTSIDE_OPENING_HOURS',
        );
      });
    });

    it('devuelve 404 si la playa no es pública', async () => {
      prisma.tenant.findFirst.mockResolvedValue(null);
      await expectRejection(
        service.quote('otra', window, USER, NOW),
        HttpStatus.NOT_FOUND,
        'DRIVER_PARKING_NOT_FOUND',
      );
    });
  });
});
