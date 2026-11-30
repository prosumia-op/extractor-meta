// Qué cuentas se leen y de qué canal son.
//
// Catálogo = las cuentas con gasto en Meta en los últimos 90 días según la copia de DataJunta Meta de cada canal
// (`automatizado.datajunta_meta_90d`, partida por Fecha: consulta barata). El canal de una cuenta es el de la
// DataJunta en la que aparece. Cliente, proyecto y activo = los de más gasto en esa cuenta.
//
// Cruce con Meta: por NOMBRE (ActivoLargo = nombre de la cuenta en Meta), porque DataJunta todavía no tiene el ID
// de la cuenta. Cuando JP sume ID_Cuenta (decisión 3 del pedido 160), se cambia a cruce por ID.
// Las cuentas del catálogo que el token no ve quedan como "sin_acceso" (no se inventa el dato).

const CANALES = ['Oficial', 'Informativo'];

function sqlCuentas(tabla) {
  return `SELECT ActivoLargo AS activo_largo, Activo AS activo, Cliente AS cliente, Proyecto AS proyecto, SUM(Gasto) AS gasto
FROM ${tabla}
WHERE Fecha >= DATE_SUB(CURRENT_DATE('America/Argentina/Buenos_Aires'), INTERVAL @dias DAY) AND Plataforma = 'META' AND Gasto > 0
GROUP BY 1, 2, 3, 4`;
}
function sqlComunicaciones(tabla) {
  return `SELECT Codigo_Contenido AS codigo, ARRAY_AGG(Comunicacion ORDER BY Gasto DESC LIMIT 1)[OFFSET(0)] AS comunicacion
FROM ${tabla}
WHERE Fecha >= DATE_SUB(CURRENT_DATE('America/Argentina/Buenos_Aires'), INTERVAL @dias DAY) AND Plataforma = 'META'
  AND Codigo_Contenido IS NOT NULL AND Comunicacion IS NOT NULL
GROUP BY 1`;
}

const normal = (s) => String(s || '').trim().replace(/\s+/g, ' ').toLowerCase();

// filasCatalogo: [{activo_largo, activo, cliente, proyecto, gasto}] de un canal → Map(nombre normalizado → datos de la cuenta)
function resumirCatalogo(filasCatalogo, canal) {
  const porCuenta = new Map();
  filasCatalogo.forEach((f) => {
    const k = normal(f.activo_largo);
    if (!k) return;
    const g = Number(f.gasto || 0);
    const actual = porCuenta.get(k);
    if (!actual) porCuenta.set(k, { canal, nombre: f.activo_largo, activo: f.activo, cliente: f.cliente, proyecto: f.proyecto, gastoTop: g, gasto: g });
    else {
      actual.gasto += g;
      if (g > actual.gastoTop) Object.assign(actual, { activo: f.activo, cliente: f.cliente, proyecto: f.proyecto, gastoTop: g });
    }
  });
  return porCuenta;
}

// Cruza el catálogo con las cuentas que ve el token. Devuelve { cuentas, sinAcceso }.
function cruzar(catalogos, cuentasMeta, filtroIds = []) {
  const porNombre = new Map();
  cuentasMeta.forEach((c) => { const k = normal(c.name); if (!porNombre.has(k)) porNombre.set(k, []); porNombre.get(k).push(c); });
  const cuentas = [];
  const sinAcceso = [];
  catalogos.forEach((cat) => cat.forEach((d, k) => {
    const meta = porNombre.get(k) || [];
    if (meta.length !== 1) {
      sinAcceso.push({ ...d, motivo: meta.length ? `${meta.length} cuentas de Meta con el mismo nombre` : 'el token no ve una cuenta con ese nombre' });
      return;
    }
    const id = String(meta[0].account_id);
    if (filtroIds.length && !filtroIds.includes(id)) return;
    cuentas.push({ ...d, id });
  }));
  return { cuentas, sinAcceso: filtroIds.length ? [] : sinAcceso };
}

async function cargarCuentas({ bq, cli, cfg, log = console.log }) {
  const catalogos = [];
  const comunicaciones = new Map(); // `${canal}|${codigo}` → comunicacion
  for (const canal of CANALES) {
    const tabla = bq.tablaCompleta(canal, 'datajunta_meta_90d');
    // eslint-disable-next-line no-await-in-loop
    const c = await bq.consultar(canal, sqlCuentas(tabla), { dias: { tipo: 'INT64', valor: cfg.diasCatalogo } });
    // eslint-disable-next-line no-await-in-loop
    const m = await bq.consultar(canal, sqlComunicaciones(tabla), { dias: { tipo: 'INT64', valor: cfg.diasCatalogo } });
    log(`  catálogo ${canal}: ${c.filas.length} filas (${(c.bytes / 1e6).toFixed(0)} MB) · ${m.filas.length} contenidos con comunicación`);
    catalogos.push(resumirCatalogo(c.filas, canal));
    m.filas.forEach((f) => comunicaciones.set(`${canal}|${f.codigo}`, f.comunicacion));
  }
  const cuentasMeta = await cli.todas('/me/adaccounts', { fields: 'account_id,name', limit: 200 });
  const { cuentas, sinAcceso } = cruzar(catalogos, cuentasMeta, cfg.cuentasFiltro);
  log(`  cuentas: el token ve ${cuentasMeta.length} · a leer ${cuentas.length} · sin acceso ${sinAcceso.length}`);
  return { cuentas, sinAcceso, comunicacionDe: (canal) => (codigo) => comunicaciones.get(`${canal}|${codigo}`) || '' };
}

module.exports = { cargarCuentas, resumirCatalogo, cruzar, sqlCuentas, sqlComunicaciones, CANALES };
