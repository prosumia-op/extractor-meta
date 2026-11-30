// Tabla `meta_alcance_diario` (la de PAUTADOR, ampliada): alcance y frecuencia TRAÍDOS DE META
// en cada nivel, período y red. Contrato: orquestacion/CONTRATOS/lectura-alcance-meta.md.
//
// REGLA (JP, 2/10): NUNCA SE SUMA ALCANCE. Cada nivel, período y red es una consulta propia a Meta:
//   - el alcance de un período no es la suma de sus días;
//   - el de una campaña no es la suma de sus conjuntos o anuncios;
//   - "todas" no es facebook + instagram;
//   - nada se suma entre cuentas: cada fila es de UNA cuenta (exacto = true, n_cuentas = 1).
// Probado contra Meta el 30/11 (datajunta/extractor-meta/pruebas/).
//
// Niveles y períodos (propuesta aprobada por JP el 30/11):
//   cuenta               dia · mes_en_curso · mes_anterior (hasta el día 10) · ultimos_7 · ultimos_30   · por red
//   campana              dia · mes_en_curso · desde_inicio                                               · por red
//   conjunto             dia · desde_inicio                                                              · por red
//   anuncio              dia · desde_inicio                                                              · solo "todas"
//   contenido_cuenta     desde_inicio · ultimos_7      (anuncios cuyo conjunto empieza con el código)    · solo "todas"
//   comunicacion_cuenta  desde_inicio · ultimos_7      (contenidos con la misma Comunicacion de DataJunta)· solo "todas"
// "dia" = cada uno de los últimos N días (time_increment=1); cada día tiene su propio alcance.
//
// RETOMABLE: lo leído se guarda en `progreso`. Si la cuenta se pausa por cupo (PausaCuenta), la próxima vez
// se sigue desde la consulta que faltaba, sin repetir lo ya leído.

const { codigoDeConjunto, metricaAlcance, enTandas, mitades, motivoCorto } = require('./comunes');
const { esDemasiadasFilas, esCorte } = require('./meta');

const NIVELES = {
  cuenta: { level: 'account', periodos: ['mes_en_curso', 'mes_anterior', 'ultimos_7', 'ultimos_30'], dia: true, redes: true },
  campana: { level: 'campaign', campo: 'campaign.id', periodos: ['mes_en_curso', 'desde_inicio'], dia: true, redes: true },
  conjunto: { level: 'adset', campo: 'adset.id', periodos: ['desde_inicio'], dia: true, redes: true },
  anuncio: { level: 'ad', campo: 'ad.id', periodos: ['desde_inicio'], dia: true, redes: false },
};
const PERIODOS_PIEZA = ['desde_inicio', 'ultimos_7'];
const CAMPOS_METRICA = 'reach,impressions,frequency,spend';
const CAMPOS_IDS = {
  account: '',
  campaign: 'campaign_id,campaign_name,',
  adset: 'campaign_id,campaign_name,adset_id,adset_name,',
  ad: 'campaign_id,campaign_name,adset_id,adset_name,ad_id,ad_name,',
};
const FILAS_POR_LLAMADA = 150; // Meta rechaza consultas sincrónicas con "demasiadas filas" (subcódigo 1487534)
const MAX_PARTICIONES = 3;
const REDES_ESTIMADAS = 3;

function periodoDeFila(r, rangos, periodos) {
  return periodos.find((p) => rangos[p] && rangos[p].since === r.date_start && rangos[p].until === r.date_stop) || null;
}

function nuevoProgreso() {
  return { hechos: new Set(), filas: new Map(), anuncios: null, faltantes: [] };
}

