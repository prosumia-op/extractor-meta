// Cliente de LECTURA de Meta. Solo hace GET: no tiene forma de crear, cambiar ni borrar nada.
//
// Cupos de Meta (visto el 30/11: la app está en nivel development_access, con cupo chico POR CUENTA):
// - Uso de UNA cuenta (x-business-use-case-usage, x-ad-account-usage, acc_id_util_pct de insights) llega a
//   `usoMaxPct`, Meta pide esperar, o llega un error de cupo de cuenta (80000–80004) → se PAUSA ESA CUENTA
//   (`PausaCuenta`) hasta que baje el contador. Las demás cuentas siguen.
// - Uso de la APP entera (x-app-usage, app_id_util_pct de insights) llega a `usoMaxPct`, o llega un error de
//   límite de app o usuario (4, 17, 32, 613) o de token (190) → se FRENA TODO por hoy (`FrenoDelDia`).
// - Sin reintentos en loop. Espacia las llamadas a una misma cuenta (`espacioMs`).
// - El token nunca se imprime: todo mensaje de error pasa por `ocultar`.

const CODIGOS_FRENO = new Set([4, 17, 32, 613, 190]);
const esCodigoPausa = (c) => Number(c) >= 80000 && Number(c) <= 80014;
const SUBCODIGO_DEMASIADAS_FILAS = 1487534;

class FrenoDelDia extends Error {
  constructor(motivo) { super(`Lectura frenada por hoy: ${motivo}`); this.motivo = motivo; this.frenoDelDia = true; }
}
class PausaCuenta extends Error {
  constructor(clave, hasta, motivo) {
    super(`Cuenta en pausa hasta ${new Date(hasta).toISOString().slice(11, 16)} UTC: ${motivo}`);
    this.clave = clave; this.hasta = hasta; this.motivo = motivo; this.pausaCuenta = true;
  }
}
class ErrorMeta extends Error {
  constructor(mensaje, metaError) { super(mensaje); this.metaError = metaError || null; }
}
const esDemasiadasFilas = (err) => !!(err && !err.frenoDelDia && !err.pausaCuenta && err.metaError && Number(err.metaError.error_subcode) === SUBCODIGO_DEMASIADAS_FILAS);
// Errores que cortan lo que se está leyendo de la cuenta (no se anotan como "faltante" y se sigue).
const esCorte = (err) => !!(err && (err.frenoDelDia || err.pausaCuenta));

function parsearJson(v) { if (!v) return null; try { return JSON.parse(v); } catch (e) { return null; } }

// Uso informado por Meta, separado en APP y CUENTA.
// { app: {pct, cual}, cuenta: {pct, cual, esperaMin}, tier }
function leerUso(headers) {
  const get = (n) => (headers && typeof headers.get === 'function' ? headers.get(n) : (headers || {})[n]);
  const app = { pct: 0, cual: '' };
  const cuenta = { pct: 0, cual: '', esperaMin: 0 };
  let tier = '';
  const anotar = (dest, v, nombre) => { const n = Number(v); if (Number.isFinite(n) && n > dest.pct) { dest.pct = n; dest.cual = nombre; } };

  const au = parsearJson(get('x-app-usage'));
  if (au) ['call_count', 'total_cputime', 'total_time'].forEach((k) => anotar(app, au[k], `app.${k}`));
  const cu = parsearJson(get('x-ad-account-usage'));
  // reset_time_duration viene siempre (es cuándo se reinicia el contador): no es un pedido de espera.
  if (cu) { anotar(cuenta, cu.acc_id_util_pct, 'cuenta.acc_id_util_pct'); tier = cu.ads_api_access_tier || tier; }
  const ins = parsearJson(get('x-fb-ads-insights-throttle'));
  if (ins) { anotar(app, ins.app_id_util_pct, 'insights.app_id_util_pct'); anotar(cuenta, ins.acc_id_util_pct, 'insights.acc_id_util_pct'); tier = ins.ads_api_access_tier || tier; }
  const buc = parsearJson(get('x-business-use-case-usage'));
  if (buc && typeof buc === 'object') {
    Object.values(buc).forEach((lista) => (Array.isArray(lista) ? lista : []).forEach((u) => {
      ['call_count', 'total_cputime', 'total_time'].forEach((k) => anotar(cuenta, u[k], `negocio.${u.type || '?'}.${k}`));
      cuenta.esperaMin = Math.max(cuenta.esperaMin, Number(u.estimated_time_to_regain_access || 0));
    }));
  }
  return { app, cuenta, tier, maxPct: Math.max(app.pct, cuenta.pct) };
}

