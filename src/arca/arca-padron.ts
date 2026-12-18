import type { ArcaTaxCondition } from '@prisma/client';

/** Impuestos del padrón que deciden la condición frente al IVA. */
const IMPUESTO_IVA = 30;
const IMPUESTO_IVA_EXENTO = 32;

export interface ArcaFiscalData {
  readonly razonSocial: string | null;
  readonly condicionIva: ArcaTaxCondition | null;
  readonly domicilioFiscal: string | null;
}

interface RawDomicilio {
  direccion?: string;
  localidad?: string;
  descripcionProvincia?: string;
  codPostal?: string;
}

interface RawPersona {
  datosGenerales?: {
    razonSocial?: string;
    nombre?: string;
    apellido?: string;
    domicilioFiscal?: RawDomicilio;
  };
  datosMonotributo?: unknown;
  datosRegimenGeneral?: {
    impuesto?: Array<{ idImpuesto?: number }> | { idImpuesto?: number };
  };
  errorConstancia?: RawErrorConstancia;
}

interface RawErrorConstancia {
  idPersona?: number | string;
  apellido?: string;
  nombre?: string;
  error?: string[] | string;
}

/**
 * Lee lo que Parkit necesita de la constancia de inscripción
 * (`getTaxpayerDetails`). `null` si ARCA no tiene al contribuyente: el
 * padrón de homologación devuelve `null` para los CUIT reales.
 *
 * `condicionIva` puede quedar en `null` aunque haya datos (un contribuyente
 * sin IVA ni monotributo activos): quien llama decide si eso bloquea.
 */
export function parseTaxpayer(raw: unknown): ArcaFiscalData | null {
  if (!raw || typeof raw !== 'object') return null;
  const persona = raw as RawPersona;
  if (persona.errorConstancia || !persona.datosGenerales) return null;

  const general = persona.datosGenerales;
  return {
    razonSocial: nameOf(general),
    condicionIva: resolveCondicion(persona),
    domicilioFiscal: formatDomicilio(general.domicilioFiscal),
  };
}

/**
 * Motivos por los que ARCA no emite la constancia pero la persona EXISTE y su
 * clave está activa: se le puede facturar con su CUIT, como consumidor final.
 * Son los que devolvió el padrón de producción para clientes reales de una
 * playa. Es una lista de permitidos a propósito: un motivo nuevo (o "La clave
 * se encuentra inactiva", que también apareció) bloquea, porque facturarle a
 * un CUIT que ARCA no confirma es emitir algo que parece inventado.
 */
const TOLERATED_CONSTANCIA_ERRORS = [
  // "El domicilio fiscal declarado registra estado erróneo"
  // "La CUIT registra pendiente la constitución del domicilio fiscal electrónico…"
  /domicilio fiscal/i,
  // "La clave no registra Apellido y/o Nombre informados"
  /no registra apellido y\/o nombre/i,
];

/**
 * Como `parseTaxpayer`, pero para el RECEPTOR de una factura: además acepta a
 * la persona sin constancia por un motivo tolerado (ver arriba), con el nombre
 * que trae `errorConstancia` y la condición en `null`, que se factura como
 * consumidor final. Cualquier otro `errorConstancia` → `null` (sin datos: en
 * producción no se factura con ese CUIT).
 *
 * El emisor NO usa esto: para vincular la cuenta hace falta la constancia
 * completa, porque de ahí sale la letra.
 */
export function parseReceiver(raw: unknown): ArcaFiscalData | null {
  if (!raw || typeof raw !== 'object') return null;
  const persona = raw as RawPersona;
  const failure = persona.errorConstancia;
  if (!failure) return parseTaxpayer(raw);

  const errors = (
    Array.isArray(failure.error) ? failure.error : [failure.error]
  ).filter((e): e is string => typeof e === 'string' && e.trim() !== '');
  const tolerated =
    errors.length > 0 &&
    errors.every((e) => TOLERATED_CONSTANCIA_ERRORS.some((re) => re.test(e)));
  if (!tolerated) return null;
  if (failure.idPersona == null && !persona.datosGenerales) return null;

  const general = persona.datosGenerales;
  return {
    razonSocial: nameOf(general) ?? nameOf(failure),
    condicionIva: general ? resolveCondicion(persona) : null,
    domicilioFiscal: formatDomicilio(general?.domicilioFiscal),
  };
}

function nameOf(
  source:
    | { razonSocial?: string; apellido?: string; nombre?: string }
    | undefined,
): string | null {
  if (!source) return null;
  return (
    source.razonSocial?.trim() ||
    [source.apellido, source.nombre]
      .filter((part) => part?.trim())
      .map((part) => part!.trim())
      .join(' ') ||
    null
  );
}

function resolveCondicion(persona: RawPersona): ArcaTaxCondition | null {
  if (persona.datosMonotributo) return 'monotributo';

  // El SOAP devuelve un objeto suelto cuando hay un solo impuesto.
  const raw = persona.datosRegimenGeneral?.impuesto;
  const impuestos = Array.isArray(raw) ? raw : raw ? [raw] : [];
  const ids = new Set(impuestos.map((i) => i.idImpuesto));
  if (ids.has(IMPUESTO_IVA)) return 'responsable_inscripto';
  if (ids.has(IMPUESTO_IVA_EXENTO)) return 'exento';
  return null;
}

function formatDomicilio(domicilio?: RawDomicilio): string | null {
  if (!domicilio) return null;
  const parts = [
    domicilio.direccion,
    domicilio.localidad,
    domicilio.descripcionProvincia,
  ]
    .map((part) => part?.trim())
    .filter(Boolean);
  return parts.length > 0 ? parts.join(', ') : null;
}
