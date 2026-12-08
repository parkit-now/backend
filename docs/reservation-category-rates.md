# Tarifas de reservas por categoria

## Contrato

Cada categoria habilitada en ADVANCE_RESERVATION tiene una asociacion tenant-local
en reservation_category_rates. Puede compartir tarifa con otras categorias.
La tarifa debe existir, pertenecer al estacionamiento y estar activa al guardar.
La asociacion no congela precios: la cotizacion usa los valores vigentes y el
motor de estadias de entries/pricing.ts (hora, fracciones y ambos topes).

El PATCH de Servicios recibe reservationCategoryRates: [{ category, rateId }]
y expectedVersion. Categorias y referencias se reemplazan en una transaccion;
una version desactualizada devuelve 409. El formulario conserva el borrador.
Los cambios de disponibilidad/precio de una tarifa avanzan el feed de Servicios.
Las escrituras antiguas de reservationRateId o reservationVehicleCategories
se rechazan: no deben sobrescribir la configuracion nueva.

Las lecturas publicas aceptan vehicleId del usuario autenticado. El backend
resuelve marca/modelo en el catalogo de cada playa y utiliza la categoria de su
tipo vigente, sin confiar en la categoria declarada por el conductor. Se filtran
incompatibilidades antes del limite de resultados. Sin vehiculo o sin modelo
reconocido se publican todas las reservationRates operativas por categoria,
sin inventar un precio unico. vehicleCategory queda solo por compatibilidad de
lectura con clientes anteriores. Cotizar y crear siempre exigen un modelo
clasificado por la playa: RESERVATION_VEHICLE_MODEL_NOT_CLASSIFIED si no existe.
Una categoria configurada cuya tarifa esta pausada permanece visible sin precio
ni reservas; las otras categorias operativas siguen funcionando.

Las cotizaciones requieren una patente del usuario autenticado. Crear una
reserva requiere pricingVersion: 2 y vuelve a cotizar dentro de la transaccion
que controla el cupo compartido. Se bloquean capacidad, tarifas y servicio hasta
persistir el snapshot completo. El checkout se solicita despues del commit.
Los reintentos conservan el snapshot, sin recotizar una reserva ya creada.

## Clientes

- Web: configuracion unificada de categorias y tarifas, valores reales de hora,
  fraccion, media estadia y estadia, validacion de capacidad y avisos de pausa.
- Mobile: vehiculo principal como seleccion activa compartida entre equipos.
  El selector muestra patente, marca y modelo. Sin vehiculos no hay selector de
  categorias: se exploran las tarifas publicadas por las playas. Perfil conserva
  su formulario. Reservar exige un modelo clasificado por ese estacionamiento.
  Cambiar de vehiculo conserva destino/busqueda e invalida precios anteriores.
- Desktop: advertencia al desactivar/eliminar una tarifa. Sin conexion, indica
  que el efecto sobre reservas se aplicara al sincronizar. No cambia el cobro.

## Despliegue coordinado (no ejecutado)

1. Respaldar la base y revisar las migraciones pendientes con el procedimiento
   habitual. Avisar a los duenos que deberan reasignar las tarifas de reservas.
2. Aplicar 20261208120000_reservation_category_rates.sql antes del backend nuevo.
   Conserva cupos, horarios, reglas y reservas. Migra las categorias existentes
   con rate_id NULL; NO copia la tarifa unica. Hasta reconfigurar, no se permiten
   nuevas reservas de esas categorias.
3. Desplegar backend y verificar catalogo/feed y endpoints del conductor.
4. Publicar web, mobile y desktop. En Servicios, elegir una tarifa por categoria
   y guardar. Verificar capacidad, horarios y Mercado Pago ya vinculados.
5. Distribuir la APK nueva: las anteriores reciben RESERVATION_CLIENT_OUTDATED
   al crear reservas nuevas, pero pueden consultar, cancelar y reintentar pagos
   de las existentes.

No hacer rollback solamente del backend al contrato de tarifa unica: podria
volver a publicar precios incompatibles. Ante un incidente, pausar nuevas
reservas y coordinar la recuperacion sin alterar snapshots ni pagos existentes.

## Verificacion local

Las suites normales se ejecutan con bun run test (backend: bun test).
Los contratos de los tres clientes se generaron desde OpenAPI local.

La base aislada debe llamarse parkit_reservation_tests, estar en localhost y
contener el esquema previo completo, sus secuencias/triggers y la migracion
nueva. No usar una base productiva ni copiar sus credenciales.

```sh
RESERVATION_CATEGORY_DATABASE_URL=postgresql://postgres:test@127.0.0.1:55438/parkit_reservation_tests bun test src/services/reservation-category-rates.integration.spec.ts
psql postgresql://postgres:test@127.0.0.1:55438/parkit_reservation_tests -v ON_ERROR_STOP=1 -f scripts/sql/check-reservation-category-rates.sql
```

La integracion prueba versiones concurrentes, tarifas por categoria,
pausa/reactivacion y bloqueo de precios durante la transaccion. El script SQL
revierte sus fixtures y verifica claves foraneas entre tenants, unicidad,
capacidad, feed y denegacion de acceso directo a anon/authenticated. El backend
accede con su rol de servidor; la API aplica permisos de dueno.

Se verificaron los importes de backend, desktop y web para 11.528 combinaciones
de duracion/tarifa, incluidos cambios de tope y tarifas sin topes. El formulario
web se reviso con datos ficticios en 1280 y 390 px, sin overflow ni errores JS.

Pendiente antes de publicar: recorrido end-to-end en Android con backend local
o de staging y checkout de prueba. La exportacion Android no reemplaza esa
prueba. No se realizaron pagos, migraciones ni despliegues en produccion.
