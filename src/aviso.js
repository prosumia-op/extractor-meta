// Avisos: siempre al log; si hay AVISO_WEBHOOK_URL (webhook entrante de Slack), también ahí.
// Nunca lleva el token ni datos personales.
async function avisar(cfg, texto, { fetchImpl, log = console.log } = {}) {
  log(`AVISO: ${texto}`);
  if (!cfg.avisoWebhook) return false;
  try {
    const r = await (fetchImpl || globalThis.fetch)(cfg.avisoWebhook, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: `Extractor Meta (DataJunta): ${texto}` }),
    });
    return r.ok;
  } catch (e) {
    log(`  (no se pudo mandar el aviso: ${e.message})`);
    return false;
  }
}

module.exports = { avisar };
