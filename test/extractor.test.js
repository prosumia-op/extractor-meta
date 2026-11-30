const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { rangosDelDia, diasEntre } = require('../src/fechas');
const { crearCliente } = require('../src/meta');
const { leerAlcanceCuenta } = require('../src/alcance');
const { leerMetricasCuenta } = require('../src/metricas');
const { leerEstadoCuenta } = require('../src/estado');
const { cruzar, resumirCatalogo } = require('../src/cuentas');
const { crearMotor } = require('../src/motor');
const { cargar } = require('../src/config');
const { queHacer } = require('../src/servidor');
const { crearFetch, TOKEN } = require('./meta-de-mentira');

const cuenta = { id: '111', canal: 'Oficial', nombre: 'GSFOFI Gobierno Santa Fe (SMC)', cliente: 'Gobierno de Santa Fe', proyecto: 'Santa Fe', activo: 'Gobierno Santa Fe' };
const cliente = (opts) => { const f = crearFetch(opts); return { cli: crearCliente({ token: TOKEN, espacioMs: 0, fetchImpl: f.fetchImpl }), ...f }; };

test('fechas: ventanas que terminan ayer, mes anterior solo hasta el día 10', () => {
  const r = rangosDelDia('2026-12-05');
  assert.deepEqual(r.dia, { since: '2026-11-25', until: '2026-12-04' });
  assert.deepEqual(r.mes_en_curso, { since: '2026-12-01', until: '2026-12-04' });
  assert.deepEqual(r.mes_anterior, { since: '2026-11-01', until: '2026-11-30' });
  assert.equal(rangosDelDia('2026-12-01').mes_en_curso, null);
  assert.equal(rangosDelDia('2026-12-11').mes_anterior, null);
  assert.equal(diasEntre(r.dia.since, r.dia.until).length, 10);
});

test('Meta: solo GET, el token nunca aparece en un error', async () => {
  const { cli, llamadas } = cliente({ error: { code: 100, message: `mal ${TOKEN}` } });
  await assert.rejects(cli.get('/me'), (e) => !e.message.includes(TOKEN) && e.message.includes('[TOKEN]'));
  assert.equal(llamadas.length, 1);
  await assert.rejects(cli.get('https://otro-sitio.com/x'), /fuera de Meta/);
});

test('Meta: frena el día con error de límite de app o uso alto de la app', async () => {
  const a = cliente({ error: { code: 17, message: 'límite' } });
  await assert.rejects(a.cli.get('/me'), (e) => e.frenoDelDia);
  await assert.rejects(a.cli.get('/me'), (e) => e.frenoDelDia); // sigue frenado, sin llamar de nuevo
  assert.equal(a.llamadas.length, 1);
  const b = cliente({ headers: { 'x-app-usage': JSON.stringify({ call_count: 60 }) } });
  await b.cli.get('/me/adaccounts');
  await assert.rejects(b.cli.get('/me/adaccounts'), (e) => e.frenoDelDia && /60 %/.test(e.message));
});

test('Meta: el cupo de UNA cuenta pausa esa cuenta; las demás siguen', async () => {
  let ahora = Date.parse('2026-12-05T12:00:00Z');
  const f = crearFetch({ headers: { 'x-business-use-case-usage': JSON.stringify({ 111: [{ type: 'ads_insights', total_time: 55 }] }) } });
  const cli = crearCliente({ token: TOKEN, espacioMs: 0, pausaMin: 15, fetchImpl: f.fetchImpl, ahora: () => ahora });
  await cli.get('/me/adaccounts', {}, '111'); // la respuesta sirve; la cuenta queda en pausa
  await assert.rejects(cli.get('/me/adaccounts', {}, '111'), (e) => e.pausaCuenta && /55 %/.test(e.message));
  await cli.get('/me/adaccounts', {}, '222'); // otra cuenta sigue
  assert.ok(!cli.frenado());
  ahora += 16 * 60000;
  assert.equal(cli.pausaDe('111'), null, 'a los 15 minutos vuelve');
  const g = crearFetch({ cupoEnLlamada: 1 });
  const cli2 = crearCliente({ token: TOKEN, espacioMs: 0, pausaMin: 15, fetchImpl: g.fetchImpl, ahora: () => ahora });
  await assert.rejects(cli2.get('/act_111/insights', { fields: 'reach', time_range: { since: '2026-12-01', until: '2026-12-01' } }, '111'), (e) => e.pausaCuenta && /80000/.test(e.message));
});

