// Prueba de alcance (pedido 160). SOLO LECTURA: no crea ni cambia nada en Meta ni en BigQuery.
//
// Qué comprueba, cuenta por cuenta:
//   1. El alcance que guardaría la app es el que DA META para ese nivel y ese período (una consulta propia).
//   2. Ese alcance NO es la suma de los días, ni de las campañas, ni de Facebook + Instagram.
//      Las sumas se muestran solo para comparar, marcadas "si se sumara (mal)". La app nunca las guarda.
//   3. Las impresiones sí cierran: total = suma por día = suma por campaña = suma por red.
//      Así se confirma que las consultas leen los mismos datos.
//   4. La frecuencia de Meta es igual a impresiones / alcance.
//
// Uso (PowerShell, con el token cargado en la variable; ver LEEME.md):
//   node prueba-alcance.js                              -> cuentas con "santa fe", del 1/11 a ayer
//   node prueba-alcance.js "santa fe" 2026-11-01 2026-11-29
//
// Deja prueba-alcance-<filtro>-<desde>_<hasta>.md en esta carpeta. El token nunca se imprime ni se guarda.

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
// Suma SOLO para mostrar la diferencia en el informe. La app nunca suma alcance.
const sumaSoloParaComparar = (filas, campo) => filas.reduce((s, f) => s + n(f[campo]), 0);

async function probarCuenta(c) {
  const ruta = `/act_${c.account_id}/insights`;
  const rango = { since: DESDE, until: HASTA };
  const campos = 'reach,impressions,frequency,spend';

  // 1) Lo que guardaría la app: nivel cuenta, período completo, una consulta propia.
  const [total] = await todas(ruta, { level: 'account', fields: campos, time_range: rango });
  if (!total || !n(total.impressions)) return { cuenta: c, sinDatos: true };

  // 2) Por día (nivel cuenta, time_increment=1): cada día con su alcance propio.
  const dias = await todas(ruta, { level: 'account', fields: campos, time_range: rango, time_increment: 1, limit: 100 });

  // 3) Por campaña, mismo período.
  const campanas = await todas(ruta, { level: 'campaign', fields: `campaign_id,campaign_name,${campos}`, time_range: rango, limit: 500 });

  // 4) Por red (Facebook / Instagram / otras), mismo período.
  const redes = await todas(ruta, { level: 'account', fields: campos, time_range: rango, breakdowns: 'publisher_platform', limit: 50 });

  // 5) Una campaña al azar (la de más gasto): su alcance del período contra la suma de sus días.
  const top = [...campanas].sort((a, b) => Number(b.spend || 0) - Number(a.spend || 0))[0];
  let topDias = [];
  if (top) topDias = await todas(ruta, { level: 'campaign', fields: campos, time_range: rango, time_increment: 1, filtering: [{ field: 'campaign.id', operator: 'IN', value: [top.campaign_id] }], limit: 100 });

  const alcance = n(total.reach);
  const imp = n(total.impressions);
  const frecMeta = Number(total.frequency);
  return {
    cuenta: c,
    alcance,
    imp,
    frecMeta,
    frecCalc: alcance ? imp / alcance : null,
    nDias: dias.length,
    alcanceSumaDias: sumaSoloParaComparar(dias, 'reach'),
    alcanceMaxDia: Math.max(0, ...dias.map((d) => n(d.reach))),
    impDias: sumaSoloParaComparar(dias, 'impressions'),
    nCamp: campanas.length,
    alcanceSumaCamp: sumaSoloParaComparar(campanas, 'reach'),
    alcanceMaxCamp: Math.max(0, ...campanas.map((d) => n(d.reach))),
    impCamp: sumaSoloParaComparar(campanas, 'impressions'),
    redes: redes.map((r) => ({ red: r.publisher_platform, alcance: n(r.reach), imp: n(r.impressions) })),
    alcanceSumaRedes: sumaSoloParaComparar(redes, 'reach'),
    impRedes: sumaSoloParaComparar(redes, 'impressions'),
    top: top ? { nombre: top.campaign_name, alcance: n(top.reach), sumaDias: sumaSoloParaComparar(topDias, 'reach'), nDias: topDias.length } : null,
  };
}

function veredictos(r) {
  const ok = (b) => (b ? 'OK' : 'REVISAR');
  return [
    ['Alcance del período ≤ suma de los días', ok(r.alcance <= r.alcanceSumaDias)],
    ['Alcance del período ≥ el día más alto', ok(r.alcance >= r.alcanceMaxDia)],
    ['Alcance de la cuenta ≤ suma de campañas', ok(r.alcance <= r.alcanceSumaCamp)],
    ['Alcance de la cuenta ≥ la campaña más grande', ok(r.alcance >= r.alcanceMaxCamp)],
    ['Alcance total ≤ Facebook + Instagram', ok(r.alcance <= r.alcanceSumaRedes)],
    ['Impresiones: total = días = campañas = redes', ok(r.imp === r.impDias && r.imp === r.impCamp && r.imp === r.impRedes)],
    ['Frecuencia de Meta = impresiones / alcance', ok(r.frecCalc !== null && Math.abs(r.frecMeta - r.frecCalc) < 0.01)],
  ];
}

