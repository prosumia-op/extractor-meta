-- Tablas del extractor de Meta (pedido 160). NO CORRER sin el OK de JP.
-- El servicio también puede crearlas solo en la primera corrida con CREAR_TABLAS=1. Este archivo es para
-- verlas antes o crearlas a mano. Hay que correrlo en los DOS proyectos, cambiando el proyecto:
--   Oficial:     prsm-bq-media      (us-central1)
--   Informativo: bq-project-450514  (US)
-- meta_alcance_diario y meta_alcance_corridas ya existen en Informativo: ahí solo se agregan columnas (al final).

-- 1) Métricas por día (mismo grano que DataJunta Meta)
CREATE TABLE IF NOT EXISTS `prsm-bq-media.automatizado.meta_api_metricas_dia` (
  fecha DATE NOT NULL, leido_en TIMESTAMP NOT NULL, canal STRING NOT NULL,
  cuenta_id STRING NOT NULL, cuenta_nombre STRING, campana_id STRING, conjunto_id STRING, anuncio_id STRING,
  red STRING, posicion STRING,
  alcance_dia INT64 OPTIONS(description='Alcance de Meta para ESTA fila. NO SE SUMA.'),
  impresiones INT64, gasto FLOAT64, clics_enlace INT64, thruplay INT64, views_2s INT64,
  tiempo_medio_video FLOAT64, visitas_landing INT64, guardados INT64
)
PARTITION BY fecha CLUSTER BY cuenta_id, anuncio_id
OPTIONS(description='Métricas de Meta por día, anuncio, red y posición (extractor-meta, pedido 160).');

-- 2) Alcance (en Oficial no existe todavía; en Informativo ya existe y solo suma `red`)
CREATE TABLE IF NOT EXISTS `prsm-bq-media.automatizado.meta_alcance_diario` (
  fecha_lectura DATE NOT NULL, leido_en TIMESTAMP NOT NULL, canal STRING NOT NULL, nivel STRING NOT NULL, periodo STRING NOT NULL,
  fecha_desde DATE, fecha_hasta DATE, cliente STRING, proyecto STRING, activo_key STRING, activo STRING,
  cuenta_id STRING, cuentas STRING, n_cuentas INT64, campana_id STRING, campana_nombre STRING,
  conjunto_id STRING, conjunto_nombre STRING, anuncio_id STRING, anuncio_nombre STRING,
  codigo STRING, comunicacion STRING, n_anuncios INT64, exacto BOOL NOT NULL,
  alcance INT64 OPTIONS(description='Alcance que da Meta para este nivel, período y red. NO SE SUMA.'),
  alcance_min INT64, alcance_max INT64, impresiones INT64, frecuencia FLOAT64, frecuencia_min FLOAT64, frecuencia_max FLOAT64, gasto FLOAT64,
  red STRING OPTIONS(description='todas, facebook, instagram. "todas" NO es la suma de las redes.')
)
PARTITION BY fecha_lectura CLUSTER BY nivel, cliente, periodo
OPTIONS(description='Alcance y frecuencia traídos de Meta por nivel, período y red. NUNCA se suma.');
-- En Informativo, en vez del CREATE:
-- ALTER TABLE `bq-project-450514.automatizado.meta_alcance_diario` ADD COLUMN IF NOT EXISTS red STRING;

-- 3) Estado de anuncios
CREATE TABLE IF NOT EXISTS `prsm-bq-media.automatizado.meta_estado_anuncio` (
  fecha_lectura DATE NOT NULL, leido_en TIMESTAMP NOT NULL, canal STRING NOT NULL,
  cuenta_id STRING NOT NULL, cuenta_nombre STRING, cuenta_estado INT64, cuenta_motivo_baja INT64,
  campana_id STRING, campana_nombre STRING, campana_estado STRING,
  conjunto_id STRING, conjunto_nombre STRING, conjunto_estado STRING, conjunto_inicio STRING, conjunto_fin STRING,
  presupuesto_diario FLOAT64, presupuesto_total FLOAT64, optimizacion STRING,
  anuncio_id STRING NOT NULL, anuncio_nombre STRING, anuncio_estado STRING, anuncio_estado_configurado STRING,
  motivo_rechazo STRING, problemas STRING, creado STRING, actualizado STRING,
  ranking_calidad STRING, ranking_interaccion STRING
)
PARTITION BY fecha_lectura CLUSTER BY cuenta_id, anuncio_id
OPTIONS(description='Estado real de cada anuncio, 4 lecturas por día (extractor-meta, pedido 160).');

-- 4) Corridas (en Oficial no existe; en Informativo ya existe y suma columnas)
CREATE TABLE IF NOT EXISTS `prsm-bq-media.automatizado.meta_alcance_corridas` (
  fecha_lectura DATE NOT NULL, leido_en TIMESTAMP NOT NULL, canal STRING NOT NULL, cliente STRING, activo_key STRING,
  cuenta_id STRING, estado STRING NOT NULL, motivo STRING, faltantes STRING, filas INT64, llamadas INT64, uso_max_pct FLOAT64,
  proceso STRING, cuenta_nombre STRING, token_vence DATE,
  control_gasto_api FLOAT64, control_gasto_datajunta FLOAT64, control_impresiones_api INT64, control_impresiones_datajunta INT64
)
PARTITION BY fecha_lectura CLUSTER BY estado
OPTIONS(description='Una fila por cuenta, proceso y corrida: cómo terminó la lectura.');
-- En Informativo, en vez del CREATE:
-- ALTER TABLE `bq-project-450514.automatizado.meta_alcance_corridas`
--   ADD COLUMN IF NOT EXISTS proceso STRING, ADD COLUMN IF NOT EXISTS cuenta_nombre STRING, ADD COLUMN IF NOT EXISTS token_vence DATE,
--   ADD COLUMN IF NOT EXISTS control_gasto_api FLOAT64, ADD COLUMN IF NOT EXISTS control_gasto_datajunta FLOAT64,
--   ADD COLUMN IF NOT EXISTS control_impresiones_api INT64, ADD COLUMN IF NOT EXISTS control_impresiones_datajunta INT64;