test('Meta: vencimiento = lo que vence primero (token o acceso a datos)', async () => {
  const { cli } = cliente();
  assert.equal(await cli.vencimientoToken(), '2026-12-20');
});

test('Alcance: cada fila trae el número que dio Meta para SU consulta; nunca una suma', async () => {
  const { cli, llamadas } = cliente();
  const rangos = rangosDelDia('2026-12-05');
  const { filas, faltantes } = await leerAlcanceCuenta(cli, cuenta, rangos, { comunicacionDe: () => 'Obras que Transforman' });
  assert.deepEqual(faltantes, []);

  // Niveles y períodos aprobados.
  const combos = new Set(filas.map((f) => `${f.nivel}|${f.periodo}|${f.red}`));
  ['cuenta|mes_en_curso|todas', 'cuenta|mes_anterior|todas', 'cuenta|ultimos_7|facebook', 'cuenta|ultimos_30|instagram', 'cuenta|dia|todas', 'cuenta|dia|facebook',
    'campana|desde_inicio|todas', 'campana|dia|instagram', 'conjunto|desde_inicio|facebook', 'anuncio|desde_inicio|todas', 'anuncio|dia|todas',
    'contenido_cuenta|desde_inicio|todas', 'contenido_cuenta|ultimos_7|todas', 'comunicacion_cuenta|desde_inicio|todas'].forEach((c) => assert.ok(combos.has(c), `falta ${c}`));
  assert.ok(![...combos].some((c) => c.startsWith('anuncio|') && !c.endsWith('|todas')), 'anuncio no lleva desglose por red');

  // "todas" no es facebook + instagram; el período no es la suma de los días.
  const cu = (p, red) => filas.filter((f) => f.nivel === 'cuenta' && f.periodo === p && f.red === red);
  const [m] = cu('mes_en_curso', 'todas');
  assert.notEqual(m.alcance, cu('mes_en_curso', 'facebook')[0].alcance + cu('mes_en_curso', 'instagram')[0].alcance);
  assert.equal(cu('dia', 'todas').length, 10);
  assert.notEqual(m.alcance, cu('dia', 'todas').reduce((s, f) => s + f.alcance, 0));

  // El contenido GSFOFIBOB00001 (anuncios a1 + a2) es UNA consulta de grupo: 777 + 2 ids (+ índice de período).
  const cont = filas.filter((f) => f.nivel === 'contenido_cuenta' && f.codigo === 'GSFOFIBOB00001');
  assert.deepEqual(cont.map((f) => f.alcance).sort(), [779, 780]);
  assert.equal(cont[0].n_anuncios, 2);
  const consultaGrupo = llamadas.find((l) => l.q.level === 'account' && l.q.filtering && l.q.filtering.includes('"a1","a2"'));
  assert.ok(consultaGrupo, 'el contenido se pide a Meta filtrando sus anuncios juntos');
  // La comunicación junta los 3 anuncios de los 2 contenidos en UNA consulta.
  assert.deepEqual(filas.filter((f) => f.nivel === 'comunicacion_cuenta').map((f) => f.alcance).sort(), [780, 781]);

  // Todas las filas son de una sola cuenta y exactas.
  filas.forEach((f) => { assert.equal(f.exacto, true); assert.equal(f.n_cuentas, 1); assert.equal(f.cuenta_id, 'act_111'); assert.equal(f.alcance_max, f.alcance); });
});

test('Métricas: grano de DataJunta, acciones y videos; un día que falla no se reemplaza', async () => {
  const { cli } = cliente({ fallarDia: '2026-11-27' });
  const dias = diasEntre('2026-11-25', '2026-11-28');
  const r = await leerMetricasCuenta(cli, cuenta, dias, '2026-12-05T08:30:00.000Z');
  assert.deepEqual(r.diasLeidos, ['2026-11-25', '2026-11-26', '2026-11-28']);
  assert.equal(r.faltantes.length, 1);
  const f = r.filas[0];
  assert.equal(f.cuenta_id, 'act_111');
  assert.equal(f.red, 'facebook');
  assert.equal(f.posicion, 'feed');
  assert.equal(f.alcance_dia, 800);
  assert.equal(f.visitas_landing, 5);
  assert.equal(f.guardados, 2);
  assert.equal(f.thruplay, 30);
  assert.equal(f.views_2s, 90);
  assert.equal(f.tiempo_medio_video, 4.25);
});

