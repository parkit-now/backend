import { HttpStatus, Injectable, Optional } from '@nestjs/common';
import { MembershipRole, PaymentIntentStatus, Prisma } from '@prisma/client';
import type { PaymentMethodType, User, UserMembership } from '@prisma/client';
import { AuditActions } from '../audit/audit.service';
import type { CreatedInvoice } from '../arca/invoices.service';
import { InvoicesService } from '../arca/invoices.service';
import { lockEntryInvoice } from '../arca/entry-invoice-lock';
import { lockArcaAccounts } from '../arca/arca-account-lock';
import { isValidCuit, normalizeCuit } from '../arca/arca-cuit';
import { ErrorCodes } from '../utils/exceptions/error-codes';
import { FormattedException } from '../utils/exceptions/http-exception/formatted-exeption';
import { PrismaService } from '../database/prisma.service';
import { TenantContextService } from '../database/tenant-context.service';
import { CloseEntryDto } from './dto/close-entry.dto';
import { CloseEntryResponseDto } from './dto/close-entry-response.dto';
import { DeleteEntryDto } from './dto/delete-entry.dto';
import { DeleteEntryResponseDto } from './dto/delete-entry-response.dto';
import { CorrectEntryDto } from './dto/correct-entry.dto';
import { CreateEntryDto } from './dto/create-entry.dto';
import { EntryChangesQueryDto } from './dto/entry-changes-query.dto';
import { EntryDto } from './dto/entry.dto';
import { LprEntryDto } from './dto/lpr-entry.dto';
import { calcAmountDue, calcStayPrice } from './pricing';
import {
  claimReservationForArrival,
  completeReservationForExit,
} from '../reservations/reservation-checkin';
import { isVehicleCategory } from '../vehicle-categories/vehicle-categories';
import {
  EMPTY_VEHICLE_SNAPSHOT,
  resolveVehicleSnapshot,
} from './vehicle-snapshot';
import { PaymentLineDto } from '../payment-transactions/dto/payment-line.dto';
import { inferPaymentMethodTypeFromName } from '../payment-transactions/payment-method-type';
import { toPaymentTransactionDto } from '../payment-transactions/payment-transactions.service';

type PrismaEntry = Prisma.EntryGetPayload<Record<string, never>>;
type EntryWithAuditRelations = Prisma.EntryGetPayload<{
  include: { cashSession: true; paymentTransactions: true };
}>;
type PaymentSnapshot = {
  id: string;
  paymentMethodId: string | null;
  paymentMethodName: string;
  amount: number;
};
type EntryAuditSnapshot = {
  id: string;
  plate: string;
  color: string | null;
  cochera: string | null;
  notes: string | null;
  enteredAt: string;
  leftAt: string | null;
  amountPaid: number | null;
  vehicleBrand: string | null;
  vehicleModel: string | null;
  vehicleType: string | null;
  vehicleTypeId: string | null;
  vehicleCategory: string | null;
  rateId: string | null;
  rateSnapshotName: string | null;
  rateSnapshotHourPriceArs: number | null;
  rateSnapshotStayPriceArs: number | null;
  rateSnapshotFractionPriceArs: number | null;
  rateSnapshotMediaEstadiaPriceArs: number | null;
  cashSessionId: string | null;
  ticketNumber: number | null;
  manuallyInvoiced: boolean;
  manualInvoiceNumber: string | null;
  manualInvoiceType: string | null;
  manualInvoicePointOfSale: string | null;
  manualInvoiceArcaAccountId: string | null;
  manualInvoiceIssuerCuit: string | null;
  manualInvoiceIssuerName: string | null;
  /** Prepago de la reserva vinculada: lo sugerido es el excedente. */
  prepaidAmountArs: number | null;
  payments: PaymentSnapshot[];
};
type CorrectionEconomicImpact = {
  suggestedBefore: number | null;
  suggestedAfter: number | null;
  suggestedDelta: number | null;
  chargedBefore: number | null;
  chargedAfter: number | null;
  chargedDelta: number | null;
  deltaVsSuggestedAfter: number | null;
  /**
   * Sólo con la estadía abierta: lo que se debía cobrar suponiendo que el auto
   * salía en el momento de la corrección. Sin esto, mover el ingreso más tarde
   * en un auto que sigue adentro no tiene impacto en plata.
   */
  projectedSuggestedBefore?: number | null;
  projectedSuggestedAfter?: number | null;
  projectedSuggestedDelta?: number | null;
};

const MONEY_EPSILON = 0.005;
const UNDERCHARGE_RATIO = 0.95;
const NON_AUDITED_CORRECTION_FIELDS = new Set<keyof EntryAuditSnapshot>([
  'color',
  'notes',
]);

function toDto(entry: PrismaEntry): EntryDto {
  return {
    id: entry.id,
    tenantId: entry.tenantId,
    plate: entry.plate,
    color: entry.color,
    cochera: entry.cochera,
    notes: entry.notes,
    enteredAt: entry.enteredAt,
    leftAt: entry.leftAt,
    amountPaid: entry.amountPaid !== null ? Number(entry.amountPaid) : null,
    vehicleBrand: entry.vehicleBrand,
    vehicleModel: entry.vehicleModel,
    rateId: entry.rateId,
    rateSnapshotName: entry.rateSnapshotName,
    rateSnapshotHourPriceArs:
      entry.rateSnapshotHourPriceArs !== null
        ? Number(entry.rateSnapshotHourPriceArs)
        : null,
    rateSnapshotStayPriceArs:
      entry.rateSnapshotStayPriceArs !== null
        ? Number(entry.rateSnapshotStayPriceArs)
        : null,
    rateSnapshotFractionPriceArs:
      entry.rateSnapshotFractionPriceArs !== null
        ? Number(entry.rateSnapshotFractionPriceArs)
        : null,
    rateSnapshotMediaEstadiaPriceArs:
      entry.rateSnapshotMediaEstadiaPriceArs !== null
        ? Number(entry.rateSnapshotMediaEstadiaPriceArs)
        : null,
    cashSessionId: entry.cashSessionId,
    ticketNumber: entry.ticketNumber,
    manuallyInvoiced: entry.manuallyInvoiced,
    manualInvoiceNumber: entry.manualInvoiceNumber,
    manualInvoiceType: entry.manualInvoiceType,
    manualInvoicePointOfSale: entry.manualInvoicePointOfSale,
    manualInvoiceArcaAccountId: entry.manualInvoiceArcaAccountId,
    manualInvoiceIssuerCuit: entry.manualInvoiceIssuerCuit,
    manualInvoiceIssuerName: entry.manualInvoiceIssuerName,
    source: entry.source,
    vehicleType: entry.vehicleType,
    vehicleTypeId: entry.vehicleTypeId,
    // La columna es varchar con FK: siempre es una categoría de la lista, pero
    // si una migración agrega una y este código es viejo, no se inventa nada.
    vehicleCategory: isVehicleCategory(entry.vehicleCategory)
      ? entry.vehicleCategory
      : null,
    entryImageUrl: entry.entryImageUrl,
    entryCameraId: entry.entryCameraId,
    exitImageUrl: entry.exitImageUrl,
    exitCameraId: entry.exitCameraId,
    whitelistId: entry.whitelistId,
    reservationId: entry.reservationId,
    prepaidAmountArs: toNumber(entry.prepaidAmountArs),
    version: entry.version,
    syncSeq: entry.syncSeq,
    updatedAt: entry.updatedAt,
    deletedAt: entry.deletedAt,
  };
}

function toNumber(
  value: Prisma.Decimal | number | null | undefined,
): number | null {
  if (value === null || value === undefined) return null;
  return Number(value);
}

/**
 * Monto que el operador DEBERÍA haber cobrado, según el snapshot de tarifa
 * congelado en el ingreso.
 *
 * Wrapper delgado: la política de cobro vive en `calcStayPrice`, gemela de la
 * del desktop. Acá solo se convierten fechas a minutos y `null` a 0 — el motor
 * ya distingue "precio ausente" de "precio cero" donde importa.
 */
function calcSuggestedAmount(input: {
  enteredAt: Date;
  leftAt: Date;
  hourPrice: number | null;
  stayPrice: number | null;
  fractionPrice: number | null;
  mediaEstadiaPrice: number | null;
  /**
   * Prepago de la reserva vinculada. El operador cobra sólo el excedente, así
   * que lo sugerido —y lo que mide el detector de subcobro— es eso: sin
   * descontarlo, cada salida con reserva quedaría marcada como subcobro.
   */
  prepaidAmount?: number | null;
}): number {
  const totalMinutes =
    (input.leftAt.getTime() - input.enteredAt.getTime()) / 60000;

  const stay = calcStayPrice(totalMinutes, {
    hour: input.hourPrice ?? 0,
    fraction: input.fractionPrice ?? 0,
    mediaEstadia: input.mediaEstadiaPrice ?? 0,
    stay: input.stayPrice ?? 0,
  });
  return calcAmountDue(stay, input.prepaidAmount);
}

