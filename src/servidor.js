// Servicio de Railway. Cada minuto (hora Argentina):
//   - desde las 05:30 arma el día (token, catálogo de cuentas, tareas) y va corriendo la cola del motor;
//   - a las 11:45, después de las tareas de esa hora, compara contra DataJunta (control);
//   - escribe en BigQuery agrupado cada 10 minutos;
//   - a las 23:30 cierra el día (lo que quedó a medias se guarda como sin_terminar).
// Expone /salud con el resumen del día (sin token ni datos personales).
const http = require('http');
const { cargar } = require('./config');
const { crearMotor, HORARIOS } = require('./motor');
const { hoyArgentina, horaArgentina } = require('./fechas');

const ESPERA_MS = 60 * 1000;

// Qué hacer ahora según el día armado y la hora. Devuelve una de:
// 'cerrar-y-armar' · 'armar' · 'esperar' · 'cerrar' · 'trabajar'
function queHacer(dia, hoy, hhmm) {
  if (dia && dia.hoy !== hoy) return dia.cerrado ? (hhmm >= HORARIOS.inicio ? 'armar' : 'esperar') : 'cerrar-y-armar';
  if (!dia) return hhmm >= HORARIOS.inicio && hhmm < HORARIOS.cierre ? 'armar' : 'esperar';
  if (dia.cerrado) return 'esperar';
  if (hhmm >= HORARIOS.cierre) return 'cerrar';
  return 'trabajar';
}

function arrancar() {
  const cfg = cargar();
  const tapar = (t) => (cfg.metaToken ? String(t).split(cfg.metaToken).join('[TOKEN]') : String(t));
  const log = (t) => console.log(tapar(t));
  const motor = crearMotor(cfg, { log });
  let ocupado = false;

  async function ciclo() {
    if (ocupado) return;
    ocupado = true;
    try {
      const hoy = hoyArgentina();
      const hhmm = horaArgentina();
      const accion = queHacer(motor.dia(), hoy, hhmm);
      if (accion === 'cerrar-y-armar' || accion === 'cerrar') await motor.cerrarDia();
      if (accion === 'cerrar-y-armar' && hhmm >= HORARIOS.inicio) await motor.prepararDia();
      if (accion === 'armar') await motor.prepararDia();
      if (accion === 'trabajar' || accion === 'armar') {
        // Correr mientras haya tareas listas; las cuentas en pausa esperan al próximo ciclo.
        // eslint-disable-next-line no-await-in-loop
        while (await motor.paso()) await motor.escribir(false);
        const d = motor.dia();
        if (d && !d.controlHecho && horaArgentina() >= HORARIOS.control) await motor.control();
        await motor.escribir(false);
      }
    } catch (e) {
      log(`ERROR del ciclo: ${e.message}`);
    } finally {
      ocupado = false;
    }
  }

  setInterval(() => { ciclo(); }, ESPERA_MS);
  ciclo();

  if (cfg.puerto) {
    http.createServer((req, res) => {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ servicio: 'extractor-meta', escribeBq: cfg.escribirBq, horarios: HORARIOS, hoy: motor.resumen() }, null, 2));
    }).listen(cfg.puerto, () => log(`extractor-meta escuchando en ${cfg.puerto}`));
  }
  log(`extractor-meta arrancó · ${cfg.escribirBq ? 'ESCRIBE en BigQuery' : 'EN SECO'} · desde ${HORARIOS.inicio}, estado ${HORARIOS.turnosEstado.join(' / ')}, control ${HORARIOS.control}, cierre ${HORARIOS.cierre}`);
}

if (require.main === module) arrancar();

module.exports = { queHacer };
