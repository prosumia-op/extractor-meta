// Prueba de alcance por GRUPOS de anuncios (pedido 160). SOLO LECTURA: no crea ni cambia nada en Meta ni en BigQuery.
//
// Toma campañas, conjuntos y contenidos que tienen MÁS DE UN ANUNCIO y compara:
//   - el alcance del grupo que da Meta (una consulta propia del grupo)  -> lo que guarda la app;
//   - la suma del alcance de sus anuncios (si se sumara, mal)           -> solo para mostrar;
//   - el anuncio de más alcance                                         -> el grupo nunca puede dar menos.
// Las impresiones sí se suman: el grupo tiene que dar igual a la suma de sus anuncios.
//
// Contenido = los primeros 14 caracteres del nombre del CONJUNTO (igual que Codigo_Contenido en DataJunta).
// El alcance de un contenido se pide a Meta filtrando sus anuncios dentro de UNA cuenta.
// Si el mismo contenido corre en varias cuentas, queda una fila por cuenta y no se suman.
//
// Uso (PowerShell, con el token cargado; ver LEEME.md):
//   node prueba-alcance-grupos.js                              -> cuentas con "santa fe", del 1/11 a ayer
//   node prueba-alcance-grupos.js "santa fe" 2026-11-01 2026-11-29
//
// Deja prueba-alcance-grupos-<filtro>-<desde>_<hasta>.md en esta carpeta. El token nunca se imprime ni se guarda.

const fs = require('fs');
const path = require('path');

const BASE = 'https://graph.facebook.com/v24.0';
const TOKEN = process.env.META_TOKEN_EXTRACCION || process.env.PRUEBA_OFICIAL_TOKEN;

function hoyArgentina() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
}
function sumarDias(iso, dias) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}
const AYER = sumarDias(hoyArgentina(), -1);

const FILTRO = (process.argv[2] || 'santa fe').toLowerCase();
const DESDE = process.argv[3] || `${AYER.slice(0, 8)}01`;
const HASTA = process.argv[4] || AYER;
const MAX_CUENTAS = 4;
const GRUPOS_POR_TIPO = 5; // por cuenta: las 5 campañas, 5 conjuntos y 5 contenidos con más impresiones
const IDS_POR_FILTRO = 50;

function ocultar(t) { return TOKEN ? String(t).split(TOKEN).join('[TOKEN]') : String(t); }

async function get(urlOrRuta, params = {}) {
  const url = urlOrRuta.startsWith('http') ? new URL(urlOrRuta) : new URL(BASE + urlOrRuta);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, typeof v === 'object' ? JSON.stringify(v) : v);
  if (!url.searchParams.get('access_token')) url.searchParams.set('access_token', TOKEN);
  const r = await fetch(url);
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const e = j.error || {};
    throw new Error(ocultar(`código ${e.code || r.status}${e.error_subcode ? '/' + e.error_subcode : ''}: ${e.error_user_msg || e.message || 'sin detalle'}`));
  }
  return j;
}

async function todas(ruta, params) {
  const filas = [];
  let j = await get(ruta, params);
  filas.push(...(j.data || []));
  while (j.paging && j.paging.next) {
    j = await get(j.paging.next);
    filas.push(...(j.data || []));
  }
  return filas;
}

const n = (v) => Math.round(Number(v || 0));
const fmt = (v) => (v === null || v === undefined ? '—' : Number(v).toLocaleString('es-AR', { maximumFractionDigits: 2 }));
const limpio = (s) => String(s || '').replace(/\|/g, '/').slice(0, 60);
const codigoDeConjunto = (nombre) => { const c = String(nombre || '').trim().slice(0, 14); return /^[A-Z0-9]{14}$/.test(c) ? c : ''; };

// Agrupa los anuncios por una clave y deja los grupos con más de un anuncio, los de más impresiones primero.
function gruposDeVarios(anuncios, clave) {
  const g = new Map();
  anuncios.forEach((a) => { const k = clave(a); if (k) (g.get(k) || g.set(k, []).get(k)).push(a); });
  return [...g].filter(([, ads]) => ads.length > 1)
    .map(([k, ads]) => ({ k, ads, imp: ads.reduce((s, a) => s + n(a.impressions), 0) }))
    .sort((a, b) => b.imp - a.imp);
}

