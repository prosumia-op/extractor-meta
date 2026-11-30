// Motor del extractor: una cola de tareas por cuenta que se va leyendo a lo largo del día.
//
// Por qué (30/11): la app está en nivel development_access de Meta, con cupo chico POR CUENTA. Una cuenta
// grande no entra entera en una hora. Entonces:
//   - cada cuenta tiene sus tareas del día: métricas y alcance (desde las 5:30) y estado (6:00, 9:00, 11:45, 14:45);
//   - si una cuenta llega al tope de su cupo, se PAUSA esa cuenta (15 min o lo que pida Meta) y se sigue con otras;
//   - al retomarla, la tarea sigue desde donde quedó (no repite consultas);
//   - prioridad: estado > métricas > alcance;
//   - si el cupo que se llena es el de la APP entera, o el token falla, se frena todo hasta el día siguiente;
//   - lo leído se escribe en BigQuery por cuenta, agrupado cada 10 minutos (pocas cargas por día);
//   - a las 23:30 se cierra el día: lo que quedó a medias se guarda como "sin_terminar".
// Cada tarea deja su fila en meta_alcance_corridas (proceso, turno, estado, pausas, faltantes).

const { crearCliente } = require('./meta');
const { crearBq } = require('./bq');
const { cargarCuentas } = require('./cuentas');
const { leerMetricasCuenta, nuevoProgreso: progresoMetricas } = require('./metricas');
const { leerAlcanceCuenta, nuevoProgreso: progresoAlcance } = require('./alcance');
const { leerEstadoCuenta } = require('./estado');
const { avisar } = require('./aviso');
const { TABLAS } = require('./esquemas');
const { hoyArgentina, rangosDelDia, diasEntre } = require('./fechas');
const { motivoCorto } = require('./comunes');

const HORARIOS = { inicio: '05:30', turnosEstado: ['06:00', '09:00', '11:45', '14:45'], control: '11:45', cierre: '23:30' };
const PRIORIDAD = { estado: 0, metricas: 1, alcance: 2 };
const AGRUPAR_MS = 10 * 60 * 1000;
const CANALES = ['Oficial', 'Informativo'];

// 'HH:MM' de un día argentino → milisegundos (Argentina no tiene horario de verano: UTC-3 fijo).
const enArgentina = (dia, hhmm) => Date.parse(`${dia}T${hhmm}:00-03:00`);