function roundMoney(value: number): number {
  return Math.round(value * 100) / 100;
}

/**
 * Resuelve el `payment_method_type` de cada línea de pago: el snapshot del que
 * depende el arqueo de caja del desktop.
 *
 * La columna es NOT NULL y sin DEFAULT (ver
 * 20260913200901_payment_transactions_method_type_snapshot.sql), así que esto
 * corre en TODOS los caminos que insertan pagos. Deliberadamente no hay
 * DEFAULT: un 'other' por omisión sobre un cobro en efectivo haría desaparecer
 * la plata del arqueo en silencio, que es el bug que estamos matando.
 *
 * Precedencia, de mejor a peor:
 *
 *   1. `line.paymentMethodType` — lo que mandó el cliente. Gana porque esto es
 *      un SNAPSHOT: vale lo que el operador tenía en pantalla al cobrar, no lo
 *      que la tabla diga después. Mismo criterio que `paymentMethodName`, que
 *      tampoco se pisa con el nombre actual del método.
 *   2. `payment_methods.type` por id. Exacto, y es lo que salva a los desktops
 *      viejos: todavía no mandan el tipo, pero sí mandan el id.
 *   3. Inferir del nombre. Último recurso, sólo para un cliente viejo cobrando
 *      con un método ya borrado. Ver `inferPaymentMethodTypeFromName`.
 *
 * Una sola query para todas las líneas, no una por línea.
 */
async function resolvePaymentLineTypes(
  tx: Pick<Prisma.TransactionClient, 'paymentMethod'>,
  tenantId: string,
  lines: PaymentLineDto[],
): Promise<Map<string, PaymentMethodType>> {
  const resolved = new Map<string, PaymentMethodType>();

  const idsToLookUp = [
    ...new Set(
      lines
        .filter((line) => line.paymentMethodType === undefined)
        .map((line) => line.paymentMethodId)
        .filter((id): id is string => !!id),
    ),
  ];

  const typeById = new Map<string, PaymentMethodType>();
  if (idsToLookUp.length > 0) {
    const methods = await tx.paymentMethod.findMany({
      where: { tenantId, id: { in: idsToLookUp } },
      select: { id: true, type: true },
    });
    for (const method of methods) typeById.set(method.id, method.type);
  }

  for (const line of lines) {
    resolved.set(
      line.id,
      line.paymentMethodType ??
        (line.paymentMethodId
          ? typeById.get(line.paymentMethodId)
          : undefined) ??
        inferPaymentMethodTypeFromName(line.paymentMethodName),
    );
  }

  return resolved;
}

/**
 * Quema los `payment_intents` que financian este cierre: `approved` →
 * `consumed`, DENTRO de la transacción que cierra la estadía.
 *
 * ## Por qué va acá adentro y no en un endpoint aparte
 *
 * Porque cerrar la estadía y quemar el intento tienen que ser ATÓMICOS, y las
 * dos mitades rotas cuestan plata en direcciones opuestas:
 *
 *   · Si la estadía cierra y el intento queda en `approved`, ese mismo cobro se
 *     puede volver a mandar en el cierre de OTRA estadía. El arqueo cuenta dos
 *     veces una plata que entró una sola vez, y el faltante se lo come el
 *     operador del turno.
 *   · Si el intento se quema y el cierre falla, el cliente pagó y la estadía
 *     sigue abierta: el auto no sale sin que alguien cobre de nuevo a mano.
 *
 * Van juntos o no va ninguno. Por eso recibe el `tx` y no el cliente de Prisma.
 *
 * ## Por qué `updateMany` con guarda y no `update` + `if`
 *
 * Porque el `WHERE` completo —id, playa, estadía, `approved` y monto— viaja en
 * la MISMA sentencia que el `SET`, así que Postgres lo resuelve bajo el lock de
 * la fila. Un `findFirst` seguido de un `update` dejaría una ventana entre la
 * lectura y la escritura, y esa ventana es exactamente el doble consumo que
 * estamos evitando: dos cierres concurrentes leerían `approved` los dos.
 *
 * `count === 0` cubre de una los cinco casos malos —ya consumido, de otra
 * estadía, de otra playa, monto distinto, nunca aprobado— y todos salen por el
 * mismo 409. El porqué de no distinguirlos está en
 * `ErrorCodes.PAYMENT_INTENT_NOT_CONSUMABLE`.
 *
 * ## El `tenantId` explícito no es decorativo
 *
 * ⚠️ `PaymentIntent` NO está en `TENANT_MODELS` (`src/database/prisma-tenant.ts`)
 * a propósito: sus dos escritores principales —el webhook público de Mercado
 * Pago y el reconciliador— corren sin tenant en el `AsyncLocalStorage`. La
 * extensión de Prisma NO inyecta `WHERE tenant_id` acá. Sacarlo del `where` de
 * abajo convierte esto en una fuga entre playas sin red debajo.
 *
 * ## El epsilon
 *
 * `amount` es `Decimal(12,2)` en Postgres y `number` en JS. `MONEY_EPSILON`
 * (medio centavo) evita que un desfasaje de representación trabe un cobro
 * legítimo; es la misma tolerancia que ya usa el detector de subcobro. El rango
 * sigue siendo mucho más chico que un centavo, así que no deja pasar un intent
 * de $2.000 contra una línea de $2.001.
 */
async function consumePaymentIntents(
  tx: Pick<Prisma.TransactionClient, 'paymentIntent'>,
  tenantId: string,
  entryId: string,
  leftAt: Date,
  lines: PaymentLineDto[],
): Promise<void> {
  // El 99% de los cierres son en efectivo y no mandan ningún intento: se van
  // por acá sin pagar una sola query de más.
  const withIntent = lines.filter((line) => line.paymentIntentId);
  if (withIntent.length === 0) return;

  for (const line of withIntent) {
    const burned = await tx.paymentIntent.updateMany({
      where: {
        id: line.paymentIntentId,
        tenantId,
        entryId,
        status: PaymentIntentStatus.approved,
        amount: {
          gte: line.amount - MONEY_EPSILON,
          lte: line.amount + MONEY_EPSILON,
        },
      },
      data: {
        status: PaymentIntentStatus.consumed,
        consumedAt: leftAt,
        // El `payment_transaction` que acaba de nacer. El id lo generó el
        // cliente (UUIDv7, ver `PaymentLineDto.id`), así que ya lo tenemos sin
        // releer nada. No hay FK: `payment_transactions` es tenant-local y con
        // borrado lógico, ver el docblock del modelo.
        paymentTransactionId: line.id,
      },
    });

    if (burned.count === 0) {
      throw new FormattedException(
        'Conflict',
        HttpStatus.CONFLICT,
        `Payment intent ${line.paymentIntentId} cannot be consumed: it was already consumed, belongs to another entry or entity, is not approved, or its amount does not match the payment line.`,
        `/tenants/:tenantId/entries/${entryId}`,
        ErrorCodes.PAYMENT_INTENT_NOT_CONSUMABLE,
      );
    }
  }
}