// Compara el alcance del grupo (de Meta) con sus anuncios. La suma es SOLO para mostrar; la app nunca la guarda.
function comparar(tipo, nombre, grupo, ads) {
  const sumaAlcance = ads.reduce((s, a) => s + n(a.reach), 0);
  const maxAlcance = Math.max(0, ...ads.map((a) => n(a.reach)));
  const sumaImp = ads.reduce((s, a) => s + n(a.impressions), 0);
  const alcance = n(grupo.reach);
  const imp = n(grupo.impressions);
  const ok = alcance >= maxAlcance && alcance <= sumaAlcance && Math.abs(imp - sumaImp) <= Math.max(5, sumaImp * 0.0001);
  return { tipo, nombre, nAds: ads.length, alcance, sumaAlcance, maxAlcance, imp, sumaImp, ok };
}

async function probarCuenta(c) {
  const ruta = `/act_${c.account_id}/insights`;
  const rango = { since: DESDE, until: HASTA };
  const campos = 'reach,impressions';

  // Anuncios del período, cada uno con su alcance propio.
  const anuncios = (await todas(ruta, {
    level: 'ad', fields: `ad_id,ad_name,adset_id,adset_name,campaign_id,campaign_name,${campos}`, time_range: rango, limit: 500,
  })).filter((a) => n(a.impressions) > 0);
  if (!anuncios.length) return { cuenta: c, sinDatos: true };

  const res = [];

  // Campañas con más de un anuncio: alcance de la campaña (nivel campaign).
  const camps = gruposDeVarios(anuncios, (a) => a.campaign_id).slice(0, GRUPOS_POR_TIPO);
  if (camps.length) {
    const filas = await todas(ruta, { level: 'campaign', fields: `campaign_id,${campos}`, time_range: rango, filtering: [{ field: 'campaign.id', operator: 'IN', value: camps.map((g) => g.k) }], limit: 100 });
    camps.forEach((g) => { const f = filas.find((x) => x.campaign_id === g.k); if (f) res.push(comparar('Campaña', g.ads[0].campaign_name, f, g.ads)); });
  }

  // Conjuntos con más de un anuncio: alcance del conjunto (nivel adset).
  const conjs = gruposDeVarios(anuncios, (a) => a.adset_id).slice(0, GRUPOS_POR_TIPO);
  if (conjs.length) {
    const filas = await todas(ruta, { level: 'adset', fields: `adset_id,${campos}`, time_range: rango, filtering: [{ field: 'adset.id', operator: 'IN', value: conjs.map((g) => g.k) }], limit: 100 });
    conjs.forEach((g) => { const f = filas.find((x) => x.adset_id === g.k); if (f) res.push(comparar('Conjunto', g.ads[0].adset_name, f, g.ads)); });
  }

  // Contenidos con más de un anuncio: alcance del grupo de anuncios como UNA pieza (nivel cuenta, filtrando sus ids).
  const conts = gruposDeVarios(anuncios, (a) => codigoDeConjunto(a.adset_name)).slice(0, GRUPOS_POR_TIPO);
  for (const g of conts) {
    const ids = g.ads.map((a) => a.ad_id);
    if (ids.length > IDS_POR_FILTRO) { res.push({ tipo: 'Contenido', nombre: g.k, nAds: ids.length, salteado: `más de ${IDS_POR_FILTRO} anuncios` }); continue; }
    // eslint-disable-next-line no-await-in-loop
    const [f] = await todas(ruta, { level: 'account', fields: campos, time_range: rango, filtering: [{ field: 'ad.id', operator: 'IN', value: ids }] });
    if (f) res.push(comparar('Contenido', g.k, f, g.ads));
  }

  return {
    cuenta: c,
    res,
    nAnuncios: anuncios.length,
    codigos: new Set(anuncios.map((a) => codigoDeConjunto(a.adset_name)).filter(Boolean)),
  };
}

