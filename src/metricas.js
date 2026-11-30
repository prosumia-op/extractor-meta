// Tabla `meta_api_metricas_dia`: métricas que DataJunta hoy no trae, al MISMO grano que DataJunta Meta
// (día · anuncio · red · posición), para cruzar 1 a 1 por Fecha + ID_del_Anuncio + Red + Placement.
//
// `alcance_dia` es el alcance de ese anuncio, ese día y en esa posición, tal como lo da Meta.
// NO SE SUMA entre filas: para el alcance de un período o de un nivel está `meta_alcance_diario`.
// `gasto` e `impresiones` están solo para el control contra DataJunta.

const { entero, decimal, accion, primera } = require('./comunes');
const { esDemasiadasFilas, esCorte } = require('./meta');

const CAMPOS = [
  'date_start', 'account_id', 'campaign_id', 'adset_id', 'ad_id',
  'impressions', 'spend', 'reach', 'inline_link_clicks', 'actions',
  'video_thruplay_watched_actions', 'video_continuous_2_sec_watched_actions', 'video_avg_time_watched_actions',
].join(',');
const DESGLOSE = 'publisher_platform,platform_position';
const CON_IMPRESIONES = [{ field: 'impressions', operator: 'GREATER_THAN', value: 0 }];

function fila(r, cuenta, leidoEn) {
  return {
    fecha: r.date_start,
    leido_en: leidoEn,
    canal: cuenta.canal,
    cuenta_id: `act_${cuenta.id}`,
    cuenta_nombre: cuenta.nombre,
    campana_id: r.campaign_id || null,
    conjunto_id: r.adset_id || null,
    anuncio_id: r.ad_id || null,
    red: r.publisher_platform || null,
    posicion: r.platform_position || null,
    alcance_dia: entero(r.reach),
    impresiones: entero(r.impressions),
    gasto: decimal(r.spend, 2),
    clics_enlace: entero(r.inline_link_clicks),
    thruplay: entero(primera(r.video_thruplay_watched_actions)),
    views_2s: entero(primera(r.video_continuous_2_sec_watched_actions)),
    tiempo_medio_video: decimal(primera(r.video_avg_time_watched_actions), 2),
    visitas_landing: entero(accion(r.actions, 'landing_page_view')),
    guardados: entero(accion(r.actions, 'onsite_conversion.post_save')),
  };
}

// Lee un día de una cuenta. Si Meta dice "demasiadas filas", lo parte por campaña.
async function leerDia(cli, cuenta, dia) {
  const ruta = `/act_${cuenta.id}/insights`;
  const base = { level: 'ad', fields: CAMPOS, breakdowns: DESGLOSE, time_range: { since: dia, until: dia } };
  try {
    return await cli.todas(ruta, { ...base, filtering: CON_IMPRESIONES }, cuenta.id);
  } catch (err) {
    if (!esDemasiadasFilas(err)) throw err;
    const camps = await cli.todas(ruta, { level: 'campaign', fields: 'campaign_id', time_range: base.time_range, filtering: CON_IMPRESIONES }, cuenta.id);
    const out = [];
    for (const c of camps) {
      // eslint-disable-next-line no-await-in-loop
      out.push(...await cli.todas(ruta, { ...base, filtering: [...CON_IMPRESIONES, { field: 'campaign.id', operator: 'IN', value: [c.campaign_id] }] }, cuenta.id));
    }
    return out;
  }
}

function nuevoProgreso() { return { filas: [], diasLeidos: [], intentados: new Set(), faltantes: [] }; }

// Devuelve { filas, diasLeidos, faltantes }. Solo los días leídos completos se reemplazan en BigQuery:
// un día que falló conserva lo que ya estaba guardado.
// RETOMABLE: si la cuenta se pausa por cupo, lo leído queda en `progreso` y se sigue desde el día que faltaba.
async function leerMetricasCuenta(cli, cuenta, dias, leidoEn, progreso = nuevoProgreso()) {
  for (const dia of dias) {
    if (progreso.intentados.has(dia)) continue;
    try {
      // eslint-disable-next-line no-await-in-loop
      const rs = await leerDia(cli, cuenta, dia);
      rs.forEach((r) => progreso.filas.push(fila(r, cuenta, leidoEn)));
      progreso.diasLeidos.push(dia);
    } catch (err) {
      if (esCorte(err)) throw err;
      progreso.faltantes.push({ nivel: 'dia', clave: dia, motivo: String(err.message).slice(0, 200) });
    }
    progreso.intentados.add(dia);
  }
  return { filas: progreso.filas, diasLeidos: progreso.diasLeidos, faltantes: progreso.faltantes };
}

module.exports = { leerMetricasCuenta, nuevoProgreso, CAMPOS };
