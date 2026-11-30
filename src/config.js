// Configuración del extractor de Meta (pedido 160). Todo sale de variables de entorno.
// El token y la clave de BigQuery viven SOLO en las variables de Railway: nunca en el código, un log o un chat.
const path = require('path');

const num = (v, d) => (v === undefined || v === '' || Number.isNaN(Number(v)) ? d : Number(v));

function jsonOpcional(valor) {
  if (!valor) return null;
  try { return JSON.parse(valor); } catch (e) { throw new Error('BQ_SERVICE_ACCOUNT_KEY_JSON no es un JSON válido.'); }
}

function cargar(env = process.env) {
  return {
    // Meta
    metaToken: env.META_TOKEN_EXTRACCION || '',
    graphVersion: env.META_GRAPH_VERSION || 'v24.0',
    // Tope de uso (el mismo % que el lector de PAUTADOR). Si lo alcanza el cupo de UNA cuenta, se pausa esa cuenta;
    // si lo alcanza el de la APP entera, se frena todo hasta el día siguiente.
    usoMaxPct: num(env.META_USO_MAX_PCT, 50),
    // Espera mínima entre dos llamadas a la MISMA cuenta.
    espacioMs: num(env.META_ESPACIO_MS, 3000),
    cuentasEnParalelo: num(env.META_CUENTAS_EN_PARALELO, 3),
    // Cuando una cuenta llega al tope de su cupo, se retoma después de esto (o de lo que pida Meta, si es más).
    pausaMin: num(env.META_PAUSA_MIN, 15),
    diasAvisoToken: num(env.DIAS_AVISO_TOKEN, 10),

    // BigQuery
    bqKeyJson: jsonOpcional(env.BQ_SERVICE_ACCOUNT_KEY_JSON),
    // En esta computadora, sin variable, se usa el archivo de siempre (se le pasa la RUTA a la librería de Google;
    // este código nunca lo abre). En Railway no hay archivo: hace falta BQ_SERVICE_ACCOUNT_KEY_JSON.
    bqKeyFile: env.BQ_KEY_FILE || (env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_NAME ? '' : path.resolve(__dirname, '..', '..', '..', 'GCP', 'prsm-bq-media-6a154f90fdb5.json')),
    proyectoOficial: env.BQ_PROYECTO_OFICIAL || 'prsm-bq-media',
    proyectoInformativo: env.BQ_PROYECTO_INFORMATIVO || 'bq-project-450514',
    // Los jobs se lanzan siempre desde Oficial: la cuenta de servicio no puede crear jobs en bq-project-450514.
    proyectoJobs: env.BQ_PROYECTO_JOBS || env.BQ_PROYECTO_OFICIAL || 'prsm-bq-media',
    dataset: env.BQ_DATASET || 'automatizado',
    // Tope de bytes por consulta de lectura (se mide con dry run antes de correrla).
    maxBytesConsulta: num(env.BQ_MAX_BYTES, 2e9),

    // Escritura. Por defecto EN SECO: deja archivos en `salida/` y no toca BigQuery.
    escribirBq: env.ESCRIBIR_BQ === '1',
    crearTablas: env.CREAR_TABLAS === '1',
    carpetaSeco: env.CARPETA_SECO || path.join(__dirname, '..', 'salida'),

    // Ventanas
    diasVentana: num(env.DIAS_VENTANA, 10), // igual que el update diario de DataJunta
    diasCatalogo: num(env.DIAS_CATALOGO, 90),
    mesesDesdeInicio: 36, // Meta no deja ir más atrás de 37 meses

    // Avisos (vencimiento del token, frenos). Opcional: un webhook entrante de Slack.
    avisoWebhook: env.AVISO_WEBHOOK_URL || '',

    // Solo para pruebas a mano: limitar a algunas cuentas (ids sin "act_", separados por coma).
    cuentasFiltro: (env.CUENTAS_FILTRO || '').split(',').map((s) => s.trim()).filter(Boolean),

    puerto: num(env.PORT, 0),
  };
}

module.exports = { cargar };