test('Estado: vivos + los que gastaron, presupuesto en pesos, ranking UNKNOWN vacío', async () => {
  const { cli } = cliente();
  const r = await leerEstadoCuenta(cli, cuenta, rangosDelDia('2026-12-05'), '2026-12-05T09:00:00.000Z', '2026-12-05');
  assert.deepEqual(r.filas.map((f) => f.anuncio_id).sort(), ['a1', 'a2', 'a3']);
  const a1 = r.filas.find((f) => f.anuncio_id === 'a1');
  assert.equal(a1.anuncio_estado, 'ACTIVE');
  assert.equal(a1.presupuesto_diario, 1500);
  assert.equal(a1.ranking_calidad, 'ABOVE_AVERAGE');
  assert.equal(a1.ranking_interaccion, null);
  assert.equal(a1.cuenta_estado, 1);
  assert.ok(r.filas.find((f) => f.anuncio_id === 'a2').motivo_rechazo.includes('rechazado'));
});

test('Cuentas: cruce por nombre; duplicadas o invisibles quedan sin acceso', () => {
  const cat = resumirCatalogo([
    { activo_largo: 'GSFOFI Gobierno Santa Fe (SMC)', activo: 'Gobierno Santa Fe', cliente: 'Santa Fe', proyecto: 'Obras', gasto: '10' },
    { activo_largo: 'GSFOFI Gobierno Santa Fe (SMC)', activo: 'Gobierno Santa Fe', cliente: 'Santa Fe', proyecto: 'Seguridad', gasto: '90' },
    { activo_largo: 'Cuenta que no veo', activo: 'X', cliente: 'Y', proyecto: 'Z', gasto: '5' },
    { activo_largo: 'Repetida', activo: 'R', cliente: 'R', proyecto: 'R', gasto: '5' },
  ], 'Oficial');
  const meta = [{ account_id: '111', name: 'GSFOFI  Gobierno Santa Fe (SMC) ' }, { account_id: '5', name: 'Repetida' }, { account_id: '6', name: 'Repetida' }];
  const { cuentas, sinAcceso } = cruzar([cat], meta);
  assert.equal(cuentas.length, 1);
  assert.equal(cuentas[0].id, '111');
  assert.equal(cuentas[0].proyecto, 'Seguridad');
  assert.deepEqual(sinAcceso.map((s) => s.nombre).sort(), ['Cuenta que no veo', 'Repetida']);
});

function bqDeMentira() {
  const escrituras = [];
  return {
    escrituras,
    tablaCompleta: (canal, t) => `\`p.automatizado.${t}\``,
    consultar: async (canal, sql) => ({ bytes: 1e6, filas: sql.includes('activo_largo') ? (canal === 'Oficial' ? [{ activo_largo: 'GSFOFI Gobierno Santa Fe (SMC)', activo: 'GSF', cliente: 'Santa Fe', proyecto: 'Obras', gasto: '100' }, { activo_largo: 'Sin acceso', activo: 'S', cliente: 'S', proyecto: 'S', gasto: '1' }] : []) : [{ codigo: 'GSFOFIBOB00001', comunicacion: 'Obras' }] }),
    reemplazarClaves: async (canal, tabla, campoFecha, claves, filas) => { escrituras.push({ tipo: 'reemplazar', canal, tabla, campoFecha, claves, n: filas.length, filas }); return filas.length; },
    agregar: async (canal, tabla, filas) => { escrituras.push({ tipo: 'agregar', canal, tabla, n: filas.length, filas }); return filas.length; },
  };
}
const corridasDe = (bq) => bq.escrituras.filter((e) => e.tabla === 'meta_alcance_corridas').flatMap((e) => e.filas);
const insightsDe = (llamadas) => llamadas.filter((l) => l.path.endsWith('/insights')).length;
async function hastaQueNoHaya(m) { while (await m.paso()) { /* sigue */ } }