async function main() {
  if (!TOKEN) { console.log('Falta el token: cargá META_TOKEN_EXTRACCION o PRUEBA_OFICIAL_TOKEN. Ver LEEME.md.'); process.exit(1); }
  console.log(`Prueba de alcance por grupos · cuentas con "${FILTRO}" · ${DESDE} a ${HASTA} · solo lectura\n`);

  const cuentas = await todas('/me/adaccounts', { fields: 'account_id,name', limit: 200 });
  const elegidas = cuentas.filter((c) => (c.name || '').toLowerCase().includes(FILTRO)).slice(0, MAX_CUENTAS);
  console.log(`Cuentas visibles: ${cuentas.length} · con "${FILTRO}" (máx. ${MAX_CUENTAS}): ${elegidas.length}`);

  const md = [
    `# Prueba de alcance por grupos · "${FILTRO}" · ${DESDE} a ${HASTA}`,
    `Solo lectura · ${new Date().toLocaleString('es-AR')} · pedido 160`,
    '',
    'Grupos con más de un anuncio. **Alcance del grupo** = lo que da Meta para el grupo, que es lo que guarda la app. **Suma de anuncios** = lo que daría si se sumara (mal), solo para comparar. OK = el grupo está entre el anuncio más alto y la suma, y las impresiones cierran.',
    '',
  ];
  let revisar = 0;
  let grupos = 0;
  const codigosPorCuenta = [];

  for (const c of elegidas) {
    try {
      const r = await probarCuenta(c);
      if (r.sinDatos) { console.log(`SIN DATOS | ${c.name}`); md.push(`## ${c.name} (${c.account_id})`, 'Sin impresiones en el período.', ''); continue; }
      codigosPorCuenta.push({ cuenta: c.name, codigos: r.codigos });
      const malos = r.res.filter((x) => !x.salteado && !x.ok).length;
      revisar += malos;
      grupos += r.res.filter((x) => !x.salteado).length;
      console.log(`${malos ? 'REVISAR' : 'OK     '} | ${c.name} | ${r.nAnuncios} anuncios · ${r.res.length} grupos probados`);
      md.push(
        `## ${c.name} (${c.account_id})`,
        `${r.nAnuncios} anuncios con impresiones.`,
        '',
        '| Grupo | Anuncios | Alcance del grupo (app) | Suma de anuncios (mal) · anuncio más alto | Control |',
        '|---|---|---|---|---|',
        ...r.res.map((x) => (x.salteado
          ? `| ${x.tipo}: ${limpio(x.nombre)} | ${x.nAds} | — | — | Salteado (${x.salteado}) |`
          : `| ${x.tipo}: ${limpio(x.nombre)} | ${x.nAds} | **${fmt(x.alcance)}** | ${fmt(x.sumaAlcance)} (×${fmt(x.sumaAlcance / x.alcance)}) · ${fmt(x.maxAlcance)} | ${x.ok ? 'OK' : `REVISAR (imp. ${fmt(x.imp)} vs ${fmt(x.sumaImp)})`} |`)),
        r.res.length ? '' : '_No hay campañas, conjuntos ni contenidos con más de un anuncio._',
        '',
      );
    } catch (e) {
      revisar += 1;
      console.log(`ERROR  | ${c.name} | ${e.message}`);
      md.push(`## ${c.name} (${c.account_id})`, `**Error:** ${e.message}`, '');
    }
  }

  // Contenidos que corren en más de una cuenta: quedan por cuenta, nunca sumados.
  const enVarias = new Map();
  codigosPorCuenta.forEach(({ cuenta, codigos }) => codigos.forEach((k) => (enVarias.get(k) || enVarias.set(k, []).get(k)).push(cuenta)));
  const repetidos = [...enVarias].filter(([, cs]) => cs.length > 1);
  md.push('## Contenidos en más de una cuenta',
    repetidos.length
      ? `${repetidos.length} contenido(s). La app guarda una fila por cuenta y no los suma: ${repetidos.slice(0, 10).map(([k, cs]) => `${k} (${cs.length} cuentas)`).join(', ')}.`
      : 'Ninguno en estas cuentas.', '');

  md.splice(5, 0, `**Resultado: ${grupos} grupos probados · ${revisar ? `${revisar} para revisar` : 'todos OK'}.**`, '');
  const archivo = path.join(__dirname, `prueba-alcance-grupos-${FILTRO.replace(/\W+/g, '-')}-${DESDE}_${HASTA}.md`);
  fs.writeFileSync(archivo, md.join('\n'), 'utf8');
  console.log(`\n${grupos} grupos · ${revisar ? `${revisar} para revisar` : 'todos OK'} · guardado en ${archivo}`);
}

main().catch((e) => { console.log('ERROR general: ' + ocultar(e.message)); process.exit(1); });
