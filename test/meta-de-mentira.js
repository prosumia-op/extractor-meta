// Meta de mentira para las pruebas. Cada consulta de insights devuelve un alcance DISTINTO según qué se pidió,
// así una prueba puede comprobar que cada fila trae el número de SU consulta y nunca una suma.
const TOKEN = 'TOKEN-DE-PRUEBA-123';

const ADS = [
  { ad_id: 'a1', ad_name: 'Pieza 1', adset_id: 's1', adset_name: 'GSFOFIBOB00001 - Rosario', campaign_id: 'c1', campaign_name: 'Obras', spend: '100' },
  { ad_id: 'a2', ad_name: 'Pieza 2', adset_id: 's1', adset_name: 'GSFOFIBOB00001 - Rosario', campaign_id: 'c1', campaign_name: 'Obras', spend: '50' },
  { ad_id: 'a3', ad_name: 'Pieza 3', adset_id: 's2', adset_name: 'GSFOFIBOB00002 - Santa Fe', campaign_id: 'c1', campaign_name: 'Obras', spend: '10' },
];

// Alcance "de Meta" según el pedido: no coincide nunca con la suma de otros.
function alcanceDe(q) {
  const lvl = q.level;
  const ids = q.filtering ? (JSON.parse(q.filtering).find((f) => f.operator === 'IN') || {}).value || [] : [];
  if (lvl === 'account' && ids.length) return 777 + ids.length; // grupo de anuncios (contenido / comunicación)
  return { account: 1000, campaign: 900, adset: 600, ad: 400 }[lvl] || 1;
}

function respuesta(data, { headers = {}, status = 200 } = {}) {
  return { ok: status < 400, status, headers: { get: (k) => headers[k] }, json: async () => data };
}

