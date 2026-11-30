// Tabla `meta_estado_anuncio`: estado REAL de cada anuncio (y de su conjunto, campaña y cuenta) en el momento de la lectura.
// Se lee 4 veces por día y se guarda cada lectura: queda la historia de cuándo cambió el estado.
//
// Qué anuncios: los que gastaron en los últimos 30 días + los que están activos, en revisión, rechazados o con problemas
// (aunque todavía no gasten). Archivados y borrados sin gasto no se leen.

const { enTandas, motivoCorto } = require('./comunes');
const { esCorte } = require('./meta');

const ESTADOS_VIVOS = ['ACTIVE', 'PENDING_REVIEW', 'DISAPPROVED', 'PREAPPROVED', 'WITH_ISSUES', 'IN_PROCESS', 'PENDING_BILLING_INFO'];
const CAMPOS_AD = [
  'id', 'name', 'effective_status', 'configured_status', 'ad_review_feedback', 'issues_info', 'created_time', 'updated_time',
  'campaign{id,name,effective_status}',
  'adset{id,name,effective_status,start_time,end_time,daily_budget,lifetime_budget,optimization_goal}',
].join(',');
const IDS_POR_LLAMADA = 50; // tope de Meta para ?ids=

// Meta devuelve los presupuestos en la unidad mínima de la moneda (centavos para ARS).
const plata = (v) => (v === undefined || v === null || v === '' ? null : Number(v) / 100);
const ranking = (v) => (!v || v === 'UNKNOWN' ? null : v);
const json = (v) => (v && (Array.isArray(v) ? v.length : Object.keys(v).length) ? JSON.stringify(v) : null);

async function leerEstadoCuenta(cli, cuenta, rangos, leidoEn, fechaLectura) {
  const id = cuenta.id;
  const faltantes = [];

  const c = await cli.get(`/act_${id}`, { fields: 'account_status,disable_reason' }, id);

  // 1) Anuncios vivos (aunque no gasten).
  const vivos = await cli.todas(`/act_${id}/ads`, { fields: CAMPOS_AD, filtering: [{ field: 'effective_status', operator: 'IN', value: ESTADOS_VIVOS }] }, id);
  const porId = new Map(vivos.map((a) => [a.id, a]));

  // 2) Anuncios con gasto en los últimos 30 días que no estén entre los vivos (pausados, archivados…).
  const conGasto = await cli.todas(`/act_${id}/insights`, { level: 'ad', fields: 'ad_id', time_range: rangos.ultimos_30, filtering: [{ field: 'spend', operator: 'GREATER_THAN', value: 0 }] }, id);
  const faltan = [...new Set(conGasto.map((r) => r.ad_id))].filter((x) => x && !porId.has(x));
  for (const tanda of enTandas(faltan, IDS_POR_LLAMADA)) {
    try {
      // eslint-disable-next-line no-await-in-loop
      const r = await cli.get('/', { ids: tanda.join(','), fields: CAMPOS_AD }, id);
      Object.values(r || {}).forEach((a) => { if (a && a.id) porId.set(a.id, a); });
    } catch (err) {
      if (esCorte(err)) throw err;
      faltantes.push({ nivel: 'anuncio', clave: `${tanda.length} anuncios con gasto`, motivo: motivoCorto(err) });
    }
  }

  // 3) Ranking de calidad (últimos 7 días; Meta lo da solo con 500 impresiones o más).
  const rankings = new Map();
  try {
    (await cli.todas(`/act_${id}/insights`, { level: 'ad', fields: 'ad_id,quality_ranking,engagement_rate_ranking', time_range: rangos.ultimos_7 }, id))
      .forEach((r) => rankings.set(r.ad_id, r));
  } catch (err) {
    if (esCorte(err)) throw err;
    faltantes.push({ nivel: 'ranking', motivo: motivoCorto(err) });
  }

  const filas = [...porId.values()].map((a) => {
    const cs = a.adset || {};
    const cp = a.campaign || {};
    const rk = rankings.get(a.id) || {};
    return {
      fecha_lectura: fechaLectura,
      leido_en: leidoEn,
      canal: cuenta.canal,
      cuenta_id: `act_${id}`,
      cuenta_nombre: cuenta.nombre,
      cuenta_estado: c.account_status === undefined ? null : Number(c.account_status),
      cuenta_motivo_baja: c.disable_reason === undefined ? null : Number(c.disable_reason),
      campana_id: cp.id || null,
      campana_nombre: cp.name || null,
      campana_estado: cp.effective_status || null,
      conjunto_id: cs.id || null,
      conjunto_nombre: cs.name || null,
      conjunto_estado: cs.effective_status || null,
      conjunto_inicio: cs.start_time || null,
      conjunto_fin: cs.end_time || null,
      presupuesto_diario: plata(cs.daily_budget),
      presupuesto_total: plata(cs.lifetime_budget),
      optimizacion: cs.optimization_goal || null,
      anuncio_id: a.id,
      anuncio_nombre: a.name || null,
      anuncio_estado: a.effective_status || null,
      anuncio_estado_configurado: a.configured_status || null,
      motivo_rechazo: json(a.ad_review_feedback),
      problemas: json(a.issues_info),
      creado: a.created_time || null,
      actualizado: a.updated_time || null,
      ranking_calidad: ranking(rk.quality_ranking),
      ranking_interaccion: ranking(rk.engagement_rate_ranking),
    };
  });
  return { filas, faltantes };
}

module.exports = { leerEstadoCuenta, ESTADOS_VIVOS };