test('Motor a mano: lee todo, escribe por cuenta y deja corridas (sin_acceso, token)', async () => {
  const cfg = cargar({ META_TOKEN_EXTRACCION: TOKEN, META_ESPACIO_MS: '0', CARPETA_SECO: fs.mkdtempSync(path.join(os.tmpdir(), 'extractor-')) });
  const bq = bqDeMentira();
  const logs = [];
  const motor = crearMotor(cfg, { bq, fetchImpl: crearFetch().fetchImpl, log: (x) => logs.push(x), reloj: () => new Date('2026-12-05T08:30:00Z') });
  await motor.prepararDia({ procesos: ['metricas', 'alcance', 'estado'], manual: true });
  await hastaQueNoHaya(motor);
  await motor.cerrarDia();
  const alc = bq.escrituras.find((e) => e.tabla === 'meta_alcance_diario');
  assert.equal(alc.campoFecha, 'fecha_lectura');
  assert.deepEqual(alc.claves, [{ cuenta_id: 'act_111', fecha: '2026-12-05' }]);
  assert.ok(alc.filas.every((f) => f.fecha_lectura === '2026-12-05' && f.exacto === true));
  assert.equal(bq.escrituras.find((e) => e.tabla === 'meta_api_metricas_dia').claves.length, 10);
  assert.ok(bq.escrituras.find((e) => e.tabla === 'meta_estado_anuncio').n > 0);
  assert.ok(!bq.escrituras.some((e) => e.canal === 'Informativo'), 'sin cuentas de Informativo no se escribe nada de ese canal');
  const corr = corridasDe(bq);
  assert.deepEqual(corr.filter((c) => c.cuenta_id === 'act_111').map((c) => `${c.proceso}:${c.estado}`).sort(), ['alcance:ok', 'estado:ok', 'metricas:ok']);
  assert.equal(corr.filter((c) => c.estado === 'sin_acceso').length, 3);
  assert.ok(corr.every((c) => c.token_vence === '2026-12-20'));
  assert.ok(!logs.some((l) => /AVISO: el token/.test(l)), 'faltan 15 días: todavía no avisa');
});

test('Motor: si la cuenta se pausa por cupo, sigue después desde donde quedó (sin repetir consultas)', async () => {
  const cfg = cargar({ META_TOKEN_EXTRACCION: TOKEN, META_ESPACIO_MS: '0' });
  // Sin pausa: cuántas consultas de insights hace el alcance.
  const base = crearFetch();
  const m0 = crearMotor(cfg, { bq: bqDeMentira(), fetchImpl: base.fetchImpl, log: () => {}, reloj: () => new Date('2026-12-05T08:30:00Z') });
  await m0.prepararDia({ procesos: ['alcance'], manual: true });
  await hastaQueNoHaya(m0);
  const sinPausa = insightsDe(base.llamadas);

  // Con pausa en la consulta 7.
  let ahora = Date.parse('2026-12-05T08:30:00Z');
  const f = crearFetch({ cupoEnLlamada: 7 });
  const bq = bqDeMentira();
  const m = crearMotor(cfg, { bq, fetchImpl: f.fetchImpl, log: () => {}, reloj: () => new Date(ahora) });
  await m.prepararDia({ procesos: ['alcance'], manual: true });
  await hastaQueNoHaya(m);
  assert.equal(m.faltan().enPausa.length, 1, 'la cuenta quedó en pausa');
  assert.equal(m.dia().tareas[0].estado, 'pendiente');
  ahora += 16 * 60000;
  await hastaQueNoHaya(m);
  assert.equal(m.dia().tareas[0].estado, 'hecha');
  assert.equal(insightsDe(f.llamadas), sinPausa + 1, 'solo se repite la consulta que cortó el cupo');
  await m.cerrarDia();
  const corr = corridasDe(bq).find((c) => c.proceso === 'alcance' && c.cuenta_id === 'act_111');
  assert.equal(corr.estado, 'ok');
  assert.equal(corr.pausas, 1);
});

test('Motor: al cerrar el día, lo que quedó en pausa se guarda como sin_terminar con lo leído', async () => {
  const cfg = cargar({ META_TOKEN_EXTRACCION: TOKEN, META_ESPACIO_MS: '0' });
  const bq = bqDeMentira();
  const m = crearMotor(cfg, { bq, fetchImpl: crearFetch({ cupoEnLlamada: 7 }).fetchImpl, log: () => {}, reloj: () => new Date('2026-12-05T08:30:00Z') });
  await m.prepararDia({ procesos: ['alcance'], manual: true });
  await hastaQueNoHaya(m);
  await m.cerrarDia();
  const alc = bq.escrituras.find((e) => e.tabla === 'meta_alcance_diario');
  assert.ok(alc && alc.n > 0, 'se guarda lo leído antes de la pausa');
  const corr = corridasDe(bq).find((c) => c.cuenta_id === 'act_111');
  assert.equal(corr.estado, 'sin_terminar');
  assert.match(corr.motivo, /cupo/);
});

