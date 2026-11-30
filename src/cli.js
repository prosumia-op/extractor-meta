// Correr a mano: node src/cli.js <metricas|alcance|estado|todo> [--esperar]
// Por defecto EN SECO: lee Meta y BigQuery, deja archivos en salida/ y no escribe ninguna tabla.
//   sin --esperar: lee todo lo que pueda y termina; las cuentas que quedaron en pausa por cupo se listan al final.
//   con --esperar: espera a que vuelvan las cuentas en pausa y sigue hasta terminar (puede tardar horas).
// Cada corrida deja su registro en salida/ultima-corrida.log (con el token tapado).
const fs = require('fs');
const path = require('path');

const carpeta = process.env.CARPETA_SECO || path.join(__dirname, '..', 'salida');
fs.mkdirSync(carpeta, { recursive: true });
const archivoLog = path.join(carpeta, 'ultima-corrida.log');
fs.writeFileSync(archivoLog, '', 'utf8');

const token = process.env.META_TOKEN_EXTRACCION || '';
const tapar = (t) => (token ? String(t).split(token).join('[TOKEN]') : String(t));
const log = (t) => {
  const linea = tapar(t);
  console.log(linea);
  fs.appendFileSync(archivoLog, `${linea}\n`, 'utf8');
};

const args = process.argv.slice(2);
const esperar = args.includes('--esperar');
const procesos = args.filter((x) => !x.startsWith('--')).flatMap((x) => (x === 'todo' ? ['metricas', 'alcance', 'estado'] : [x]));
if (!procesos.length || procesos.some((p) => !['metricas', 'alcance', 'estado'].includes(p))) {
  log('Uso: node src/cli.js <metricas|alcance|estado|todo> [--esperar]');
  process.exit(1);
}

log(`Inicio ${new Date().toISOString()} · token ${token ? `cargado (${token.length} caracteres)` : 'NO cargado'} · CUENTAS_FILTRO=${process.env.CUENTAS_FILTRO || '(todas)'} · ${esperar ? 'espera las pausas' : 'no espera las pausas'}`);

async function main() {
  // eslint-disable-next-line global-require
  const cfg = require('./config').cargar();
  if (cfg.cuentasFiltro.length && cfg.escribirBq) throw new Error('CUENTAS_FILTRO es solo para pruebas: no se combina con ESCRIBIR_BQ=1.');
  // eslint-disable-next-line global-require
  const motor = require('./motor').crearMotor(cfg, { log });
  await motor.prepararDia({ procesos, manual: true });
  for (;;) {
    // eslint-disable-next-line no-await-in-loop
    while (await motor.paso()) { /* sigue mientras haya tareas listas */ }
    const f = motor.faltan();
    if (!esperar || !f.enPausa.length || (motor.dia() && motor.dia().freno)) break;
    const vuelta = Math.min(...f.enPausa.map((x) => x.hasta));
    log(`  ${f.enPausa.length} tareas en pausa · se sigue a las ${new Date(vuelta).toISOString().slice(11, 16)} UTC`);
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => setTimeout(r, Math.max(1000, vuelta - Date.now() + 1000)));
  }
  const f = motor.faltan();
  if (f.enPausa.length) {
    log(`Quedaron en pausa por cupo de Meta (se guarda lo leído como sin_terminar):`);
    f.enPausa.forEach(({ t, hasta }) => log(`  - ${t.proceso} | ${t.cuenta.nombre} | vuelve a las ${new Date(hasta).toISOString().slice(11, 16)} UTC`));
  }
  await motor.cerrarDia();
  log(`Fin ${new Date().toISOString()}`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    log(`ERROR: ${e.message}`);
    log((e.stack || '').split('\n').slice(1, 6).join('\n'));
    process.exit(1);
  });
