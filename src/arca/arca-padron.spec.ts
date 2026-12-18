import { parseReceiver, parseTaxpayer } from './arca-padron';

const domicilio = {
  direccion: 'AV SIEMPRE VIVA 742',
  localidad: 'CABA',
  descripcionProvincia: 'CIUDAD AUTONOMA BUENOS AIRES',
};

describe('parseTaxpayer', () => {
  it('monotributo: datosMonotributo presente', () => {
    const data = parseTaxpayer({
      datosGenerales: {
        apellido: 'PEREZ',
        nombre: 'JUAN',
        domicilioFiscal: domicilio,
      },
      datosMonotributo: { categoriaMonotributo: {} },
    });

    expect(data).toEqual({
      razonSocial: 'PEREZ JUAN',
      condicionIva: 'monotributo',
      domicilioFiscal:
        'AV SIEMPRE VIVA 742, CABA, CIUDAD AUTONOMA BUENOS AIRES',
    });
  });

  it('responsable inscripto: impuesto 30 (IVA), también como objeto suelto', () => {
    const data = parseTaxpayer({
      datosGenerales: { razonSocial: 'PARKIT SA' },
      datosRegimenGeneral: { impuesto: { idImpuesto: 30 } },
    });

    expect(data?.razonSocial).toBe('PARKIT SA');
    expect(data?.condicionIva).toBe('responsable_inscripto');
  });

  it('exento: impuesto 32', () => {
    const data = parseTaxpayer({
      datosGenerales: { razonSocial: 'CLUB' },
      datosRegimenGeneral: { impuesto: [{ idImpuesto: 32 }] },
    });

    expect(data?.condicionIva).toBe('exento');
  });

  it('sin IVA ni monotributo: condición desconocida', () => {
    const data = parseTaxpayer({ datosGenerales: { razonSocial: 'X' } });

    expect(data?.condicionIva).toBeNull();
  });

  it('null o errorConstancia: no hay datos (el padrón de homologación)', () => {
    expect(parseTaxpayer(null)).toBeNull();
    expect(
      parseTaxpayer({ datosGenerales: {}, errorConstancia: { error: 'x' } }),
    ).toBeNull();
  });
});

// Respuestas reales del padrón de producción (con los datos personales
// cambiados): la persona existe, pero ARCA no le emite la constancia.
function sinConstancia(error: string | string[], extra: object = {}) {
  return {
    errorConstancia: {
      idPersona: 23209761939,
      apellido: 'GOMEZ',
      nombre: 'LUIS',
      error,
      ...extra,
    },
    metadata: { servidor: 'x' },
  };
}

describe('parseReceiver', () => {
  it('con constancia: igual que parseTaxpayer', () => {
    const raw = {
      datosGenerales: { razonSocial: 'PARKIT SA' },
      datosRegimenGeneral: { impuesto: { idImpuesto: 30 } },
    };
    expect(parseReceiver(raw)).toEqual(parseTaxpayer(raw));
  });

  it.each([
    ['El domicilio fiscal declarado registra estado erróneo'],
    [
      'La CUIT registra pendiente la constitución del domicilio fiscal electrónico de acuerdo a lo normado en la RG 4280/18 AFIP.',
    ],
  ])(
    'motivo tolerado (%s): nombre de errorConstancia y consumidor final',
    (motivo) => {
      expect(parseReceiver(sinConstancia([motivo]))).toEqual({
        razonSocial: 'GOMEZ LUIS',
        condicionIva: null,
        domicilioFiscal: null,
      });
    },
  );

  it('sin nombre cargado: queda con el apellido', () => {
    expect(
      parseReceiver(
        sinConstancia('La clave  no registra Apellido y/o Nombre informados', {
          nombre: undefined,
        }),
      ),
    ).toMatchObject({ razonSocial: 'GOMEZ', condicionIva: null });
  });

  it('clave inactiva: no se le factura con ese CUIT', () => {
    expect(
      parseReceiver(sinConstancia(['La clave se encuentra inactiva'])),
    ).toBeNull();
  });

  it('un motivo desconocido bloquea, aunque venga junto a uno tolerado', () => {
    expect(
      parseReceiver(
        sinConstancia([
          'El domicilio fiscal declarado registra estado erróneo',
          'Motivo nuevo que no conocemos',
        ]),
      ),
    ).toBeNull();
    expect(parseReceiver(sinConstancia([]))).toBeNull();
  });

  it('sin idPersona ni datosGenerales: no hay a quién facturarle', () => {
    expect(
      parseReceiver(
        sinConstancia(
          ['El domicilio fiscal declarado registra estado erróneo'],
          {
            idPersona: undefined,
          },
        ),
      ),
    ).toBeNull();
  });

  it('null (CUIT inexistente): sin datos', () => {
    expect(parseReceiver(null)).toBeNull();
  });
});