test('Motor: turnos de estado; un turno viejo se salta si llega el siguiente', async () => {
  const cfg = cargar({ META_TOKEN_EXTRACCION: TOKEN, META_ESPACIO_MS: '0' });
  let ahora = Date.parse('2026-12-05T08:30:00Z'); // 05:30 ART
  const m = crearMotor(cfg, { bq: bqDeMentira(), fetchImpl: crearFetch().fetchImpl, log: () => {}, reloj: () => new Date(ahora) });
  await m.prepararDia({ procesos: ['estado'] });
  assert.deepEqual(m.dia().tareas.map((t) => t.turno), ['06:00', '09:00', '11:45', '14:45']);
  assert.equal(await m.paso(), 0, 'a las 5:30 todavía no toca estado');
  ahora = Date.parse('2026-12-05T12:05:00Z'); // 09:05 ART: tocan 06:00 y 09:00 → 06:00 se salta
  await m.paso();
  assert.deepEqual(m.dia().tareas.map((t) => t.estado), ['saltada', 'hecha', 'pendiente', 'pendiente']);
});

test('Motor: prioridad estado > métricas > alcance, una tarea por cuenta a la vez', async () => {
  const cfg = cargar({ META_TOKEN_EXTRACCION: TOKEN, META_ESPACIO_MS: '0' });
  const m = crearMotor(cfg, { bq: bqDeMentira(), fetchImpl: crearFetch().fetchImpl, log: () => {}, reloj: () => new Date('2026-12-05T08:30:00Z') });
  await m.prepararDia({ procesos: ['metricas', 'alcance', 'estado'], manual: true });
  await m.paso();
  assert.deepEqual(m.dia().tareas.map((t) => `${t.proceso}:${t.estado}`), ['metricas:pendiente', 'alcance:pendiente', 'estado:hecha']);
  await m.paso();
  assert.deepEqual(m.dia().tareas.map((t) => t.estado), ['hecha', 'pendiente', 'hecha']);
});

test('Servidor: arma a las 5:30, trabaja, cierra a las 23:30 y arma el día siguiente', () => {
  assert.equal(queHacer(null, '2026-12-05', '05:10'), 'esperar');
  assert.equal(queHacer(null, '2026-12-05', '05:30'), 'armar');
  const d = { hoy: '2026-12-05', cerrado: false };
  assert.equal(queHacer(d, '2026-12-05', '12:00'), 'trabajar');
  assert.equal(queHacer(d, '2026-12-05', '23:31'), 'cerrar');
  assert.equal(queHacer({ ...d, cerrado: true }, '2026-12-05', '23:50'), 'esperar');
  assert.equal(queHacer({ ...d, cerrado: true }, '2026-12-06', '05:00'), 'esperar');
  assert.equal(queHacer({ ...d, cerrado: true }, '2026-12-06', '05:31'), 'armar');
  assert.equal(queHacer(d, '2026-12-06', '01:00'), 'cerrar-y-armar');
});

test('Auditoría 30/11: el freno se suelta al día siguiente y CUENTAS_FILTRO no escribe ni desde el servicio', async () => {
  const f = crearFetch({ error: { code: 17, message: 'límite' } });
  const cli = crearCliente({ token: TOKEN, espacioMs: 0, fetchImpl: f.fetchImpl });
  await assert.rejects(cli.get('/me'), (e) => e.frenoDelDia);
  cli.nuevoDia();
  assert.equal(cli.frenado(), null);
  assert.throws(() => crearMotor(cargar({ META_TOKEN_EXTRACCION: TOKEN, CUENTAS_FILTRO: '111', ESCRIBIR_BQ: '1' }), { bq: bqDeMentira(), log: () => {} }), /solo para pruebas/);
});

test('Auditoría 30/11: si la misma cuenta y fecha llega dos veces, se escribe solo la lectura más nueva', async () => {
  const cfg = cargar({ META_TOKEN_EXTRACCION: TOKEN, META_ESPACIO_MS: '0' });
  const bq = bqDeMentira();
  const m = crearMotor(cfg, { bq, fetchImpl: crearFetch().fetchImpl, log: () => {}, reloj: () => new Date('2026-12-05T08:30:00Z') });
  await m.prepararDia({ procesos: ['metricas'], manual: true });
  await hastaQueNoHaya(m);
  m.dia().tareas[0].estado = 'pendiente'; m.dia().tareas[0].progreso = null; // se vuelve a leer la misma cuenta
  await hastaQueNoHaya(m);
  await m.escribir(true);
  const met = bq.escrituras.filter((e) => e.tabla === 'meta_api_metricas_dia');
  assert.equal(met.length, 1);
  assert.equal(met[0].claves.length, 10);
  assert.equal(met[0].n, 10, 'una fila por día, no dos');
});