function crearFetch({ fallarDia, error, headers, cupoEnLlamada } = {}) {
  const llamadas = [];
  let nInsights = 0;
  const fetchImpl = async (url) => {
    const u = new URL(url);
    const q = Object.fromEntries(u.searchParams);
    llamadas.push({ path: u.pathname, q });
    if (error) return respuesta({ error }, { status: 400, headers });
    const h = headers || {};
    if (u.pathname.endsWith('/debug_token')) return respuesta({ data: { is_valid: true, expires_at: Date.parse('2026-12-20T00:00:00Z') / 1000, data_access_expires_at: Date.parse('2027-02-01T00:00:00Z') / 1000 } }, { headers: h });
    if (u.pathname.endsWith('/me/adaccounts')) return respuesta({ data: [{ account_id: '111', name: 'GSFOFI Gobierno Santa Fe (SMC)' }, { account_id: '222', name: 'Otra cuenta' }] }, { headers: h });
    if (/\/act_\d+$/.test(u.pathname)) return respuesta({ account_status: 1, disable_reason: 0 }, { headers: h });
    if (u.pathname.endsWith('/ads')) {
      return respuesta({ data: [{ id: 'a1', name: 'Pieza 1', effective_status: 'ACTIVE', configured_status: 'ACTIVE', campaign: { id: 'c1', name: 'Obras', effective_status: 'ACTIVE' }, adset: { id: 's1', name: 'GSFOFIBOB00001 - Rosario', effective_status: 'ACTIVE', daily_budget: '150000', optimization_goal: 'REACH' } }] }, { headers: h });
    }
    if (u.pathname.match(/\/v[\d.]+\/$/)) { // ?ids=
      const out = {};
      q.ids.split(',').forEach((id) => { out[id] = { id, name: `Pieza ${id}`, effective_status: 'PAUSED', ad_review_feedback: id === 'a2' ? { global: { X: 'rechazado' } } : {}, campaign: { id: 'c1', effective_status: 'ACTIVE' }, adset: { id: 's1', effective_status: 'ACTIVE' } }; });
      return respuesta(out, { headers: h });
    }
    if (u.pathname.endsWith('/insights')) {
      nInsights += 1;
      if (cupoEnLlamada && nInsights === cupoEnLlamada) return respuesta({ error: { code: 80000, message: 'cupo de la cuenta' } }, { status: 400, headers: { 'x-business-use-case-usage': JSON.stringify({ 111: [{ type: 'ads_insights', total_time: 100, estimated_time_to_regain_access: 5 }] }) } });
      const fields = q.fields || '';
      // listas de ids (anuncios con gasto)
      if (fields.startsWith('ad_id,ad_name') && !fields.includes('reach')) return respuesta({ data: ADS }, { headers: h });
      if (fields === 'ad_id') return respuesta({ data: ADS.map((a) => ({ ad_id: a.ad_id })) }, { headers: h });
      if (fields.includes('quality_ranking')) return respuesta({ data: [{ ad_id: 'a1', quality_ranking: 'ABOVE_AVERAGE', engagement_rate_ranking: 'UNKNOWN' }] }, { headers: h });
      // métricas por día
      if (fields.includes('video_thruplay_watched_actions')) {
        const dia = JSON.parse(q.time_range).since;
        if (fallarDia === dia) return respuesta({ error: { code: 100, message: 'falla de prueba' } }, { status: 400, headers: h });
        return respuesta({ data: [{ date_start: dia, account_id: '111', campaign_id: 'c1', adset_id: 's1', ad_id: 'a1', publisher_platform: 'facebook', platform_position: 'feed', impressions: '1000', spend: '12.5', reach: '800', inline_link_clicks: '7', actions: [{ action_type: 'landing_page_view', value: '5' }, { action_type: 'onsite_conversion.post_save', value: '2' }], video_thruplay_watched_actions: [{ action_type: 'video_view', value: '30' }], video_continuous_2_sec_watched_actions: [{ action_type: 'video_view', value: '90' }], video_avg_time_watched_actions: [{ action_type: 'video_view', value: '4.25' }] }] }, { headers: h });
      }
      // alcance
      const base = alcanceDe(q);
      const idsDe = (lvl) => ({ campaign: ['c1'], adset: ['s1', 's2'], ad: ['a1', 'a2', 'a3'], account: [null] }[lvl]);
      const filas = [];
      const redes = q.breakdowns === 'publisher_platform' ? [['facebook', 0.55], ['instagram', 0.6]] : [[null, 1]];
      const rangos = q.time_ranges ? JSON.parse(q.time_ranges) : null;
      const dias = q.time_increment ? (() => { const r = JSON.parse(q.time_range); const out = []; for (let d = r.since; d <= r.until; d = new Date(Date.parse(`${d}T12:00:00Z`) + 864e5).toISOString().slice(0, 10)) out.push({ since: d, until: d }); return out; })() : null;
      const filtroIds = q.filtering ? (JSON.parse(q.filtering).find((f) => f.operator === 'IN') || {}).value : null;
      const ids = q.level === 'account' ? [null] : (filtroIds || idsDe(q.level));
      (rangos || dias || [JSON.parse(q.time_range)]).forEach((rg, iRango) => ids.forEach((id) => redes.forEach(([red, k]) => {
        const reach = Math.round(base * k) + iRango; // distinto por período/día y por red
        const f = { date_start: rg.since, date_stop: rg.until, reach: String(reach), impressions: String(reach * 3), frequency: '3', spend: '10' };
        if (red) f.publisher_platform = red;
        if (q.level === 'campaign') Object.assign(f, { campaign_id: id, campaign_name: 'Obras' });
        if (q.level === 'adset') Object.assign(f, { campaign_id: 'c1', adset_id: id, adset_name: id === 's1' ? 'GSFOFIBOB00001 - Rosario' : 'GSFOFIBOB00002 - Santa Fe' });
        if (q.level === 'ad') { const a = ADS.find((x) => x.ad_id === id); Object.assign(f, { campaign_id: 'c1', adset_id: a.adset_id, adset_name: a.adset_name, ad_id: id, ad_name: a.ad_name }); }
        filas.push(f);
      })));
      return respuesta({ data: filas }, { headers: h });
    }
    return respuesta({ error: { code: 100, message: `ruta no prevista ${u.pathname}` } }, { status: 400 });
  };
  return { fetchImpl, llamadas };
}

module.exports = { crearFetch, TOKEN, ADS, alcanceDe };