function crearMotor(cfg, deps = {}) {
  if (cfg.cuentasFiltro && cfg.cuentasFiltro.length && cfg.escribirBq) throw new Error('CUENTAS_FILTRO es solo para pruebas: no se combina con ESCRIBIR_BQ=1.');
  const log = deps.log || console.log;
  const reloj = deps.reloj || (() => new Date());
  const cli = deps.cli || (cfg.metaToken ? crearCliente({
    token: cfg.metaToken, version: cfg.graphVersion, usoMaxPct: cfg.usoMaxPct, espacioMs: cfg.espacioMs,
    pausaMin: cfg.pausaMin, fetchImpl: deps.fetchImpl, ahora: () => reloj().getTime(),
  }) : null);
  const bq = deps.bq || crearBq(cfg, { log });
  const pendientesEscritura = [];
  let ultimaEscritura = 0;
  let dia = null;

  const aviso = (texto) => avisar(cfg, texto, { fetchImpl: deps.fetchImpl, log });

  function corrida(t, estado, extra = {}) {
    const c = t.cuenta;
    pendientesEscritura.push({
      tipo: 'agregar', canal: c.canal, tabla: TABLAS.corridas,
      filas: [{
        fecha_lectura: dia.hoy, leido_en: reloj().toISOString(), canal: c.canal, cliente: c.cliente || null, activo_key: null,
        cuenta_id: c.id ? `act_${c.id}` : null, cuenta_nombre: c.nombre || null, estado, motivo: null, faltantes: null,
        filas: null, llamadas: null, uso_max_pct: cli ? cli.stats.usoMaxPct : null, proceso: t.proceso, token_vence: dia.tokenVence,
        turno: t.turno || null, pausas: t.pausas || 0, ...extra,
      }],
    });
  }

  // ---------- Día ----------
  // opciones.procesos: qué tareas armar. opciones.manual: todo arranca ya (un solo turno de estado, "manual").
  async function prepararDia({ procesos = ['metricas', 'alcance', 'estado'], manual = false } = {}) {
    if (!cli) throw new Error('Falta META_TOKEN_EXTRACCION.');
    if (cli.nuevoDia) cli.nuevoDia();
    const ahora = reloj();
    const hoy = hoyArgentina(ahora);
    dia = { hoy, rangos: rangosDelDia(hoy, cfg), tareas: [], freno: null, controlHecho: !procesos.includes('control') && manual, cerrado: false, tokenVence: null, sinAcceso: [] };
    log(`Extractor Meta · día ${hoy} · ${cfg.escribirBq ? 'ESCRIBE en BigQuery' : 'en seco'}${manual ? ' · corrida a mano' : ''}`);

    try {
      dia.tokenVence = await cli.vencimientoToken();
      if (dia.tokenVence) {
        const dias = Math.round((Date.parse(dia.tokenVence) - Date.parse(hoy)) / 864e5);
        log(`  el token (o su acceso a datos) vence el ${dia.tokenVence} (${dias} días)`);
        if (dias <= cfg.diasAvisoToken) await aviso(`el token de Meta vence el ${dia.tokenVence} (faltan ${dias} días). JP tiene que generar uno nuevo y cargarlo en Railway.`);
      }
    } catch (e) {
      if (e.frenoDelDia) { dia.freno = e.motivo; await aviso(`no se puede leer Meta hoy: ${e.motivo}`); return dia; }
      log(`  no se pudo leer el vencimiento del token: ${motivoCorto(e)}`);
    }

    const cat = await cargarCuentas({ bq, cli, cfg, log });
    dia.comunicacionDe = cat.comunicacionDe;
    dia.sinAcceso = cat.sinAcceso;

    const desde = (hhmm) => (manual ? ahora.getTime() : enArgentina(hoy, hhmm));
    const turnos = manual ? [['manual', ahora.getTime()]] : HORARIOS.turnosEstado.map((h) => [h, desde(h)]);
    cat.cuentas.forEach((cuenta) => {
      if (procesos.includes('metricas')) dia.tareas.push({ proceso: 'metricas', cuenta, desde: desde(HORARIOS.inicio), estado: 'pendiente', pausas: 0 });
      if (procesos.includes('alcance')) dia.tareas.push({ proceso: 'alcance', cuenta, desde: desde(HORARIOS.inicio), estado: 'pendiente', pausas: 0 });
      if (procesos.includes('estado')) turnos.forEach(([turno, d]) => dia.tareas.push({ proceso: 'estado', turno, cuenta, desde: d, estado: 'pendiente', pausas: 0 }));
    });

    // Si el servicio se reinició, no repetir lo que ya quedó guardado hoy.
    if (cfg.escribirBq && !manual) await marcarHechasHoy();

    cat.sinAcceso.forEach((c) => procesos.filter((p) => p !== 'control').forEach((p) => corrida({ proceso: p, cuenta: c }, 'sin_acceso', { motivo: c.motivo })));
    log(`  ${dia.tareas.length} tareas para ${cat.cuentas.length} cuentas`);
    return dia;
  }

  async function marcarHechasHoy() {
    const hechas = new Set();
    for (const canal of CANALES) {
      try {
        // eslint-disable-next-line no-await-in-loop
        const { filas } = await bq.consultar(canal, `SELECT DISTINCT proceso, IFNULL(turno, '') AS turno, cuenta_id FROM ${bq.tablaCompleta(canal, TABLAS.corridas)}
WHERE fecha_lectura = @hoy AND estado IN ('ok', 'parcial') AND proceso IN ('metricas', 'alcance', 'estado')`, { hoy: { tipo: 'DATE', valor: dia.hoy } });
        filas.forEach((f) => hechas.add(`${f.proceso}|${f.turno}|${f.cuenta_id}`));
      } catch (e) { log(`  no se pudo ver lo ya hecho hoy en ${canal}: ${motivoCorto(e)}`); }
    }
    let n = 0;
    dia.tareas.forEach((t) => { if (hechas.has(`${t.proceso}|${t.turno || ''}|act_${t.cuenta.id}`)) { t.estado = 'hecha'; n += 1; } });
    if (n) log(`  ${n} tareas ya estaban hechas hoy (reinicio)`);
  }

  // ---------- Tareas ----------
  function terminar(t, r) {
    t.estado = 'hecha';
    const parcial = r.faltantes && r.faltantes.length;
    corrida(t, parcial ? 'parcial' : 'ok', { filas: r.filas.length, faltantes: parcial ? JSON.stringify(r.faltantes) : null });
    log(`  ${parcial ? 'parcial' : 'ok     '} | ${t.proceso}${t.turno ? ` ${t.turno}` : ''} | ${t.cuenta.nombre} | ${r.filas.length} filas${t.pausas ? ` · ${t.pausas} pausas` : ''}`);
  }

  function encolarMetricas(t, r) {
    if (!r.diasLeidos.length) return;
    pendientesEscritura.push({ tipo: 'reemplazar', canal: t.cuenta.canal, tabla: TABLAS.metricas, campoFecha: 'fecha', claves: r.diasLeidos.map((fecha) => ({ cuenta_id: `act_${t.cuenta.id}`, fecha })), filas: r.filas });
  }
  function encolarAlcance(t, r) {
    if (!r.filas.length) return;
    const filas = r.filas.map((f) => ({ fecha_lectura: dia.hoy, leido_en: t.leidoEn, ...f }));
    pendientesEscritura.push({ tipo: 'reemplazar', canal: t.cuenta.canal, tabla: TABLAS.alcance, campoFecha: 'fecha_lectura', claves: [{ cuenta_id: `act_${t.cuenta.id}`, fecha: dia.hoy }], filas });
  }

  async function correrTarea(t) {
    t.leidoEn = t.leidoEn || reloj().toISOString();
    try {
      if (t.proceso === 'metricas') {
        t.progreso = t.progreso || progresoMetricas();
        const r = await leerMetricasCuenta(cli, t.cuenta, diasEntre(dia.rangos.dia.since, dia.rangos.dia.until), t.leidoEn, t.progreso);
        encolarMetricas(t, r);
        terminar(t, r);
      } else if (t.proceso === 'alcance') {
        t.progreso = t.progreso || progresoAlcance();
        const r = await leerAlcanceCuenta(cli, t.cuenta, dia.rangos, { comunicacionDe: dia.comunicacionDe(t.cuenta.canal), progreso: t.progreso });
        encolarAlcance(t, r);
        terminar(t, r);
      } else {
        const r = await leerEstadoCuenta(cli, t.cuenta, dia.rangos, t.leidoEn, dia.hoy);
        if (r.filas.length) pendientesEscritura.push({ tipo: 'agregar', canal: t.cuenta.canal, tabla: TABLAS.estado, filas: r.filas });
        terminar(t, r);
      }
    } catch (err) {
      if (err.pausaCuenta) {
        t.pausas += 1;
        t.motivoPausa = err.motivo;
        log(`  pausa   | ${t.proceso}${t.turno ? ` ${t.turno}` : ''} | ${t.cuenta.nombre} | ${err.motivo} · sigue ${new Date(err.hasta).toISOString().slice(11, 16)} UTC`);
        return;
      }
      if (err.frenoDelDia) {
        if (!dia.freno) { dia.freno = err.motivo; await aviso(`lectura frenada hasta mañana: ${err.motivo}`); }
        return;
      }
      t.estado = 'error';
      corrida(t, 'error', { motivo: motivoCorto(err) });
      log(`  ERROR   | ${t.proceso} | ${t.cuenta.nombre} | ${motivoCorto(err)}`);
    }
  }

  // Un paso: elige hasta N tareas listas (una por cuenta, cuentas no pausadas) y las corre. Devuelve cuántas corrió.
  async function paso() {
    if (!dia || dia.freno || dia.cerrado) return 0;
    const ahora = reloj().getTime();

    // Estado: si ya llegó un turno más nuevo para la cuenta, el viejo se salta.
    const porCuenta = new Map();
    dia.tareas.filter((t) => t.proceso === 'estado' && t.estado === 'pendiente' && t.desde <= ahora)
      .forEach((t) => { (porCuenta.get(t.cuenta.id) || porCuenta.set(t.cuenta.id, []).get(t.cuenta.id)).push(t); });
    porCuenta.forEach((ts) => ts.sort((a, b) => a.desde - b.desde).slice(0, -1).forEach((t) => { t.estado = 'saltada'; corrida(t, 'saltada', { motivo: 'llegó el turno siguiente con la cuenta todavía en pausa' }); }));

    const listas = dia.tareas
      .filter((t) => t.estado === 'pendiente' && t.desde <= ahora && !cli.pausaDe(t.cuenta.id))
      .sort((a, b) => PRIORIDAD[a.proceso] - PRIORIDAD[b.proceso] || a.desde - b.desde);
    const ocupadas = new Set();
    const elegidas = [];
    for (const t of listas) {
      if (elegidas.length >= cfg.cuentasEnParalelo) break;
      if (!ocupadas.has(t.cuenta.id)) { ocupadas.add(t.cuenta.id); elegidas.push(t); }
    }
    await Promise.all(elegidas.map(correrTarea));
    return elegidas.length;
  }

  // Lo que falta: pendientes listas, pendientes en pausa (con hora de vuelta) y pendientes futuras.
  function faltan() {
    if (!dia) return { listas: 0, enPausa: [], futuras: 0 };
    const ahora = reloj().getTime();
    const pend = dia.tareas.filter((t) => t.estado === 'pendiente');
    const enPausa = pend.filter((t) => t.desde <= ahora && cli.pausaDe(t.cuenta.id)).map((t) => ({ t, hasta: cli.pausaDe(t.cuenta.id).hasta }));
    return { listas: pend.filter((t) => t.desde <= ahora && !cli.pausaDe(t.cuenta.id)).length, enPausa, futuras: pend.filter((t) => t.desde > ahora).length };
  }

  // ---------- Escritura agrupada ----------
  async function escribir(forzar = false) {
    if (!pendientesEscritura.length) return 0;
    if (!forzar && reloj().getTime() - ultimaEscritura < AGRUPAR_MS) return 0;
    const lote = pendientesEscritura.splice(0);
    ultimaEscritura = reloj().getTime();
    // Si la misma cuenta y fecha aparece en dos entradas (p. ej. un reintento y una lectura nueva), vale la más nueva:
    // así no se cargan dos veces las mismas filas.
    const dueño = new Map();
    lote.forEach((e, i) => { if (e.tipo === 'reemplazar') e.claves.forEach((c) => dueño.set(`${e.canal}|${e.tabla}|${c.cuenta_id}|${c.fecha}`, i)); });
    const grupos = new Map();
    lote.forEach((e, i) => {
      const k = `${e.tipo}|${e.canal}|${e.tabla}`;
      const g = grupos.get(k) || grupos.set(k, { ...e, claves: [], filas: [] }).get(k);
      if (e.tipo === 'reemplazar') {
        const propia = (cuenta, fecha) => dueño.get(`${e.canal}|${e.tabla}|${cuenta}|${fecha}`) === i;
        g.claves.push(...e.claves.filter((c) => propia(c.cuenta_id, c.fecha)));
        g.filas.push(...e.filas.filter((f) => propia(f.cuenta_id, f[e.campoFecha])));
      } else g.filas.push(...e.filas);
    });
    let n = 0;
    for (const g of grupos.values()) {
      try {
        // eslint-disable-next-line no-await-in-loop
        n += g.tipo === 'reemplazar'
          ? await bq.reemplazarClaves(g.canal, g.tabla, g.campoFecha, g.claves, g.filas, dia ? dia.hoy : 'sin-dia')
          : await bq.agregar(g.canal, g.tabla, g.filas, dia ? dia.hoy : 'sin-dia');
      } catch (e) {
        log(`  ERROR al escribir ${g.tabla} (${g.canal}): ${motivoCorto(e)} · se reintenta en la próxima escritura`);
        pendientesEscritura.push(g);
      }
    }
    return n;
  }

  // ---------- Control contra DataJunta ----------
  // Gasto e impresiones (que sí se suman) de la API contra la copia de 90 días de DataJunta, por cuenta, últimos 10 días.
  // El alcance no entra. DataJunta Oficial saca Pulso, Vibes, P&P y CBACORGPS: en esas cuentas la API da más.
  async function control() {
    dia.controlHecho = true;
    if (!cfg.escribirBq) { log('  control: solo corre con las tablas reales (ESCRIBIR_BQ=1).'); return 0; }
    await escribir(true);
    const { since: d1, until: d2 } = dia.rangos.dia;
    let n = 0;
    for (const canal of CANALES) {
      const sql = `WITH api AS (
  SELECT cuenta_id, ANY_VALUE(cuenta_nombre) AS cuenta_nombre, SUM(gasto) AS g, SUM(impresiones) AS i
  FROM ${bq.tablaCompleta(canal, TABLAS.metricas)} WHERE fecha BETWEEN @d1 AND @d2 GROUP BY 1),
dj AS (
  SELECT ActivoLargo, SUM(Gasto) AS g, SUM(Impresiones) AS i
  FROM ${bq.tablaCompleta(canal, 'datajunta_meta_90d')} WHERE Fecha BETWEEN @d1 AND @d2 AND Plataforma = 'META' GROUP BY 1)
SELECT api.cuenta_id, api.cuenta_nombre, api.g AS g_api, api.i AS i_api, dj.g AS g_dj, dj.i AS i_dj
FROM api LEFT JOIN dj ON TRIM(dj.ActivoLargo) = TRIM(api.cuenta_nombre)`;
      try {
        // eslint-disable-next-line no-await-in-loop
        const { filas } = await bq.consultar(canal, sql, { d1: { tipo: 'DATE', valor: d1 }, d2: { tipo: 'DATE', valor: d2 } });
        const num = (v) => (v === null || v === undefined ? null : Number(v));
        filas.forEach((f) => {
          corrida({ proceso: 'control', cuenta: { canal, nombre: f.cuenta_nombre } }, 'ok', {
            cuenta_id: f.cuenta_id, motivo: `${d1} a ${d2}`,
            control_gasto_api: num(f.g_api), control_gasto_datajunta: num(f.g_dj), control_impresiones_api: num(f.i_api), control_impresiones_datajunta: num(f.i_dj),
          });
          n += 1;
        });
      } catch (e) { log(`  control ${canal}: ${motivoCorto(e)}`); }
    }
    log(`  control: ${n} cuentas comparadas`);
    await escribir(true);
    return n;
  }

  // ---------- Cierre ----------
  // Lo que quedó a medias se guarda tal cual (sin_terminar o frenada), con lo que se llegó a leer.
  async function cerrarDia() {
    if (!dia || dia.cerrado) return;
    dia.tareas.filter((t) => t.estado === 'pendiente').forEach((t) => {
      const estado = dia.freno ? 'frenada' : 'sin_terminar';
      const motivo = dia.freno || t.motivoPausa || (t.desde > reloj().getTime() ? 'todavía no era su horario' : 'no llegó a leerse');
      if (t.progreso && t.proceso === 'metricas') encolarMetricas(t, t.progreso);
      if (t.progreso && t.proceso === 'alcance') {
        const r = { filas: [...t.progreso.filas.values()].flat() };
        encolarAlcance(t, r);
        t.filasParciales = r.filas.length;
      }
      const filas = t.proceso === 'metricas' && t.progreso ? t.progreso.filas.length : (t.filasParciales || null);
      corrida(t, estado, { motivo, filas, faltantes: t.progreso && t.progreso.faltantes && t.progreso.faltantes.length ? JSON.stringify(t.progreso.faltantes) : null });
      t.estado = estado;
    });
    await escribir(true);
    dia.cerrado = true;
    const r = resumen();
    log(`Día ${dia.hoy} cerrado · ${Object.entries(r.porEstado).map(([k, v]) => `${k} ${v}`).join(' · ')} · ${cli ? cli.stats.llamadas : 0} llamadas a Meta · ${cli ? cli.stats.pausas : 0} pausas · uso máximo ${cli ? cli.stats.usoMaxPct : 0} % (${(cli && cli.stats.usoCual) || '—'}) · nivel ${(cli && cli.stats.tier) || '—'}`);
  }

  function resumen() {
    if (!dia) return { dia: null };
    const porEstado = {};
    const porProceso = {};
    dia.tareas.forEach((t) => {
      porEstado[t.estado] = (porEstado[t.estado] || 0) + 1;
      const k = `${t.proceso}${t.turno ? ` ${t.turno}` : ''}`;
      porProceso[k] = porProceso[k] || {};
      porProceso[k][t.estado] = (porProceso[k][t.estado] || 0) + 1;
    });
    return { dia: dia.hoy, freno: dia.freno, cerrado: dia.cerrado, porEstado, porProceso, sinAcceso: dia.sinAcceso.length, tokenVence: dia.tokenVence, llamadas: cli ? cli.stats.llamadas : 0, pausas: cli ? cli.stats.pausas : 0 };
  }

  return { prepararDia, paso, faltan, escribir, control, cerrarDia, resumen, dia: () => dia, HORARIOS };
}

module.exports = { crearMotor, HORARIOS, enArgentina };
