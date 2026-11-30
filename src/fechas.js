// Fechas en hora Argentina. Todos los períodos terminan AYER (días completos).

function hoyArgentina(fecha = new Date()) {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Argentina/Buenos_Aires', year: 'numeric', month: '2-digit', day: '2-digit' }).format(fecha);
}

function horaArgentina(fecha = new Date()) {
  return new Intl.DateTimeFormat('en-GB', { timeZone: 'America/Argentina/Buenos_Aires', hour: '2-digit', minute: '2-digit', hour12: false }).format(fecha);
}

function sumarDias(iso, dias) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + dias);
  return d.toISOString().slice(0, 10);
}

function primeroDelMes(iso) { return `${iso.slice(0, 8)}01`; }

// Rangos para la lectura del día `hoy` (YYYY-MM-DD).
//   dia            -> los últimos `diasVentana` días, uno por uno (se piden con time_increment=1)
//   ultimos_7/30   -> terminan ayer
//   mes_en_curso   -> del 1 a ayer (el día 1 no hay)
//   mes_anterior   -> el mes anterior completo, solo hasta el día 10 (Meta todavía ajusta los últimos días)
//   desde_inicio   -> desde hace `mesesDesdeInicio` meses
function rangosDelDia(hoy, { diasVentana = 10, mesesDesdeInicio = 36 } = {}) {
  const ayer = sumarDias(hoy, -1);
  const [a, m, d] = hoy.split('-').map(Number);
  const p1 = primeroDelMes(hoy);
  const inicio = new Date(Date.UTC(a, m - 1 - mesesDesdeInicio, 1)).toISOString().slice(0, 10);
  const finMesAnterior = sumarDias(p1, -1);
  return {
    dia: { since: sumarDias(hoy, -diasVentana), until: ayer },
    ultimos_7: { since: sumarDias(hoy, -7), until: ayer },
    ultimos_30: { since: sumarDias(hoy, -30), until: ayer },
    mes_en_curso: p1 <= ayer ? { since: p1, until: ayer } : null,
    mes_anterior: d <= 10 ? { since: primeroDelMes(finMesAnterior), until: finMesAnterior } : null,
    desde_inicio: { since: inicio, until: ayer },
  };
}

function diasEntre(since, until) {
  const out = [];
  for (let x = since; x <= until; x = sumarDias(x, 1)) out.push(x);
  return out;
}

module.exports = { hoyArgentina, horaArgentina, sumarDias, rangosDelDia, diasEntre };
