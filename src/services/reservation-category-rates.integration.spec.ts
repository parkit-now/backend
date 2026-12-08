import { afterAll, beforeAll, describe, expect, it } from 'bun:test';
import { PrismaClient, ScheduleDay, ServiceCode } from '@prisma/client';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';
import { TenantContextService } from '../database/tenant-context.service';
import { prismaForTenant } from '../database/prisma-tenant';
import type { PrismaService } from '../database/prisma.service';
import { ServicesService } from './services.service';
import { DriverService } from '../driver/driver.service';
import type { DriverVehiclesService } from '../driver/driver-vehicles.service';

const url = process.env.RESERVATION_CATEGORY_DATABASE_URL;
if (url) {
  const target = new URL(url);
  if (
    !['localhost', '127.0.0.1'].includes(target.hostname) ||
    target.pathname !== '/parkit_reservation_tests'
  ) {
    throw new Error(
      'Reservation tests require the isolated local parkit_reservation_tests database',
    );
  }
}

describe.skipIf(!url)('category rates: isolated PostgreSQL', () => {
  const pool = new Pool({ connectionString: url });
  const prisma = new PrismaClient({ adapter: new PrismaPg(pool) });
  const context = new TenantContextService();
  const db = new Proxy(prisma, {
    get(target, key) {
      if (key === 'getTenantClient')
        return () => prismaForTenant(prisma, context.getTenantIdOrThrow());
      const value: unknown = Reflect.get(target, key);
      return typeof value === 'function'
        ? (value.bind(target) as unknown)
        : value;
    },
  }) as unknown as PrismaService;
  const services = new ServicesService(db, context);
  const driver = new DriverService(db, {} as DriverVehiclesService);
  const tenantId = crypto.randomUUID();
  const cheap = crypto.randomUUID();
  const premium = crypto.randomUUID();
  const mappings = [
    { category: 'car', rateId: cheap },
    { category: 'suv', rateId: premium },
  ];
  const run = <T>(fn: () => T) => context.runWithTenant(tenantId, fn);
  const now = new Date('2030-01-01T10:00:00Z');
  const window = {
    entryAt: '2030-01-01T12:00:00Z',
    exitAt: '2030-01-01T13:30:00Z',
  };

  beforeAll(async () => {
    await prisma.tenant.create({
      data: {
        id: tenantId,
        name: 'Isolated reservation test',
        latitude: -34.6,
        longitude: -58.4,
        settings: { capacity: { total: 20 } },
      },
    });
    for (const [id, price] of [
      [cheap, 1200],
      [premium, 2400],
    ] as const) {
      await prisma.rate.create({
        data: {
          id,
          tenantId,
          name: id === cheap ? 'Auto' : 'Premium',
          hourPriceArs: price,
          fractionPriceArs: price / 12,
          mediaEstadiaPriceArs: price * 6,
          stayPriceArs: price * 10,
        },
      });
    }
    await prisma.service.create({
      data: {
        tenantId,
        code: ServiceCode.ADVANCE_RESERVATION,
        reservableSpots: 10,
      },
    });
    await prisma.schedule.createMany({
      data: Object.values(ScheduleDay).map((day) => ({
        tenantId,
        day,
        openMinute: 0,
        closeMinute: 1440,
      })),
    });
    await prisma.mpAccount.create({
      data: {
        tenantId,
        mpUserId: 'test-only',
        accessToken: 'not-a-token',
        refreshToken: 'not-a-token',
        accessTokenExpiresAt: new Date('2099-01-01'),
      },
    });
  });

  afterAll(async () => {
    await prisma.reservationCategoryRate.deleteMany({ where: { tenantId } });
    await prisma.tenant.delete({ where: { id: tenantId } });
    await prisma.$disconnect();
    await pool.end();
  });

  it('publishes category rates and rejects one of two concurrent owner edits', async () => {
    const configured = await run(() =>
      services.updateService('ADVANCE_RESERVATION', {
        expectedVersion: 1,
        reservationCategoryRates: mappings,
        enabled: true,
      }),
    );
    expect(configured.readiness.ready).toBe(true);
    expect(configured.reservationCategoryRates).toHaveLength(2);
    const results = await Promise.allSettled(
      [1, 2].map(() =>
        run(() =>
          services.updateService('ADVANCE_RESERVATION', {
            expectedVersion: configured.version,
            reservationCategoryRates: mappings,
          }),
        ),
      ),
    );
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    const failed = results.find((r) => r.status === 'rejected');
    expect(failed?.status === 'rejected' ? failed.reason : null).toMatchObject({
      status: 409,
    });
  });

  it('quotes different categories and pauses/reactivates only the referenced rate', async () => {
    expect(
      (await driver.quoteForReservation(tenantId, window, now, 'car')).quote
        .totalArs,
    ).toBe(1800);
    expect(
      (await driver.quoteForReservation(tenantId, window, now, 'suv')).quote
        .totalArs,
    ).toBe(3600);
    await prisma.rate.update({
      where: { id: cheap },
      data: { isActive: false },
    });
    expect(await driver.findOne(tenantId, now, 'car')).toMatchObject({
      acceptsReservations: false,
      reservationHourPriceArs: null,
    });
    expect(await driver.findOne(tenantId, now, 'suv')).toMatchObject({
      acceptsReservations: true,
      reservationHourPriceArs: 2400,
    });
    await prisma.rate.update({
      where: { id: cheap },
      data: { isActive: true },
    });
    expect(await driver.findOne(tenantId, now, 'car')).toMatchObject({
      acceptsReservations: true,
      reservationHourPriceArs: 1200,
    });
  });

  it('holds the selected rate stable until the reservation transaction ends', async () => {
    let release!: () => void;
    let quoted!: () => void;
    const barrier = new Promise<void>((resolve) => {
      quoted = resolve;
    });
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const reservation = prisma.$transaction(async (tx) => {
      const value = await driver.quoteForReservation(
        tenantId,
        window,
        now,
        'car',
        tx,
      );
      quoted();
      await hold;
      return value.quote;
    });
    await barrier;
    let changed = false;
    const update = prisma.rate
      .update({ where: { id: cheap }, data: { hourPriceArs: 1500 } })
      .then(() => {
        changed = true;
      });
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(changed).toBe(false);
    release();
    expect((await reservation).rate.hourPriceArs).toBe(1200);
    await update;
    expect(
      (await driver.quoteForReservation(tenantId, window, now, 'car')).quote
        .rate.hourPriceArs,
    ).toBe(1500);
  });
});