function activePayments(entry: EntryWithAuditRelations): PaymentSnapshot[] {
  return entry.paymentTransactions
    .filter((tx) => (tx as { deletedAt?: Date | null }).deletedAt == null)
    .map((tx) => ({
      id: tx.id,
      paymentMethodId: tx.paymentMethodId,
      paymentMethodName: tx.paymentMethodName,
      amount: Number(tx.amount),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function snapshotEntry(entry: EntryWithAuditRelations): EntryAuditSnapshot {
  return {
    id: entry.id,
    plate: entry.plate,
    color: entry.color,
    cochera: entry.cochera,
    notes: entry.notes,
    enteredAt: entry.enteredAt.toISOString(),
    leftAt: entry.leftAt ? entry.leftAt.toISOString() : null,
    amountPaid: toNumber(entry.amountPaid),
    vehicleBrand: entry.vehicleBrand,
    vehicleModel: entry.vehicleModel,
    vehicleType: entry.vehicleType,
    vehicleTypeId: entry.vehicleTypeId,
    vehicleCategory: entry.vehicleCategory,
    rateId: entry.rateId,
    rateSnapshotName: entry.rateSnapshotName,
    rateSnapshotHourPriceArs: toNumber(entry.rateSnapshotHourPriceArs),
    rateSnapshotStayPriceArs: toNumber(entry.rateSnapshotStayPriceArs),
    rateSnapshotFractionPriceArs: toNumber(entry.rateSnapshotFractionPriceArs),
    rateSnapshotMediaEstadiaPriceArs: toNumber(
      entry.rateSnapshotMediaEstadiaPriceArs,
    ),
    cashSessionId: entry.cashSessionId,
    ticketNumber: entry.ticketNumber,
    manuallyInvoiced: entry.manuallyInvoiced,
    manualInvoiceNumber: entry.manualInvoiceNumber,
    manualInvoiceType: entry.manualInvoiceType,
    manualInvoicePointOfSale: entry.manualInvoicePointOfSale,
    manualInvoiceArcaAccountId: entry.manualInvoiceArcaAccountId,
    manualInvoiceIssuerCuit: entry.manualInvoiceIssuerCuit,
    manualInvoiceIssuerName: entry.manualInvoiceIssuerName,
    prepaidAmountArs: toNumber(entry.prepaidAmountArs),
    payments: activePayments(entry),
  };
}

function diffSnapshots(
  before: EntryAuditSnapshot,
  after: EntryAuditSnapshot,
): Array<keyof EntryAuditSnapshot> {
  const fields: Array<keyof EntryAuditSnapshot> = [
    'plate',
    'color',
    'cochera',
    'notes',
    'enteredAt',
    'leftAt',
    'amountPaid',
    'vehicleBrand',
    'vehicleModel',
    'vehicleType',
    'vehicleTypeId',
    'vehicleCategory',
    'rateId',
    'rateSnapshotName',
    'rateSnapshotHourPriceArs',
    'rateSnapshotStayPriceArs',
    'rateSnapshotFractionPriceArs',
    'rateSnapshotMediaEstadiaPriceArs',
    'manuallyInvoiced',
    'manualInvoiceNumber',
    'manualInvoiceType',
    'manualInvoicePointOfSale',
    'manualInvoiceArcaAccountId',
    'manualInvoiceIssuerCuit',
    'manualInvoiceIssuerName',
    'payments',
  ];

  return fields.filter(
    (field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]),
  );
}

function hasPaymentAmountChange(
  before: PaymentSnapshot[],
  after: PaymentSnapshot[],
): boolean {
  const beforeTotal = before.reduce((sum, payment) => sum + payment.amount, 0);
  const afterTotal = after.reduce((sum, payment) => sum + payment.amount, 0);
  return Math.abs(beforeTotal - afterTotal) > MONEY_EPSILON;
}

function snapshotSuggestedAmount(
  snapshot: EntryAuditSnapshot,
  leftAtFallback?: Date,
): number | null {
  if (!snapshot.enteredAt) return null;
  if (!snapshot.leftAt && !leftAtFallback) return null;
  const enteredAt = new Date(snapshot.enteredAt);
  const leftAt = snapshot.leftAt
    ? new Date(snapshot.leftAt)
    : (leftAtFallback as Date);
  if (
    Number.isNaN(enteredAt.getTime()) ||
    Number.isNaN(leftAt.getTime()) ||
    leftAt.getTime() <= enteredAt.getTime()
  ) {
    return null;
  }
  return roundMoney(
    calcSuggestedAmount({
      enteredAt,
      leftAt,
      hourPrice: snapshot.rateSnapshotHourPriceArs,
      stayPrice: snapshot.rateSnapshotStayPriceArs,
      fractionPrice: snapshot.rateSnapshotFractionPriceArs,
      mediaEstadiaPrice: snapshot.rateSnapshotMediaEstadiaPriceArs,
      prepaidAmount: snapshot.prepaidAmountArs,
    }),
  );
}

function snapshotChargedAmount(snapshot: EntryAuditSnapshot): number | null {
  if (snapshot.amountPaid !== null) return roundMoney(snapshot.amountPaid);
  if (snapshot.payments.length === 0) return null;
  return roundMoney(
    snapshot.payments.reduce((sum, payment) => sum + payment.amount, 0),
  );
}

function delta(left: number | null, right: number | null): number | null {
  return left === null || right === null ? null : roundMoney(left - right);
}

function correctionEconomicImpact(
  before: EntryAuditSnapshot,
  after: EntryAuditSnapshot,
  correctedAt: Date,
): CorrectionEconomicImpact {
  const suggestedBefore = snapshotSuggestedAmount(before);
  const suggestedAfter = snapshotSuggestedAmount(after);
  const chargedBefore = snapshotChargedAmount(before);
  const chargedAfter = snapshotChargedAmount(after);
  const impact: CorrectionEconomicImpact = {
    suggestedBefore,
    suggestedAfter,
    suggestedDelta: delta(suggestedAfter, suggestedBefore),
    chargedBefore,
    chargedAfter,
    chargedDelta: delta(chargedAfter, chargedBefore),
    deltaVsSuggestedAfter: delta(suggestedAfter, chargedAfter),
  };
  if (!before.leftAt || !after.leftAt) {
    const projectedBefore = snapshotSuggestedAmount(before, correctedAt);
    const projectedAfter = snapshotSuggestedAmount(after, correctedAt);
    impact.projectedSuggestedBefore = projectedBefore;
    impact.projectedSuggestedAfter = projectedAfter;
    impact.projectedSuggestedDelta = delta(projectedAfter, projectedBefore);
  }
  return impact;
}

/**
 * Si la corrección puede hacerle perder plata al dueño: baja lo cobrado, o baja
 * lo que se debía cobrar (proyectado si la estadía sigue abierta) sin que lo
 * cobrado lo cubra. Es lo que decide la severidad del evento: cambiar el medio
 * de pago, la patente o mover el ingreso ANTES no es una advertencia.
 *
 * Mismo criterio que la pantalla de Auditoría del dueño
 * (`front-web/.../auditoria/correctionRisk.ts`).
 */
function correctionCanCauseLoss(impact: CorrectionEconomicImpact): boolean {
  if (impact.chargedDelta !== null && impact.chargedDelta < -MONEY_EPSILON) {
    return true;
  }
  const suggestedDelta =
    impact.suggestedDelta ?? impact.projectedSuggestedDelta;
  const suggestedBefore =
    impact.suggestedBefore ?? impact.projectedSuggestedBefore ?? null;
  if (
    suggestedDelta === null ||
    suggestedDelta === undefined ||
    suggestedDelta >= -MONEY_EPSILON
  ) {
    return false;
  }
  // Estadía cerrada que sigue cobrando lo que se debía antes de corregir: el
  // sugerido bajó, pero no se perdió nada.
  if (
    impact.suggestedAfter !== null &&
    impact.chargedAfter !== null &&
    suggestedBefore !== null &&
    impact.chargedAfter >= suggestedBefore - MONEY_EPSILON
  ) {
    return false;
  }
  return true;
}

function actorRole(membership?: UserMembership | null): string {
  return membership?.role ?? 'admin';
}

type EntryChangesResponse = {
  items: EntryDto[];
  maxSeq: number;
};

type EntryIdsResponse = {
  ids: string[];
};

@Injectable()
export class EntriesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly tenantContext: TenantContextService,
    // Opcional: la facturación es un agregado del cierre, no una dependencia.
    // Sin ella (tests, módulos que no importan ArcaModule) se cierra igual.
    @Optional() private readonly invoices?: InvoicesService,
  ) {}

  async createEntry(data: CreateEntryDto): Promise<EntryDto> {
    const tenantId = this.tenantContext.getTenantIdOrThrow();
    const plate = data.plate.toUpperCase();

    const entry = await this.prisma.$transaction(async (tx) => {
      const existing = await tx.entry.findFirst({
        where: { tenantId, plate, leftAt: null, deletedAt: null },
      });
      if (existing) {
        throw new FormattedException(
          'Duplicate active stay',
          HttpStatus.CONFLICT,
          `Plate ${plate} already has an active stay.`,
          `/tenants/${tenantId}/entries`,
          ErrorCodes.ENTRY_DUPLICATE_ACTIVE_STAY,
        );
      }

      // Reserva: la que eligió la caja (banner) o, si no vino o ya no vale, la
      // de esta patente dentro de su ventana de llegada. Cubre los ingresos
      // sin conexión, que llegan acá recién al sincronizar, con su
      // `enteredAt` original. Nunca se rechaza el ingreso por esto.
      const enteredAt = new Date(data.enteredAt);
      const link = await claimReservationForArrival(tx, {
        tenantId,
        plate,
        at: enteredAt,
        reservationId: data.reservationId,
      });

      // Una caja vieja no manda tipo ni categoría: el ingreso queda sin ellos,
      // como hasta ahora. Nunca se rechaza por esto.
      const vehicle =
        data.vehicleTypeId || data.vehicleCategory
          ? await resolveVehicleSnapshot(tx, tenantId, {
              vehicleTypeId: data.vehicleTypeId,
              vehicleCategory: data.vehicleCategory,
            })
          : EMPTY_VEHICLE_SNAPSHOT;

      return tx.entry.create({
        data: {
          id: data.id,
          tenantId,
          plate,
          color: data.color,
          cochera: data.cochera,
          notes: data.notes,
          enteredAt,
          vehicleBrand: data.vehicleBrand,
          vehicleModel: data.vehicleModel,
          vehicleType: vehicle.vehicleType,
          vehicleTypeId: vehicle.vehicleTypeId,
          vehicleCategory: vehicle.vehicleCategory,
          rateId: data.rateId,
          rateSnapshotName: data.rateSnapshotName,
          rateSnapshotHourPriceArs: data.rateSnapshotHourPriceArs,
          rateSnapshotStayPriceArs: data.rateSnapshotStayPriceArs,
          rateSnapshotFractionPriceArs: data.rateSnapshotFractionPriceArs,
          rateSnapshotMediaEstadiaPriceArs:
            data.rateSnapshotMediaEstadiaPriceArs,
          cashSessionId: data.cashSessionId,
          ticketNumber: data.ticketNumber,
          reservationId: link?.reservationId ?? null,
          prepaidAmountArs: link?.prepaidAmountArs ?? null,
        },
      });
    });

    return toDto(entry);
  }

  async findAll(): Promise<EntryDto[]> {
    const tenantPrisma = this.prisma.getTenantClient();
    const entries = await tenantPrisma.entry.findMany({
      where: { deletedAt: null },
      orderBy: [{ enteredAt: 'desc' }],
    });
    return entries.map(toDto);
  }

  /**
   * Ids de todas las estadías vivas del tenant.
   *
   * Lo consume la reconciliación del escritorio, que compara esta lista contra
   * su base local y poda lo que acá no está. Por eso devuelve SÓLO ids: el
   * listado completo pesa unas veinte veces más y nada de eso se usa.
   *
   * Dos cosas que no se pueden cambiar sin romper al cliente:
   *
   * - La lista tiene que ser COMPLETA. Cualquier filtro que se agregue acá
   *   —por fecha, por caja, por lo que sea— convierte en fantasmas a las
   *   estadías que queden afuera, y el cliente las borra de su base.
   * - Los borrados (`deletedAt`) quedan afuera a propósito: es lo que hace que
   *   una estadía eliminada en el servidor desaparezca también del equipo.
   */
  async findAllIds(): Promise<EntryIdsResponse> {
    const tenantPrisma = this.prisma.getTenantClient();
    const rows = await tenantPrisma.entry.findMany({
      where: { deletedAt: null },
      select: { id: true },
    });
    return { ids: rows.map((row) => row.id) };
  }

  async pullChanges(
    query: EntryChangesQueryDto,
  ): Promise<EntryChangesResponse> {
    const tenantPrisma = this.prisma.getTenantClient();
    const items = await tenantPrisma.entry.findMany({
      where: { syncSeq: { gt: query.afterSeq } },
      orderBy: [{ syncSeq: 'asc' }],
      take: query.limit,
    });
    const maxSeq =
      items.length > 0 ? items[items.length - 1].syncSeq : query.afterSeq;
    return { items: items.map(toDto), maxSeq };
  }

  async deleteEntry(
    entryId: string,
    data: DeleteEntryDto,
    user: User,
    membership?: UserMembership | null,
  ): Promise<DeleteEntryResponseDto> {
    const tenantId = this.tenantContext.getTenantIdOrThrow();
    const instance = `/tenants/:tenantId/entries/${entryId}/delete`;
    if (membership?.role !== MembershipRole.owner) {
      throw new FormattedException(
        'Forbidden',
        HttpStatus.FORBIDDEN,
        'Only the parking owner can delete a stay.',
        instance,
        ErrorCodes.ENTITY_INSUFFICIENT_ROLE,
      );
    }
    const conflict = (
      code: (typeof ErrorCodes)[keyof typeof ErrorCodes],
      detail: string,
    ) =>
      new FormattedException(
        'Conflict',
        HttpStatus.CONFLICT,
        detail,
        instance,
        code,
      );

    return this.prisma.$transaction(async (tx) => {
      await lockEntryInvoice(tx, tenantId, entryId);
      const observed = await tx.entry.findFirst({
        where: { id: entryId, tenantId, deletedAt: null },
        include: { paymentTransactions: true },
      });
      if (!observed) {
        throw new FormattedException(
          'Not Found',
          HttpStatus.NOT_FOUND,
          'Stay not found.',
          instance,
          ErrorCodes.NOT_FOUND,
        );
      }
      const observedSessionIds = [
        ...new Set(
          [
            observed.cashSessionId,
            ...observed.paymentTransactions
              .filter((payment) => !payment.deletedAt)
              .map((payment) => payment.cashSessionId),
          ].filter((id): id is string => id !== null),
        ),
      ].sort();
      if (observedSessionIds.length > 0) {
        await tx.$queryRaw`SELECT id FROM cash_sessions WHERE tenant_id = ${tenantId}::uuid AND id IN (${Prisma.join(observedSessionIds.map((id) => Prisma.sql`${id}::uuid`))}) ORDER BY id FOR UPDATE`;
      }
      await tx.$queryRaw`SELECT id FROM entries WHERE tenant_id = ${tenantId}::uuid AND id = ${entryId}::uuid FOR UPDATE`;
      const current = await tx.entry.findFirst({
        where: { id: entryId, tenantId, deletedAt: null },
        include: {
          cashSession: true,
          paymentTransactions: true,
          invoices: true,
        },
      });
      if (!current) {
        throw new FormattedException(
          'Not Found',
          HttpStatus.NOT_FOUND,
          'Stay not found.',
          instance,
          ErrorCodes.NOT_FOUND,
        );
      }
      if (current.version !== data.expectedVersion) {
        throw conflict(
          ErrorCodes.CONFLICT,
          'Stay changed since it was loaded.',
        );
      }
      if (!current.cashSession || current.cashSession.closedAt) {
        throw conflict(
          ErrorCodes.ENTRY_DELETE_CLOSED_SESSION,
          'Stay has no open cash session.',
        );
      }
      if (current.reservationId) {
        throw conflict(
          ErrorCodes.ENTRY_DELETE_RESERVED,
          'Stay is linked to a reservation.',
        );
      }
      // También las anuladas: existen en ARCA, y borrar la estadía se las
      // llevaría en cascada.
      if (
        current.manuallyInvoiced ||
        current.invoices.some(
          (invoice) =>
            invoice.status === 'issued' ||
            invoice.status === 'issuing' ||
            invoice.status === 'voided' ||
            invoice.cbteNro != null,
        )
      ) {
        throw conflict(
          ErrorCodes.ENTRY_DELETE_INVOICED,
          'Stay has an issued or in-progress invoice.',
        );
      }
      const payments = current.paymentTransactions.filter(
        (payment) => !payment.deletedAt,
      );
      const qrIntent = await tx.paymentIntent.findFirst({
        where: {
          tenantId,
          entryId,
          status: {
            in: [
              'created',
              'pending',
              'approved',
              'consumed',
              'refunded',
              'charged_back',
            ],
          },
        },
        select: { id: true },
      });
      if (
        qrIntent ||
        payments.some(
          (payment) => payment.paymentMethodType === 'mercadopago_qr',
        )
      ) {
        throw conflict(
          ErrorCodes.ENTRY_DELETE_QR_PAYMENT,
          'Stay has a Mercado Pago QR payment.',
        );
      }
      const paymentSessionIds = [
        ...new Set(
          payments
            .map((payment) => payment.cashSessionId)
            .filter((id): id is string => id !== null),
        ),
      ];
      const sessionsToLock = [
        ...new Set(
          [current.cashSessionId, ...paymentSessionIds].filter(
            (id): id is string => id !== null,
          ),
        ),
      ];
      if (
        sessionsToLock.length !== observedSessionIds.length ||
        sessionsToLock.some((id) => !observedSessionIds.includes(id))
      ) {
        throw conflict(
          ErrorCodes.CONFLICT,
          'Stay changed while being deleted.',
        );
      }
      const openSessions = await tx.cashSession.count({
        where: { tenantId, id: { in: sessionsToLock }, closedAt: null },
      });
      if (openSessions !== sessionsToLock.length) {
        throw conflict(
          ErrorCodes.ENTRY_DELETE_CLOSED_SESSION,
          'A linked cash session was closed.',
        );
      }
      const deletedAt = new Date();
      const updated = await tx.entry.updateMany({
        where: {
          id: entryId,
          tenantId,
          deletedAt: null,
          version: data.expectedVersion,
        },
        data: { deletedAt, version: { increment: 1 } },
      });
      if (updated.count !== 1) {
        throw conflict(
          ErrorCodes.CONFLICT,
          'Stay changed while being deleted.',
        );
      }
      await tx.paymentTransaction.updateMany({
        where: { tenantId, entryId, deletedAt: null },
        data: { deletedAt },
      });
      const deletedPaymentTransactionIds = payments.map(
        (payment) => payment.id,
      );
      const deletedPaymentTransactions =
        deletedPaymentTransactionIds.length > 0
          ? await tx.paymentTransaction.findMany({
              where: { tenantId, id: { in: deletedPaymentTransactionIds } },
            })
          : [];
      await tx.auditLog.create({
        data: {
          action: AuditActions.ENTRY_DELETED,
          entityType: 'entry',
          entityId: entryId,
          actorUserId: user.id,
          tenantId,
          severity:
            payments.length > 0 || current.amountPaid != null ? 'warn' : 'info',
          metadata: {
            actorRole: 'owner',
            origin: 'desktop',
            plate: current.plate,
            ticketNumber: current.ticketNumber,
            cashSessionId: current.cashSessionId,
            amountPaid: Number(
              current.amountPaid ??
                payments.reduce(
                  (total, payment) => total.plus(payment.amount),
                  new Prisma.Decimal(0),
                ),
            ),
            paymentTransactionIds: deletedPaymentTransactionIds,
            reason: data.reason?.trim() || null,
          },
        },
      });
      const entry = await tx.entry.findFirstOrThrow({
        where: { id: entryId, tenantId },
      });
      return {
        entry: toDto(entry),
        deletedPaymentTransactions: deletedPaymentTransactions.map(
          toPaymentTransactionDto,
        ),
      };
    });
  }

  async closeEntry(
    entryId: string,
    expectedVersion: number,
    data: CloseEntryDto,
    user?: User,
    membership?: UserMembership | null,
  ): Promise<CloseEntryResponseDto> {
    const tenantId = this.tenantContext.getTenantIdOrThrow();
    const leftAt = data.leftAt ? new Date(data.leftAt) : new Date();
    let createdInvoice: CreatedInvoice | null = null;

    // Compute amountPaid: sum of payments[] if provided, otherwise use the
    // directly provided amountPaid (legacy / offline fallback).
    const computedAmount =
      data.payments && data.payments.length > 0
        ? data.payments.reduce((sum, p) => sum + p.amount, 0)
        : data.amountPaid;

    const entry = await this.prisma.$transaction(async (tx) => {
      const current = await tx.entry.findFirst({
        where: { tenantId, id: entryId, deletedAt: null },
      });
      if (!current) {
        throw new FormattedException(
          'Not Found',
          HttpStatus.NOT_FOUND,
          `Entry ${entryId} not found in this entity.`,
          `/tenants/:tenantId/entries/${entryId}`,
          ErrorCodes.NOT_FOUND,
        );
      }

      const updateData: Prisma.EntryUncheckedUpdateInput = {
        version: { increment: 1 },
        leftAt,
        amountPaid: computedAmount,
      };
      if (data.cochera !== undefined) updateData.cochera = data.cochera;
      if (data.notes !== undefined) updateData.notes = data.notes;

      const result = await tx.entry.updateMany({
        where: {
          tenantId,
          id: entryId,
          deletedAt: null,
          version: expectedVersion,
          leftAt: null,
        },
        data: updateData,
      });

      if (result.count === 0) {
        throw new FormattedException(
          'Conflict',
          HttpStatus.CONFLICT,
          'Entry was already closed or changed by another write. Refresh and retry.',
          `/tenants/:tenantId/entries/${entryId}`,
          ErrorCodes.CONFLICT,
        );
      }

      // La salida cierra la reserva con la que entró el auto (fase 6).
      if (current.reservationId) {
        await completeReservationForExit(tx, tenantId, current.reservationId);
      }

      // Create payment transaction records if payments were provided, and burn
      // the Mercado Pago intents that funded them — todo dentro de esta misma
      // transacción, ver `consumePaymentIntents`.
      if (data.payments && data.payments.length > 0) {
        const cashSessionId =
          data.cashSessionId ??
          (
            await tx.cashSession.findFirst({
              where: { tenantId, closedAt: null },
              select: { id: true },
            })
          )?.id ??
          null;

        const typeByLineId = await resolvePaymentLineTypes(
          tx,
          tenantId,
          data.payments,
        );

        await tx.paymentTransaction.createMany({
          data: data.payments.map((p) => ({
            id: p.id,
            tenantId,
            entryId,
            cashSessionId,
            paymentMethodId: p.paymentMethodId ?? null,
            paymentMethodName: p.paymentMethodName,
            paymentMethodType: typeByLineId.get(p.id)!,
            amount: p.amount,
          })),
        });

        await consumePaymentIntents(
          tx,
          tenantId,
          entryId,
          leftAt,
          data.payments,
        );
      }

      if (computedAmount !== undefined) {
        const suggestedAmount = calcSuggestedAmount({
          enteredAt: current.enteredAt,
          leftAt,
          hourPrice: toNumber(current.rateSnapshotHourPriceArs),
          stayPrice: toNumber(current.rateSnapshotStayPriceArs),
          fractionPrice: toNumber(current.rateSnapshotFractionPriceArs),
          mediaEstadiaPrice: toNumber(current.rateSnapshotMediaEstadiaPriceArs),
          prepaidAmount: toNumber(current.prepaidAmountArs),
        });
        if (
          suggestedAmount > 0 &&
          computedAmount < suggestedAmount * UNDERCHARGE_RATIO - MONEY_EPSILON
        ) {
          await tx.auditLog.create({
            data: {
              action: AuditActions.ENTRY_UNDERCHARGED,
              entityType: 'entry',
              entityId: entryId,
              actorUserId: user?.id ?? null,
              tenantId,
              severity: 'warn',
              metadata: {
                origin: 'operational_exit',
                plate: current.plate,
                cashSessionId: data.cashSessionId ?? current.cashSessionId,
                ticketNumber: current.ticketNumber,
                suggestedAmount: roundMoney(suggestedAmount),
                chargedAmount: roundMoney(computedAmount),
                delta: roundMoney(suggestedAmount - computedAmount),
                prepaidAmount: toNumber(current.prepaidAmountArs),
                actorRole: actorRole(membership),
                rate: {
                  id: current.rateId,
                  name: current.rateSnapshotName,
                  hourPriceArs: toNumber(current.rateSnapshotHourPriceArs),
                  stayPriceArs: toNumber(current.rateSnapshotStayPriceArs),
                  fractionPriceArs: toNumber(
                    current.rateSnapshotFractionPriceArs,
                  ),
                  mediaEstadiaPriceArs: toNumber(
                    current.rateSnapshotMediaEstadiaPriceArs,
                  ),
                },
              },
            },
          });
        }
      }

      // La factura nace en la MISMA transacción que el cierre (pendiente o
      // "no requiere"); se emite recién después del commit, ver abajo.
      if (this.invoices && computedAmount !== undefined) {
        createdInvoice = await this.invoices.createForClosedEntry(tx, {
          tenantId,
          entryId,
          total: computedAmount,
          paymentMethodIds: (data.payments ?? []).map((p) => p.paymentMethodId),
          paymentLines: data.payments,
          selectedPaymentIds: data.invoicePaymentIds,
          receiverCuit: data.invoiceReceiverCuit,
          arcaAccountId: data.arcaAccountId,
          userId: user?.id,
        });

        // Cobro que tenía que facturarse y no se pudo por el certificado
        // vencido: queda en la auditoría para que el dueño lo vea en la web
        // (el operario sólo ve el aviso en el cobro).
        if (createdInvoice?.errorCode === ErrorCodes.ARCA_CERT_EXPIRED) {
          await tx.auditLog.create({
            data: {
              action: AuditActions.INVOICE_CERT_EXPIRED,
              entityType: 'entry',
              entityId: entryId,
              actorUserId: user?.id ?? null,
              tenantId,
              severity: 'warn',
              metadata: {
                origin: 'operational_exit',
                plate: current.plate,
                cashSessionId: data.cashSessionId ?? current.cashSessionId,
                ticketNumber: current.ticketNumber,
                chargedAmount: roundMoney(computedAmount),
                invoiceId: createdInvoice.invoiceId,
                actorRole: actorRole(membership),
              },
            },
          });
        }
      }

      return tx.entry.findUniqueOrThrow({ where: { id: entryId } });
    });

    // Después del commit: ARCA puede tardar o estar caída y eso NUNCA puede
    // deshacer un cobro. `issueAfterClose` no tira.
    let invoice: CloseEntryResponseDto['invoice'] = null;
    if (this.invoices && createdInvoice) {
      const { invoiceId, issueNow } = createdInvoice as CreatedInvoice;
      invoice = issueNow
        ? await this.invoices.issueAfterClose(invoiceId, user?.id)
        : await this.invoices.summaryOrNull(invoiceId);
    }

    return { ...toDto(entry), invoice };
  }

  async correctEntry(
    entryId: string,
    expectedVersion: number,
    data: CorrectEntryDto,
    user: User,
    membership?: UserMembership | null,
  ): Promise<EntryDto> {
    const tenantId = this.tenantContext.getTenantIdOrThrow();
    const role = actorRole(membership);

    const updated = await this.prisma.$transaction(async (tx) => {
      if (this.invoices || data.invoicePending !== undefined)
        await lockEntryInvoice(tx, tenantId, entryId);
      const current = await tx.entry.findFirst({
        where: { tenantId, id: entryId, deletedAt: null },
        include: { cashSession: true, paymentTransactions: true },
      });

      if (!current) {
        throw new FormattedException(
          'Not Found',
          HttpStatus.NOT_FOUND,
          `Entry ${entryId} not found in this entity.`,
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.NOT_FOUND,
        );
      }

      if (current.version !== expectedVersion) {
        throw new FormattedException(
          'Conflict',
          HttpStatus.CONFLICT,
          'Entry was changed by another write. Refresh and retry.',
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.CONFLICT,
        );
      }

      // En una caja cerrada solo se admiten datos no económicos. Las notas
      // requieren dueño; la marca y el número manual conservan su permiso actual.
      const allowedClosedFields = new Set([
        'manuallyInvoiced',
        'invoicePending',
        'manualInvoiceNumber',
        'manualInvoiceType',
        'manualInvoicePointOfSale',
        'manualInvoiceArcaAccountId',
        'manualInvoiceIssuerCuit',
        'manualInvoiceIssuerName',
      ]);
      if (role === 'owner') allowedClosedFields.add('notes');
      const onlyAllowedClosedFields = Object.entries(data).every(
        ([key, value]) => value === undefined || allowedClosedFields.has(key),
      );
      // Las cajas que esta corrección tocaría: la de la estadía Y la de cada
      // cobro vivo.
      //
      // NO ALCANZA CON MIRAR `current.cashSession`. Una estadía que cruzó un
      // cierre sin caja siguiente queda con `cashSessionId: null` (ver
      // `cash-sessions.service.ts`, rama `!openNextSession`), y entonces esta
      // guarda no se evaluaba: dejaba editar el monto de un cobro que vive en
      // una caja ya cerrada. El auto entra un día y se cobra al otro; la plata
      // es de la caja que la cobró, no de la que lo vio entrar.
      //
      // Mismo criterio que el borrado de una estadía, que junta
      // `paymentSessionIds` de las transacciones además de la de la entry.
      const livePayments = current.paymentTransactions.filter(
        (payment) => payment.deletedAt === null,
      );
      const touchedSessionIds = [
        ...new Set(
          [
            current.cashSessionId,
            ...livePayments.map((payment) => payment.cashSessionId),
          ].filter((id): id is string => id !== null),
        ),
      ];
      const closedTouched =
        touchedSessionIds.length > 0 &&
        (await tx.cashSession.count({
          where: {
            tenantId,
            id: { in: touchedSessionIds },
            closedAt: { not: null },
          },
        })) > 0;

      if (closedTouched && !onlyAllowedClosedFields) {
        throw new FormattedException(
          'Conflict',
          HttpStatus.CONFLICT,
          'Entries from a closed cash session cannot be edited.',
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.ENTRY_CLOSED_SESSION_LOCKED,
        );
      }

      const isActive = current.leftAt === null;
      if (
        isActive &&
        (data.leftAt !== undefined ||
          data.payments !== undefined ||
          data.manuallyInvoiced !== undefined ||
          data.invoicePending !== undefined ||
          data.manualInvoiceNumber !== undefined ||
          data.manualInvoiceType !== undefined ||
          data.manualInvoicePointOfSale !== undefined ||
          data.manualInvoiceArcaAccountId !== undefined ||
          data.manualInvoiceIssuerCuit !== undefined ||
          data.manualInvoiceIssuerName !== undefined)
      ) {
        throw new FormattedException(
          'Conflict',
          HttpStatus.CONFLICT,
          'Active entries cannot be corrected with exit time or payments.',
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.ENTRY_ACTIVE_PAYMENT_LOCKED,
        );
      }

      const externalFieldsChanged =
        data.manuallyInvoiced !== undefined ||
        data.manualInvoiceNumber !== undefined ||
        data.manualInvoiceType !== undefined ||
        data.manualInvoicePointOfSale !== undefined ||
        data.manualInvoiceArcaAccountId !== undefined ||
        data.manualInvoiceIssuerCuit !== undefined ||
        data.manualInvoiceIssuerName !== undefined;
      const customIssuer =
        data.manualInvoiceArcaAccountId === null ||
        data.manualInvoiceIssuerCuit !== undefined ||
        data.manualInvoiceIssuerName !== undefined;
      const issuerCuit = data.manualInvoiceIssuerCuit
        ? normalizeCuit(data.manualInvoiceIssuerCuit)
        : null;
      const issuerName = data.manualInvoiceIssuerName?.trim() || null;
      if (
        customIssuer &&
        data.manuallyInvoiced !== false &&
        (data.manualInvoiceArcaAccountId ||
          (!issuerCuit && !issuerName) ||
          (issuerCuit && !isValidCuit(issuerCuit)))
      ) {
        throw new FormattedException(
          'Bad Request',
          HttpStatus.BAD_REQUEST,
          'An external issuer requires a valid CUIT or name, without a linked account.',
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.VALIDATION_FAILED,
        );
      }
      if (externalFieldsChanged) await lockArcaAccounts(tx, tenantId);
      const arcaAccount = externalFieldsChanged
        ? await tx.arcaAccount.findFirst({
            where: {
              tenantId,
              ...(data.manualInvoiceArcaAccountId
                ? { id: data.manualInvoiceArcaAccountId }
                : { role: 'primary', status: { not: 'unlinked' } }),
            },
          })
        : null;
      const arcaLinked =
        arcaAccount?.status === 'linked' ||
        arcaAccount?.status === 'cert_expired';
      if (
        (arcaLinked ||
          data.manualInvoiceArcaAccountId ||
          customIssuer ||
          current.manualInvoiceIssuerCuit ||
          current.manualInvoiceIssuerName) &&
        externalFieldsChanged &&
        role !== 'owner' &&
        user.role !== 'admin'
      ) {
        throw new FormattedException(
          'Forbidden',
          HttpStatus.FORBIDDEN,
          'Only the parking owner can register an external invoice.',
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.FORBIDDEN,
        );
      }
      const externalMarked = data.manuallyInvoiced ?? current.manuallyInvoiced;
      let invoiceReminderBefore: boolean | null = null;
      let invoiceReminderChanged = false;
      if (data.invoicePending !== undefined) {
        if (role !== 'owner') {
          throw new FormattedException(
            'Forbidden',
            HttpStatus.FORBIDDEN,
            'Only the parking owner can change an invoice reminder.',
            `/tenants/:tenantId/entries/${entryId}/correction`,
            ErrorCodes.FORBIDDEN,
          );
        }
        if (current.manuallyInvoiced || data.manuallyInvoiced === true) {
          throw new FormattedException(
            'Conflict',
            HttpStatus.CONFLICT,
            'The stay already has an external invoice.',
            `/tenants/:tenantId/entries/${entryId}/correction`,
            ErrorCodes.INVOICE_ALREADY_ISSUED,
          );
        }
        if (!current.leftAt || !(Number(current.amountPaid) > 0)) {
          throw new FormattedException(
            'Unprocessable Entity',
            HttpStatus.UNPROCESSABLE_ENTITY,
            'Only a paid stay can have an invoice reminder.',
            `/tenants/:tenantId/entries/${entryId}/correction`,
            ErrorCodes.INVOICE_NOT_INVOICEABLE,
          );
        }
        const invoice = await tx.invoice.findFirst({
          where: { tenantId, entryId, voidedAt: null },
        });
        invoiceReminderBefore = invoice?.status === 'pending';
        invoiceReminderChanged = invoiceReminderBefore !== data.invoicePending;
        if (
          invoice &&
          (invoice.status === 'issued' ||
            invoice.status === 'issuing' ||
            invoice.cbteNro !== null)
        ) {
          throw new FormattedException(
            'Conflict',
            HttpStatus.CONFLICT,
            'The invoice was issued or may still be issuing.',
            `/tenants/:tenantId/entries/${entryId}/correction`,
            invoice.status === 'issued'
              ? ErrorCodes.INVOICE_ALREADY_ISSUED
              : ErrorCodes.INVOICE_IN_PROGRESS,
          );
        }
        if (invoice && invoice.status === 'error') {
          throw new FormattedException(
            'Conflict',
            HttpStatus.CONFLICT,
            'An invoice error must be resolved before changing its reminder.',
            `/tenants/:tenantId/entries/${entryId}/correction`,
            ErrorCodes.CONFLICT,
          );
        }
        const status = data.invoicePending ? 'pending' : 'not_required';
        if (invoice) {
          await tx.invoice.update({
            where: { id: invoice.id },
            data: { status, errorCode: null, errorMessage: null },
          });
        } else if (data.invoicePending) {
          await tx.invoice.create({
            data: {
              tenantId,
              entryId,
              status,
              impTotal: Number(current.amountPaid),
            },
          });
        }
      }
      const externalType = data.manualInvoiceType ?? current.manualInvoiceType;
      if (
        data.manualInvoiceArcaAccountId &&
        (!arcaAccount ||
          !['linked', 'cert_expired'].includes(arcaAccount.status))
      ) {
        throw new FormattedException(
          'Conflict',
          HttpStatus.CONFLICT,
          'The selected external invoice account is unavailable.',
          '/tenants/:tenantId/entries/:entryId/correction',
          ErrorCodes.ARCA_ACCOUNT_UNAVAILABLE,
        );
      }
      const externalPointOfSale =
        data.manualInvoicePointOfSale ?? current.manualInvoicePointOfSale;
      const externalNumber =
        data.manualInvoiceNumber ?? current.manualInvoiceNumber;
      if (
        (arcaLinked ||
          customIssuer ||
          current.manualInvoiceIssuerCuit ||
          current.manualInvoiceIssuerName) &&
        externalFieldsChanged &&
        externalMarked
      ) {
        if (!(Number(current.amountPaid) > 0)) {
          throw new FormattedException(
            'Unprocessable Entity',
            HttpStatus.UNPROCESSABLE_ENTITY,
            'Only a paid stay can have an external invoice.',
            `/tenants/:tenantId/entries/${entryId}/correction`,
            ErrorCodes.INVOICE_NOT_INVOICEABLE,
          );
        }
        if (
          !['A', 'B', 'C'].includes(externalType ?? '') ||
          !/^\d{1,5}$/.test(externalPointOfSale ?? '') ||
          !/^\d{1,8}$/.test(externalNumber ?? '')
        ) {
          throw new FormattedException(
            'Bad Request',
            HttpStatus.BAD_REQUEST,
            'External invoices require type, point of sale and number.',
            `/tenants/:tenantId/entries/${entryId}/correction`,
            ErrorCodes.VALIDATION_FAILED,
          );
        }
        if (!this.invoices) {
          throw new FormattedException(
            'Conflict',
            HttpStatus.CONFLICT,
            'Invoice integration is unavailable.',
            `/tenants/:tenantId/entries/${entryId}/correction`,
            ErrorCodes.ARCA_UNAVAILABLE,
          );
        }
        await this.invoices.markExternallyIssued(tx, tenantId, entryId);
      }

      const before = snapshotEntry(current);
      const nextEnteredAt = data.enteredAt
        ? new Date(data.enteredAt)
        : current.enteredAt;
      const nextLeftAt =
        data.leftAt !== undefined ? new Date(data.leftAt) : current.leftAt;
      const nextPayments =
        data.payments !== undefined
          ? data.payments.map((payment) => ({
              id: payment.id,
              paymentMethodId: payment.paymentMethodId ?? null,
              paymentMethodName: payment.paymentMethodName,
              amount: payment.amount,
            }))
          : activePayments(current);
      const nextAmountPaid =
        data.payments !== undefined
          ? nextPayments.reduce((sum, payment) => sum + payment.amount, 0)
          : current.amountPaid;

      if (nextLeftAt && nextLeftAt.getTime() <= nextEnteredAt.getTime()) {
        throw new FormattedException(
          'Bad Request',
          HttpStatus.BAD_REQUEST,
          'Exit time must be after entry time.',
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.ENTRY_EXIT_NOT_AFTER_ENTRY,
        );
      }

      const timeChanged =
        nextEnteredAt.getTime() !== current.enteredAt.getTime() ||
        (nextLeftAt?.getTime() ?? null) !== (current.leftAt?.getTime() ?? null);
      const amountsChanged = hasPaymentAmountChange(
        activePayments(current),
        nextPayments,
      );
      if (amountsChanged && (current.manuallyInvoiced || externalMarked)) {
        throw new FormattedException(
          'Conflict',
          HttpStatus.CONFLICT,
          'The stay already has an external invoice; its charged amount cannot change.',
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.INVOICE_ALREADY_ISSUED,
        );
      }
      // Una factura emitida no se edita: cambiar el monto dejaría el cobro y
      // el comprobante fiscal diciendo cosas distintas. Anularla es una nota
      // de crédito, que se hace desde ARCA (fuera del MVP).
      if (
        amountsChanged &&
        this.invoices &&
        (await this.invoices.hasIssuedInvoice(tx, tenantId, entryId))
      ) {
        throw new FormattedException(
          'Conflict',
          HttpStatus.CONFLICT,
          'The entry has an issued invoice: its amount cannot change.',
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.INVOICE_ALREADY_ISSUED,
        );
      }

      const reasonRequired =
        membership?.role === MembershipRole.operator &&
        (timeChanged || amountsChanged);
      if (reasonRequired && !data.reason?.trim()) {
        throw new FormattedException(
          'Bad Request',
          HttpStatus.BAD_REQUEST,
          'A reason is required to correct times or amounts as an operator.',
          `/tenants/:tenantId/entries/${entryId}/correction`,
          ErrorCodes.ENTRY_CORRECTION_REASON_REQUIRED,
        );
      }

      const updateData: Prisma.EntryUncheckedUpdateInput = {
        version: { increment: 1 },
      };
      if (data.plate !== undefined) updateData.plate = data.plate.toUpperCase();
      if (data.color !== undefined) updateData.color = data.color || null;
      if (data.cochera !== undefined) updateData.cochera = data.cochera || null;
      if (data.notes !== undefined) updateData.notes = data.notes || null;
      if (data.enteredAt !== undefined) updateData.enteredAt = nextEnteredAt;
      if (data.leftAt !== undefined) updateData.leftAt = nextLeftAt;
      if (data.vehicleBrand !== undefined) {
        updateData.vehicleBrand = data.vehicleBrand || null;
      }
      if (data.vehicleModel !== undefined) {
        updateData.vehicleModel = data.vehicleModel || null;
      }
      if (
        data.vehicleTypeId !== undefined ||
        data.vehicleCategory !== undefined
      ) {
        const vehicle = await resolveVehicleSnapshot(tx, tenantId, {
          vehicleTypeId: data.vehicleTypeId,
          vehicleCategory: data.vehicleCategory,
        });
        // Si sólo vino la categoría el tipo queda sin id, pero el nombre que
        // el ingreso ya tenía se conserva: es un dato histórico, no se borra.
        updateData.vehicleTypeId = vehicle.vehicleTypeId;
        updateData.vehicleCategory = vehicle.vehicleCategory;
        if (vehicle.vehicleType !== null) {
          updateData.vehicleType = vehicle.vehicleType;
        }
      }
      if (data.rateId !== undefined) updateData.rateId = data.rateId || null;
      if (data.rateSnapshotName !== undefined) {
        updateData.rateSnapshotName = data.rateSnapshotName || null;
      }
      if (data.rateSnapshotHourPriceArs !== undefined) {
        updateData.rateSnapshotHourPriceArs = data.rateSnapshotHourPriceArs;
      }
      if (data.rateSnapshotStayPriceArs !== undefined) {
        updateData.rateSnapshotStayPriceArs = data.rateSnapshotStayPriceArs;
      }
      if (data.rateSnapshotFractionPriceArs !== undefined) {
        updateData.rateSnapshotFractionPriceArs =
          data.rateSnapshotFractionPriceArs;
      }
      if (data.rateSnapshotMediaEstadiaPriceArs !== undefined) {
        updateData.rateSnapshotMediaEstadiaPriceArs =
          data.rateSnapshotMediaEstadiaPriceArs;
      }
      if (data.payments !== undefined) {
        updateData.amountPaid = nextAmountPaid;
      }
      if (data.manuallyInvoiced !== undefined) {
        updateData.manuallyInvoiced = data.manuallyInvoiced;
      }
      if (data.manuallyInvoiced === false) {
        updateData.manualInvoiceNumber = null;
        updateData.manualInvoiceType = null;
        updateData.manualInvoicePointOfSale = null;
        updateData.manualInvoiceArcaAccountId = null;
        updateData.manualInvoiceIssuerCuit = null;
        updateData.manualInvoiceIssuerName = null;
      } else if (data.manualInvoiceNumber !== undefined) {
        updateData.manualInvoiceNumber =
          (data.manuallyInvoiced ?? current.manuallyInvoiced)
            ? data.manualInvoiceNumber.trim() || null
            : null;
      }
      if (data.manuallyInvoiced !== false) {
        if (customIssuer && externalMarked) {
          updateData.manualInvoiceArcaAccountId = null;
          updateData.manualInvoiceIssuerCuit = issuerCuit;
          updateData.manualInvoiceIssuerName = issuerName;
        } else if (
          externalFieldsChanged &&
          externalMarked &&
          arcaLinked &&
          arcaAccount &&
          (data.manualInvoiceArcaAccountId || !current.manuallyInvoiced)
        ) {
          updateData.manualInvoiceArcaAccountId = arcaAccount.id;
          updateData.manualInvoiceIssuerCuit = arcaAccount.cuit;
          updateData.manualInvoiceIssuerName = arcaAccount.razonSocial;
        }
        if (data.manualInvoiceType !== undefined) {
          updateData.manualInvoiceType = data.manualInvoiceType;
        }
        if (data.manualInvoicePointOfSale !== undefined) {
          updateData.manualInvoicePointOfSale = data.manualInvoicePointOfSale;
        }
      }

      await tx.entry.update({
        where: { id: entryId },
        data: updateData,
      });

      if (data.payments !== undefined && this.invoices) {
        await this.invoices.updatePendingAmount(
          tx,
          entryId,
          Number(nextAmountPaid),
        );
      }

      if (data.payments !== undefined) {
        const deletedAt = new Date();
        await (
          tx.paymentTransaction.updateMany as unknown as (args: {
            where: unknown;
            data: unknown;
          }) => Promise<unknown>
        )({
          where: {
            tenantId,
            entryId,
            deletedAt: null,
          },
          data: { deletedAt },
        });
        if (data.payments.length > 0) {
          const typeByLineId = await resolvePaymentLineTypes(
            tx,
            tenantId,
            data.payments,
          );

          // La plata se queda en LA CAJA QUE LA COBRÓ, no en la de la estadía.
          //
          // Acá decía `current.cashSessionId`, y por eso una corrección podía
          // sacar la plata de todas las cajas: un auto que entra un día y sale
          // al otro queda con `cashSessionId: null` (cruzó un cierre sin caja
          // siguiente), así que el cobro recreado nacía huérfano. El original
          // sí estaba en la caja correcta —`closeEntry` busca la caja abierta—
          // y lo borrábamos un renglón más arriba: el arqueo de esa caja
          // cerraba con esa plata de menos y nadie se enteraba hasta contar el
          // efectivo.
          //
          // Si la corrección agrega un cobro donde no había ninguno, no hay
          // caja que preservar: ahí vale el mismo criterio que el cierre, la
          // caja abierta.
          const previousSessionId =
            livePayments.find((payment) => payment.cashSessionId !== null)
              ?.cashSessionId ?? null;
          const paymentsCashSessionId =
            previousSessionId ??
            (
              await tx.cashSession.findFirst({
                where: { tenantId, closedAt: null },
                select: { id: true },
              })
            )?.id ??
            null;

          await tx.paymentTransaction.createMany({
            data: data.payments.map((payment) => ({
              id: payment.id,
              tenantId,
              entryId,
              cashSessionId: paymentsCashSessionId,
              paymentMethodId: payment.paymentMethodId ?? null,
              paymentMethodName: payment.paymentMethodName,
              paymentMethodType: typeByLineId.get(payment.id)!,
              amount: payment.amount,
            })),
          });
        }
      }

      const after = await tx.entry.findUniqueOrThrow({
        where: { id: entryId },
        include: { cashSession: true, paymentTransactions: true },
      });
      const afterSnapshot = snapshotEntry(after);
      const changedFields = diffSnapshots(before, afterSnapshot);
      const auditableChangedFields = changedFields.filter(
        (field) => !NON_AUDITED_CORRECTION_FIELDS.has(field),
      );
      const economicImpact = correctionEconomicImpact(
        before,
        afterSnapshot,
        new Date(),
      );
      if (auditableChangedFields.length > 0 || invoiceReminderChanged) {
        await tx.auditLog.create({
          data: {
            action: AuditActions.ENTRY_CORRECTED,
            entityType: 'entry',
            entityId: entryId,
            actorUserId: user.id,
            tenantId,
            severity: correctionCanCauseLoss(economicImpact) ? 'warn' : 'info',
            metadata: {
              origin: 'history',
              before,
              after: afterSnapshot,
              changedFields: [
                ...changedFields,
                ...(invoiceReminderChanged ? ['invoicePending'] : []),
              ],
              ...(invoiceReminderChanged
                ? {
                    invoiceReminder: {
                      before: invoiceReminderBefore,
                      after: data.invoicePending,
                    },
                  }
                : {}),
              economicImpact,
              reason: data.reason?.trim() || null,
              actorRole: role,
              cashSessionId: current.cashSessionId,
              ticketNumber: current.ticketNumber,
            },
          },
        });
      }

      // Sólo si la corrección cambió lo cobrado. Si no, el cobro bajo ya lo
      // registró la salida, y volver a emitirlo en cada corrección (por
      // ejemplo, un cambio de medio de pago) duplicaba la alerta.
      // Un cobro que aparece recién en esta corrección (antes no había) también
      // cuenta como cambio.
      const chargedChanged =
        economicImpact.chargedDelta === null
          ? economicImpact.chargedAfter !== economicImpact.chargedBefore
          : Math.abs(economicImpact.chargedDelta) > MONEY_EPSILON;
      if (
        chargedChanged &&
        !isActive &&
        after.amountPaid !== null &&
        after.leftAt !== null
      ) {
        const suggestedAmount = calcSuggestedAmount({
          enteredAt: after.enteredAt,
          leftAt: after.leftAt,
          hourPrice: toNumber(after.rateSnapshotHourPriceArs),
          stayPrice: toNumber(after.rateSnapshotStayPriceArs),
          fractionPrice: toNumber(after.rateSnapshotFractionPriceArs),
          mediaEstadiaPrice: toNumber(after.rateSnapshotMediaEstadiaPriceArs),
          prepaidAmount: toNumber(after.prepaidAmountArs),
        });
        const chargedAmount = Number(after.amountPaid);
        if (
          suggestedAmount > 0 &&
          chargedAmount < suggestedAmount * UNDERCHARGE_RATIO - MONEY_EPSILON
        ) {
          await tx.auditLog.create({
            data: {
              action: AuditActions.ENTRY_UNDERCHARGED,
              entityType: 'entry',
              entityId: entryId,
              actorUserId: user.id,
              tenantId,
              severity: 'warn',
              metadata: {
                origin: 'history',
                plate: after.plate,
                cashSessionId: after.cashSessionId,
                ticketNumber: after.ticketNumber,
                suggestedAmount: roundMoney(suggestedAmount),
                chargedAmount: roundMoney(chargedAmount),
                delta: roundMoney(suggestedAmount - chargedAmount),
                actorRole: role,
                reason: data.reason?.trim() || null,
              },
            },
          });
        }
      }

      return after;
    });

    return toDto(updated);
  }

  async createStayFromLprEvent(data: LprEntryDto): Promise<EntryDto> {
    const tenantId = this.tenantContext.getTenantIdOrThrow();
    const plate = data.plate.toUpperCase();
    const now = new Date();

    const entry = await this.prisma.$transaction(async (tx) => {
      // 1. Reject if an active stay for this plate already exists.
      const existing = await tx.entry.findFirst({
        where: { tenantId, plate, leftAt: null, deletedAt: null },
      });
      if (existing) {
        throw new FormattedException(
          'Duplicate active stay',
          HttpStatus.CONFLICT,
          `Plate ${plate} already has an active stay.`,
          `/tenants/${tenantId}/entries/lpr`,
          ErrorCodes.ENTRY_DUPLICATE_ACTIVE_STAY,
        );
      }

      // 2. Check whitelist — null result means no active authorization.
      const whitelistEntry = await tx.whitelist.findFirst({
        where: {
          tenantId,
          plate,
          OR: [{ validFrom: null }, { validFrom: { lte: now } }],
          AND: [{ OR: [{ validUntil: null }, { validUntil: { gte: now } }] }],
        },
      });

      // 3. Tipo y categoría: por id si la cámara lo manda, si no por el nombre
      //    del tipo contra los del estacionamiento. Lo que no resuelve queda
      //    en null.
      const vehicle = await resolveVehicleSnapshot(tx, tenantId, {
        vehicleTypeId: data.vehicleTypeId,
        vehicleCategory: data.vehicleCategory,
        vehicleType: data.vehicleType,
      });

      // 4. Reserva de esta patente dentro de su ventana de llegada: el
      //    check-in automático por cámara.
      const enteredAt = data.timestamp ? new Date(data.timestamp) : now;
      const link = await claimReservationForArrival(tx, {
        tenantId,
        plate,
        at: enteredAt,
      });

      // 5. Persist the stay. UUID is server-generated for LPR entries.
      return tx.entry.create({
        data: {
          id: crypto.randomUUID(),
          tenantId,
          plate,
          source: 'auto',
          vehicleType: vehicle.vehicleType,
          vehicleTypeId: vehicle.vehicleTypeId,
          vehicleCategory: vehicle.vehicleCategory,
          entryImageUrl: data.imageUrl ?? null,
          entryCameraId: data.cameraId ?? null,
          enteredAt,
          whitelistId: whitelistEntry?.id ?? null,
          reservationId: link?.reservationId ?? null,
          prepaidAmountArs: link?.prepaidAmountArs ?? null,
        },
      });
    });

    return toDto(entry);
  }
}
