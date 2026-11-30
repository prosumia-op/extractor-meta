// Ayudas compartidas por los lectores.

// Código de contenido = los primeros 14 caracteres del nombre del CONJUNTO (igual que Codigo_Contenido en DataJunta).
function codigoDeConjunto(nombre) {
  const c = String(nombre || '').trim().slice(0, 14);
  return /^[A-Z0-9]{14}$/.test(c) ? c : '';
}

const entero = (v) => (v === undefined || v === null || v === '' ? null : Math.round(Number(v)));
const decimal = (v, d = 4) => {
  const n = Number(v);
  return v === undefined || v === null || v === '' || !Number.isFinite(n) ? null : Math.round(n * 10 ** d) / 10 ** d;
};

// Valor de una lista de acciones de Meta ([{action_type, value}]) para un tipo dado.
function accion(lista, tipo) {
  const x = (Array.isArray(lista) ? lista : []).find((a) => a.action_type === tipo);
  return x ? Number(x.value) : null;
}
// Para las métricas de video que vienen como lista de un solo elemento.
function primera(lista) {
  const x = Array.isArray(lista) && lista[0];
  return x ? Number(x.value) : null;
}

// Alcance, impresiones, frecuencia y gasto TAL COMO LOS DA META para esa fila. Nunca se calculan sumando.
function metricaAlcance(f) {
  const alcance = entero(f.reach) || 0;
  const impresiones = entero(f.impressions) || 0;
  const fr = Number(f.frequency);
  return {
    alcance,
    impresiones,
    frecuencia: decimal(Number.isFinite(fr) && fr > 0 ? fr : (alcance ? impresiones / alcance : null)),
    gasto: decimal(f.spend || 0, 2),
  };
}

const enTandas = (lista, n) => { const out = []; for (let i = 0; i < lista.length; i += n) out.push(lista.slice(i, i + n)); return out; };
const mitades = (lista) => [lista.slice(0, Math.ceil(lista.length / 2)), lista.slice(Math.ceil(lista.length / 2))];
const motivoCorto = (err) => String((err && err.message) || 'error').slice(0, 200);

// Corre `fn` sobre cada elemento con como mucho `n` a la vez.
async function enParalelo(lista, n, fn) {
  const res = new Array(lista.length);
  let i = 0;
  const trabajador = async () => {
    while (i < lista.length) {
      const k = i; i += 1;
      // eslint-disable-next-line no-await-in-loop
      res[k] = await fn(lista[k], k);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(n, lista.length)) }, trabajador));
  return res;
}

module.exports = { codigoDeConjunto, entero, decimal, accion, primera, metricaAlcance, enTandas, mitades, motivoCorto, enParalelo };