async function main() {
  if (!TOKEN) { console.log('Falta el token: cargá META_TOKEN_EXTRACCION o PRUEBA_OFICIAL_TOKEN. Ver LEEME.md.'); process.exit(1); }
  console.log(`Prueba de alcance · cuentas con "${FILTRO}" · ${DESDE} a ${HASTA} · solo lectura\n`);

  const cuentas = await todas('/me/adaccounts', { fields: 'account_id,name', limit: 200 });
  const elegidas = cuentas.filter((c) => (c.name || '').toLowerCase().includes(FILTRO)).slice(0, MAX_CUENTAS);
  console.log(`Cuentas visibles: ${cuentas.length} · con "${FILTRO}" (máx. ${MAX_CUENTAS}): ${elegidas.length}`);

  const md = [
    `# Prueba de alcance · "${FILTRO}" · ${DESDE} a ${HASTA}`,
    `Solo lectura · ${new Date().toLocaleString('es-AR')} · pedido 160`,
    '',
    'Regla: el alcance que guarda la app es **el que da Meta para ese nivel y ese período**. Las filas "si se sumara (mal)" están solo para mostrar cuánto se inflaría. La app nunca las calcula ni las guarda.',
    '',
  ];
  let revisar = 0;

  for (const c of elegidas) {
    try {
      const r = await probarCuenta(c);
      if (r.sinDatos) {
        console.log(`SIN DATOS | ${c.name}`);
        md.push(`## ${c.name} (${c.account_id})`, 'Sin impresiones en el período.', '');
        continue;
      }
      const v = veredictos(r);
      revisar += v.filter(([, x]) => x !== 'OK').length;
      console.log(`${v.every(([, x]) => x === 'OK') ? 'OK     ' : 'REVISAR'} | ${c.name} | alcance ${fmt(r.alcance)} · si se sumaran los días ${fmt(r.alcanceSumaDias)}`);

      md.push(
        `## ${c.name} (${c.account_id})`,
        '',
        '| Qué | Alcance | Impresiones | Nota |',
        '|---|---|---|---|',
        `| **Cuenta, período completo (lo que guarda la app)** | **${fmt(r.alcance)}** | ${fmt(r.imp)} | Frecuencia Meta ${fmt(r.frecMeta)} · calculada ${fmt(r.frecCalc)} |`,
        `| Si se sumaran los ${r.nDias} días (mal) | ${fmt(r.alcanceSumaDias)} | ${fmt(r.impDias)} | Se inflaría ×${fmt(r.alcanceSumaDias / r.alcance)} |`,
        `| Si se sumaran las ${r.nCamp} campañas (mal) | ${fmt(r.alcanceSumaCamp)} | ${fmt(r.impCamp)} | Se inflaría ×${fmt(r.alcanceSumaCamp / r.alcance)} |`,
        `| Si se sumaran las redes (mal) | ${fmt(r.alcanceSumaRedes)} | ${fmt(r.impRedes)} | ${r.redes.map((x) => `${x.red}: ${fmt(x.alcance)}`).join(' · ')} |`,
        r.top ? `| Campaña de más gasto: período vs. suma de sus ${r.top.nDias} días | ${fmt(r.top.alcance)} vs. ${fmt(r.top.sumaDias)} | — | ${r.top.nombre.replace(/\|/g, '/')} |` : '',
        '',
        '| Control | Resultado |',
        '|---|---|',
        ...v.map(([a, b]) => `| ${a} | ${b} |`),
        '',
      );
    } catch (e) {
      revisar += 1;
      console.log(`ERROR  | ${c.name} | ${e.message}`);
      md.push(`## ${c.name} (${c.account_id})`, `**Error:** ${e.message}`, '');
    }
  }

  md.splice(5, 0, `**Resultado: ${revisar ? `${revisar} control(es) para revisar` : 'todo OK'}.**`, '');
  const archivo = path.join(__dirname, `prueba-alcance-${FILTRO.replace(/\W+/g, '-')}-${DESDE}_${HASTA}.md`);
  fs.writeFileSync(archivo, md.filter((l) => l !== null).join('\n'), 'utf8');
  console.log(`\n${revisar ? `${revisar} control(es) para revisar` : 'Todo OK'} · guardado en ${archivo}`);
}

main().catch((e) => { console.log('ERROR general: ' + ocultar(e.message)); process.exit(1); });