function crearCliente({ token, version = 'v24.0', usoMaxPct = 50, espacioMs = 3000, pausaMin = 15, fetchImpl, dormir, ahora } = {}) {
  if (!token) throw new Error('Falta META_TOKEN_EXTRACCION.');
  const base = `https://graph.facebook.com/${version}`;
  const f = fetchImpl || globalThis.fetch;
  const esperar = dormir || ((ms) => new Promise((r) => setTimeout(r, ms)));
  const reloj = ahora || (() => Date.now());
  const ultimaPorCuenta = new Map();
  const pausas = new Map(); // clave -> { hasta, motivo }
  const stats = { llamadas: 0, usoMaxPct: 0, usoCual: '', tier: '', pausas: 0 };
  let frenado = null;

  const ocultar = (t) => String(t).split(token).join('[TOKEN]');

  function pausar(clave, esperaMin, motivo) {
    const hasta = reloj() + Math.max(Number(esperaMin) || 0, pausaMin) * 60000;
    pausas.set(clave, { hasta, motivo });
    stats.pausas += 1;
  }
  function pausaDe(clave) {
    const p = clave && pausas.get(clave);
    if (!p) return null;
    if (p.hasta <= reloj()) { pausas.delete(clave); return null; }
    return p;
  }

  async function espaciar(clave) {
    if (!clave || !espacioMs) return;
    const ultima = ultimaPorCuenta.get(clave) || 0;
    const falta = ultima + espacioMs - Date.now();
    if (falta > 0) await esperar(falta);
    ultimaPorCuenta.set(clave, Date.now());
  }

  // GET a una ruta (o a una URL `paging.next`). `clave` = id de la cuenta (para espaciar y pausar).
  async function get(rutaOUrl, params = {}, clave = '') {
    if (frenado) throw frenado;
    const p = pausaDe(clave);
    if (p) throw new PausaCuenta(clave, p.hasta, p.motivo);
    await espaciar(clave);
    const url = rutaOUrl.startsWith('http') ? new URL(rutaOUrl) : new URL(base + rutaOUrl);
    if (url.origin !== 'https://graph.facebook.com') throw new Error('URL fuera de Meta: no se llama.');
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
    url.searchParams.set('access_token', token);
    stats.llamadas += 1;
    let r;
    try {
      r = await f(url, { method: 'GET', redirect: 'error' }); // sin redirecciones: el token nunca sale de graph.facebook.com
    } catch (e) {
      throw new ErrorMeta(ocultar(`sin respuesta de Meta: ${e.message}`));
    }
    const uso = leerUso(r.headers);
    if (uso.maxPct >= stats.usoMaxPct) { stats.usoMaxPct = uso.maxPct; stats.usoCual = uso.app.pct >= uso.cuenta.pct ? uso.app.cual : uso.cuenta.cual; }
    if (uso.tier) stats.tier = uso.tier;
    const nivel = uso.tier ? ` (nivel ${uso.tier})` : '';
    const j = await r.json().catch(() => ({}));
    if (!r.ok || j.error) {
      const e = j.error || {};
      const msg = ocultar(`código ${e.code || r.status}${e.error_subcode ? '/' + e.error_subcode : ''}: ${e.error_user_msg || e.message || 'sin detalle'}`);
      if (CODIGOS_FRENO.has(Number(e.code))) { frenado = new FrenoDelDia(msg); throw frenado; }
      if (clave && esCodigoPausa(e.code)) { pausar(clave, uso.cuenta.esperaMin, `cupo de la cuenta: ${msg}`); const q = pausas.get(clave); throw new PausaCuenta(clave, q.hasta, q.motivo); }
      throw new ErrorMeta(msg, e);
    }
    // La respuesta sirve; lo que decida el uso vale para la PRÓXIMA llamada.
    if (uso.app.pct >= usoMaxPct) frenado = new FrenoDelDia(`uso de la app ${uso.app.pct} % en ${uso.app.cual}${nivel} (tope ${usoMaxPct} %)`);
    else if (clave && (uso.cuenta.pct >= usoMaxPct || uso.cuenta.esperaMin > 0)) {
      pausar(clave, uso.cuenta.esperaMin, uso.cuenta.esperaMin > 0 && uso.cuenta.pct < usoMaxPct
        ? `Meta pide esperar ${Math.ceil(uso.cuenta.esperaMin)} min`
        : `uso de la cuenta ${uso.cuenta.pct} % en ${uso.cuenta.cual}${nivel} (tope ${usoMaxPct} %)`);
    }
    return j;
  }

  // Todas las páginas de una lista.
  async function todas(ruta, params = {}, clave = '') {
    const filas = [];
    let j = await get(ruta, { limit: 500, ...params }, clave);
    filas.push(...(j.data || []));
    while (j.paging && j.paging.next) {
      // eslint-disable-next-line no-await-in-loop
      j = await get(j.paging.next, {}, clave);
      filas.push(...(j.data || []));
    }
    return filas;
  }

  // Fecha de vencimiento del token (YYYY-MM-DD) o null si no vence / no se pudo leer.
  async function vencimientoToken() {
    const j = await get('/debug_token', { input_token: token });
    const d = j && j.data;
    if (!d) return null;
    if (d.is_valid === false) throw new FrenoDelDia('el token no es válido');
    // Lo que venza primero: el token (expires_at; 0 = no vence) o el acceso a datos (data_access_expires_at).
    const fechas = [d.expires_at, d.data_access_expires_at].map(Number).filter((t) => Number.isFinite(t) && t > 0);
    return fechas.length ? new Date(Math.min(...fechas) * 1000).toISOString().slice(0, 10) : null;
  }

  // Día nuevo: se suelta el freno y las pausas del día anterior (si el problema sigue, Meta lo vuelve a decir).
  function nuevoDia() { frenado = null; pausas.clear(); }

  return { get, todas, vencimientoToken, stats, ocultar, frenado: () => frenado, pausaDe, nuevoDia };
}

module.exports = { crearCliente, leerUso, FrenoDelDia, PausaCuenta, ErrorMeta, esDemasiadasFilas, esCorte, SUBCODIGO_DEMASIADAS_FILAS };