// Devuelve { filas, faltantes, anuncios, completo }. Lanza PausaCuenta / FrenoDelDia si Meta corta: lo leído queda en `progreso`.
async function leerAlcanceCuenta(cli, cuenta, rangos, { comunicacionDe = () => '', progreso = nuevoProgreso() } = {}) {
  const ruta = `/act_${cuenta.id}/insights`;
  const insights = (params) => cli.todas(ruta, params, cuenta.id);
  const nDias = rangos.dia ? Math.round((Date.parse(rangos.dia.until) - Date.parse(rangos.dia.since)) / 864e5) + 1 : 0;

  const base = (r) => ({
    canal: cuenta.canal, cliente: cuenta.cliente || null, proyecto: cuenta.proyecto || null,
    activo_key: null, activo: cuenta.activo || null,
    cuenta_id: `act_${cuenta.id}`, cuentas: `act_${cuenta.id}`, n_cuentas: 1, exacto: true,
    campana_id: r.campaign_id || null, campana_nombre: r.campaign_name || null,
    conjunto_id: r.adset_id || null, conjunto_nombre: r.adset_name || null,
    anuncio_id: r.ad_id || null, anuncio_nombre: r.ad_name || null,
  });
  const valores = (r) => {
    const m = metricaAlcance(r);
    return { ...m, alcance_min: m.alcance, alcance_max: m.alcance, frecuencia_min: m.frecuencia, frecuencia_max: m.frecuencia };
  };

  // Corre una unidad de trabajo una sola vez por día. Un error de Meta (no de cupo) la deja anotada como faltante y hecha.
  async function unidad(clave, nivel, fn) {
    if (progreso.hechos.has(clave)) return;
    try {
      progreso.filas.set(clave, await fn());
    } catch (err) {
      if (esCorte(err)) throw err;
      progreso.faltantes.push({ nivel, clave, motivo: motivoCorto(err) });
    }
    progreso.hechos.add(clave);
  }

  // Una consulta (con tandas de ids y partición ante "demasiadas filas").
  async function consultar(cfg, periodos, modo, conRed, ids) {
    const params = { level: cfg.level, fields: `${CAMPOS_IDS[cfg.level]}${CAMPOS_METRICA}` };
    if (conRed) params.breakdowns = 'publisher_platform';
    if (modo === 'dia') { params.time_range = rangos.dia; params.time_increment = 1; } else params.time_ranges = periodos.map((p) => rangos[p]);
    const filasPorId = (modo === 'dia' ? nDias : periodos.length) * (conRed ? REDES_ESTIMADAS : 1);

    const una = async (tanda, vez) => {
      try {
        return await insights(tanda ? { ...params, filtering: [{ field: cfg.campo, operator: 'IN', value: tanda }] } : params);
      } catch (err) {
        if (!esDemasiadasFilas(err) || !tanda || tanda.length < 2 || vez >= MAX_PARTICIONES) throw err;
        const [a, b] = mitades(tanda);
        return [...await una(a, vez + 1), ...await una(b, vez + 1)];
      }
    };
    if (!ids) return una(null, 0);
    const out = [];
    for (const tanda of enTandas(ids, Math.max(1, Math.floor(FILAS_POR_LLAMADA / filasPorId)))) {
      // eslint-disable-next-line no-await-in-loop
      out.push(...await una(tanda, 0));
    }
    return out;
  }

  // Un nivel entero: hasta 4 unidades (períodos / día × todas / por red).
  async function leerNivel(nombre, ids) {
    const cfg = NIVELES[nombre];
    const periodos = cfg.periodos.filter((p) => rangos[p]);
    const combinaciones = [];
    if (periodos.length) combinaciones.push(['periodos', false]);
    if (cfg.dia && rangos.dia) combinaciones.push(['dia', false]);
    if (cfg.redes) {
      if (periodos.length) combinaciones.push(['periodos', true]);
      if (cfg.dia && rangos.dia) combinaciones.push(['dia', true]);
    }
    for (const [modo, conRed] of combinaciones) {
      // eslint-disable-next-line no-await-in-loop
      await unidad(`${nombre}|${modo}${conRed ? '|por_red' : ''}`, nombre, async () => (await consultar(cfg, periodos, modo, conRed, ids))
        .map((r) => {
          const periodo = modo === 'dia' ? 'dia' : periodoDeFila(r, rangos, periodos);
          if (!periodo) return null;
          return {
            nivel: nombre, periodo,
            fecha_desde: modo === 'dia' ? r.date_start : rangos[periodo].since,
            fecha_hasta: modo === 'dia' ? r.date_start : rangos[periodo].until,
            red: conRed ? (r.publisher_platform || 'otra') : 'todas',
            ...base(r),
            codigo: nombre === 'anuncio' || nombre === 'conjunto' ? (codigoDeConjunto(r.adset_name) || null) : null,
            comunicacion: null, n_anuncios: null,
            ...valores(r),
          };
        })
        .filter(Boolean));
    }
  }

  const resultado = (completo) => ({
    filas: [...progreso.filas.values()].flat(),
    faltantes: progreso.faltantes,
    anuncios: progreso.anuncios ? progreso.anuncios.length : 0,
    completo,
  });

  // 1) Cuenta.
  await leerNivel('cuenta', null);

  // 2) Qué anuncios gastaron en los últimos 30 días: define campañas, conjuntos, anuncios y contenidos.
  //    Sin esto no se puede seguir con la cuenta: un error de Meta acá corta la cuenta.
  if (!progreso.anuncios) {
    const activos = await insights({
      level: 'ad', fields: 'ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,spend',
      time_range: rangos.ultimos_30, filtering: [{ field: 'spend', operator: 'GREATER_THAN', value: 0 }],
    });
    const m = new Map();
    activos.forEach((r) => { if (r.ad_id) m.set(r.ad_id, r); });
    progreso.anuncios = [...m.values()];
  }
  const anuncios = new Map(progreso.anuncios.map((a) => [a.ad_id, a]));
  if (!anuncios.size) return resultado(true);

  const campanas = new Set();
  const conjuntos = new Set();
  anuncios.forEach((a) => { campanas.add(a.campaign_id); conjuntos.add(a.adset_id); });

  // 3–5) Campañas, conjuntos, anuncios.
  await leerNivel('campana', [...campanas]);
  await leerNivel('conjunto', [...conjuntos]);
  await leerNivel('anuncio', [...anuncios.keys()]);

  // Un grupo de anuncios leído como UNA pieza (alcance sin repetir personas dentro de la cuenta).
  // Ante "demasiadas filas" se parten los PERÍODOS, nunca los ids (partir ids sería sumar).
  async function leerGrupo(adIds) {
    const una = async (periodos, vez) => {
      try {
        return await insights({ level: 'account', fields: CAMPOS_METRICA, time_ranges: periodos.map((p) => rangos[p]), filtering: [{ field: 'ad.id', operator: 'IN', value: adIds }] });
      } catch (err) {
        if (!esDemasiadasFilas(err) || periodos.length < 2 || vez >= MAX_PARTICIONES) throw err;
        const [a, b] = mitades(periodos);
        return [...await una(a, vez + 1), ...await una(b, vez + 1)];
      }
    };
    const periodos = PERIODOS_PIEZA.filter((p) => rangos[p]);
    return (await una(periodos, 0)).map((r) => ({ r, periodo: periodoDeFila(r, rangos, periodos) })).filter((x) => x.periodo);
  }
  const filaPieza = (nivel, periodo, r, extra) => ({
    nivel, periodo, fecha_desde: rangos[periodo].since, fecha_hasta: rangos[periodo].until, red: 'todas',
    ...base({}), codigo: null, comunicacion: null, ...extra, ...valores(r),
  });

  // 6) Contenidos de la cuenta (código = 14 caracteres del nombre del conjunto).
  const porCodigo = new Map();
  anuncios.forEach((a, id) => { const k = codigoDeConjunto(a.adset_name); if (k) (porCodigo.get(k) || porCodigo.set(k, []).get(k)).push(id); });
  for (const [cod, ids] of porCodigo) {
    // eslint-disable-next-line no-await-in-loop
    await unidad(`contenido|${cod}`, 'contenido_cuenta', async () => (await leerGrupo(ids))
      .map(({ r, periodo }) => filaPieza('contenido_cuenta', periodo, r, { codigo: cod, comunicacion: comunicacionDe(cod) || null, n_anuncios: ids.length })));
  }

  // 7) Comunicaciones de la cuenta (contenidos con la misma Comunicacion de DataJunta), como UNA pieza.
  const porCom = new Map();
  porCodigo.forEach((ids, cod) => { const c = comunicacionDe(cod); if (c) (porCom.get(c) || porCom.set(c, []).get(c)).push(...ids); });
  for (const [com, ids] of porCom) {
    // eslint-disable-next-line no-await-in-loop
    await unidad(`comunicacion|${com}`, 'comunicacion_cuenta', async () => (await leerGrupo(ids))
      .map(({ r, periodo }) => filaPieza('comunicacion_cuenta', periodo, r, { comunicacion: com, n_anuncios: ids.length })));
  }

  return resultado(true);
}

module.exports = { leerAlcanceCuenta, nuevoProgreso, NIVELES, PERIODOS_PIEZA, periodoDeFila };
