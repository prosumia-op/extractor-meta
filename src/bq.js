// BigQuery: lectura (catálogo, control) y escritura de las tablas del extractor.
//
// - Cada canal escribe en el dataset `automatizado` de SU proyecto (BigQuery no cruza regiones):
//     Oficial → prsm-bq-media (us-central1) · Informativo → bq-project-450514 (US).
// - Los jobs se lanzan siempre desde prsm-bq-media, con la ubicación del dataset.
// - Toda consulta de lectura pasa antes por un dry run y no corre si pasa `maxBytesConsulta`.
// - EN SECO (por defecto, sin ESCRIBIR_BQ=1): las lecturas van a BigQuery, pero las escrituras
//   quedan como archivos .ndjson en `salida/` y no se toca ninguna tabla.

const fs = require('fs');
const path = require('path');
const { ESQUEMAS } = require('./esquemas');

function crearBq(cfg, { cliente, log = console.log } = {}) {
  let clientePromesa = null;
  const obtener = () => {
    if (cliente) return Promise.resolve(cliente);
    if (!clientePromesa) {
      clientePromesa = (async () => {
        if (!cfg.bqKeyJson && !cfg.bqKeyFile) throw new Error('Falta la clave de BigQuery (BQ_SERVICE_ACCOUNT_KEY_JSON o BQ_KEY_FILE).');
        // eslint-disable-next-line global-require
        const { google } = require('googleapis');
        const scopes = ['https://www.googleapis.com/auth/bigquery'];
        const auth = new google.auth.GoogleAuth(cfg.bqKeyJson ? { credentials: cfg.bqKeyJson, scopes } : { keyFile: path.resolve(cfg.bqKeyFile), scopes });
        return google.bigquery({ version: 'v2', auth: await auth.getClient() });
      })();
      clientePromesa.catch(() => { clientePromesa = null; });
    }
    return clientePromesa;
  };

  const proyecto = (canal) => {
    if (canal === 'Oficial') return cfg.proyectoOficial;
    if (canal === 'Informativo') return cfg.proyectoInformativo;
    throw new Error(`Canal desconocido: ${canal}`);
  };
  const ubicaciones = new Map();
  async function ubicacion(bq, projectId) {
    if (!ubicaciones.has(projectId)) ubicaciones.set(projectId, (await bq.datasets.get({ projectId, datasetId: cfg.dataset })).data.location);
    return ubicaciones.get(projectId);
  }
  const tablaCompleta = (canal, tabla) => `\`${proyecto(canal)}.${cfg.dataset}.${tabla}\``;

  async function esperarJob(bq, ref) {
    for (let i = 0; i < 180; i += 1) {
      // eslint-disable-next-line no-await-in-loop
      const j = (await bq.jobs.get({ projectId: ref.projectId, jobId: ref.jobId, location: ref.location })).data;
      if (j.status && j.status.state === 'DONE') {
        if (j.status.errorResult) throw new Error(`BigQuery: ${j.status.errorResult.message}`);
        return j;
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((r) => setTimeout(r, cliente ? 0 : 2000));
    }
    throw new Error('BigQuery: el job no terminó a tiempo.');
  }

  const parametros = (params) => Object.entries(params || {}).map(([name, v]) => (Array.isArray(v)
    ? { name, parameterType: { type: 'ARRAY', arrayType: { type: v.tipo || 'STRING' } }, parameterValue: { arrayValues: v.map((x) => ({ value: String(x) })) } }
    : { name, parameterType: { type: v && v.tipo ? v.tipo : 'STRING' }, parameterValue: { value: String(v && v.tipo ? v.valor : v) } }));

  async function correrQuery(bq, canal, sql, params, dryRun) {
    const location = await ubicacion(bq, proyecto(canal));
    const res = await bq.jobs.insert({
      projectId: cfg.proyectoJobs,
      requestBody: {
        jobReference: { projectId: cfg.proyectoJobs, location },
        configuration: { dryRun: !!dryRun, query: { query: sql, useLegacySql: false, parameterMode: 'NAMED', queryParameters: parametros(params) } },
      },
    });
    return { res: res.data, location };
  }

  // Lectura con dry run previo. Devuelve filas como objetos.
  async function consultar(canal, sql, params = {}) {
    const bq = await obtener();
    const seco = await correrQuery(bq, canal, sql, params, true);
    const bytes = Number((seco.res.statistics || {}).totalBytesProcessed || 0);
    if (bytes > cfg.maxBytesConsulta) throw new Error(`La consulta leería ${(bytes / 1e9).toFixed(2)} GB (tope ${(cfg.maxBytesConsulta / 1e9).toFixed(2)} GB): no se corre.`);
    const { res } = await correrQuery(bq, canal, sql, params, false);
    await esperarJob(bq, res.jobReference);
    const filas = [];
    let pageToken;
    let campos = [];
    do {
      // eslint-disable-next-line no-await-in-loop
      const r = (await bq.jobs.getQueryResults({ projectId: res.jobReference.projectId, jobId: res.jobReference.jobId, location: res.jobReference.location, pageToken, maxResults: 10000 })).data;
      if (r.schema && r.schema.fields) campos = r.schema.fields;
      (r.rows || []).forEach((row) => { const o = {}; campos.forEach((c, i) => { o[c.name] = row.f[i].v; }); filas.push(o); });
      pageToken = r.pageToken;
    } while (pageToken);
    return { filas, bytes };
  }

  // ---------- Escritura ----------
  // En seco: un archivo por tabla, canal y día; cada escritura se AGREGA al archivo.
  function archivoSeco(canal, tabla, etiqueta, filas) {
    fs.mkdirSync(cfg.carpetaSeco, { recursive: true });
    const f = path.join(cfg.carpetaSeco, `${tabla}-${canal}-${etiqueta}.ndjson`);
    if (filas.length) fs.appendFileSync(f, filas.map((x) => `${JSON.stringify(x)}
`).join(''), 'utf8');
    log(`  [en seco] ${filas.length} filas → ${path.relative(process.cwd(), f)}`);
    return filas.length;
  }

  async function asegurarTabla(bq, canal, tabla) {
    const projectId = proyecto(canal);
    const e = ESQUEMAS[tabla];
    try {
      await bq.tables.get({ projectId, datasetId: cfg.dataset, tableId: tabla });
    } catch (err) {
      const code = Number(err.code || (err.response && err.response.status));
      if (code !== 404) throw err;
      if (!cfg.crearTablas) throw new Error(`Falta la tabla ${projectId}.${cfg.dataset}.${tabla} (se crea solo con CREAR_TABLAS=1, con OK de JP).`);
      await bq.tables.insert({
        projectId, datasetId: cfg.dataset,
        requestBody: {
          tableReference: { projectId, datasetId: cfg.dataset, tableId: tabla },
          description: e.descripcion, schema: { fields: e.campos },
          timePartitioning: { type: 'DAY', field: e.particion }, clustering: { fields: e.cluster },
        },
      });
      log(`  tabla creada: ${projectId}.${cfg.dataset}.${tabla}`);
    }
  }

  async function cargar(bq, canal, tabla, destino, filas, disposicion) {
    const projectId = proyecto(canal);
    const location = await ubicacion(bq, projectId);
    const res = await bq.jobs.insert({
      projectId: cfg.proyectoJobs,
      requestBody: {
        jobReference: { projectId: cfg.proyectoJobs, location },
        configuration: {
          load: {
            destinationTable: { projectId, datasetId: cfg.dataset, tableId: destino },
            sourceFormat: 'NEWLINE_DELIMITED_JSON', writeDisposition: disposicion, createDisposition: 'CREATE_NEVER',
            schemaUpdateOptions: ['ALLOW_FIELD_ADDITION'], schema: { fields: ESQUEMAS[tabla].campos },
          },
        },
      },
      media: { mimeType: 'application/octet-stream', body: filas.map((f) => JSON.stringify(f)).join('\n') },
    });
    await esperarJob(bq, res.data.jobReference);
  }

  // Borra las claves (cuenta_id, fecha) y agrega las filas nuevas. `campoFecha`: fecha (métricas) o fecha_lectura (alcance).
  // Una cuenta que no se leyó conserva lo que ya estaba guardado.
  async function reemplazarClaves(canal, tabla, campoFecha, claves, filas, etiqueta) {
    if (!cfg.escribirBq) return archivoSeco(canal, tabla, etiqueta, filas);
    if (!claves.length) return 0;
    const bq = await obtener();
    await asegurarTabla(bq, canal, tabla);
    const fechas = claves.map((p) => p.fecha).sort();
    const sql = `DELETE FROM ${tablaCompleta(canal, tabla)} WHERE ${campoFecha} BETWEEN @d1 AND @d2 AND CONCAT(cuenta_id, '|', CAST(${campoFecha} AS STRING)) IN UNNEST(@claves)`;
    const { res } = await correrQuery(bq, canal, sql, { d1: { tipo: 'DATE', valor: fechas[0] }, d2: { tipo: 'DATE', valor: fechas[fechas.length - 1] }, claves: [...new Set(claves.map((p) => `${p.cuenta_id}|${p.fecha}`))] });
    await esperarJob(bq, res.jobReference);
    if (filas.length) await cargar(bq, canal, tabla, tabla, filas, 'WRITE_APPEND');
    return filas.length;
  }

  // Agrega filas (estado, corridas).
  async function agregar(canal, tabla, filas, etiqueta) {
    if (!cfg.escribirBq) return archivoSeco(canal, tabla, etiqueta, filas);
    if (!filas.length) return 0;
    const bq = await obtener();
    await asegurarTabla(bq, canal, tabla);
    await cargar(bq, canal, tabla, tabla, filas, 'WRITE_APPEND');
    return filas.length;
  }

  return { consultar, reemplazarClaves, agregar, proyecto, tablaCompleta };
}

module.exports = { crearBq };
