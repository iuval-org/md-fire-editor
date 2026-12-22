// Modelo de costos de Firestore de FireMD. Sin dependencias: `node scripts/pricing-model.mjs`.
//
// Reproduce dos juegos de supuestos para el mismo producto:
//   base  = las premisas del documento original (2 escrituras/s, heartbeat 20 s)
//   code  = las constantes del diagnóstico de pricing.md §2-§3 (throttle 350 ms, heartbeat 10 s)
// sigue con la sensibilidad al throttle del CRDT (§5.1), que es la constante
// vigente: 600 ms, elegida midiendo latencia y costo de 350 / 500 / 600, y
// cierra con el ARPU del modelo dual y el costo de la cuenta gratis al tope
// (`docs/prepaid-usage-model.md` §2.5, `docs/pricing.md` §2.1).
//
// El documento docs/pricing.md cita la salida de este script. Si cambia una
// constante del sync (provider.ts, awareness.ts, NotePane.tsx), actualizala acá
// y en el documento; el script es la fuente de verdad de los números.

const RATES = {
  reads: 0.03, // USD por 100k
  writes: 0.09, // USD por 100k
  deletes: 0.01, // USD por 100k
  storage: 0.15, // USD por GiB-mes
  egress: 0.12, // USD por GiB
}

// Cuota gratuita del proyecto (por día; storage y egress son por mes).
const FREE = { reads: 50_000, writes: 20_000, deletes: 20_000, storage: 1, egress: 10 }

const DAYS_ACTIVE = 22
const MONTH_DAYS = 30
const DAU = 100
const STORAGE_GIB = 0.02 // 20 MB de notas + historial

/** Costo bruto de un usuario en un mes (sin descontar la cuota del proyecto). */
function perUser({ writesPerDay, readsPerDay, deletesPerDay, storageGiB = STORAGE_GIB }) {
  const writes = writesPerDay * DAYS_ACTIVE
  const reads = readsPerDay * DAYS_ACTIVE
  const deletes = deletesPerDay * DAYS_ACTIVE
  const cost = {
    writes: (writes / 100_000) * RATES.writes,
    reads: (reads / 100_000) * RATES.reads,
    deletes: (deletes / 100_000) * RATES.deletes,
    storage: storageGiB * RATES.storage,
  }
  return { writes, reads, deletes, cost, total: cost.writes + cost.reads + cost.deletes + cost.storage }
}

/** Factura mensual del proyecto con N usuarios activos diarios, neta de la cuota gratis. */
function fleet({ writesPerDay, readsPerDay, deletesPerDay, storageGiB = STORAGE_GIB, dau = DAU }) {
  const billable = {
    writes: Math.max(0, dau * writesPerDay - FREE.writes) * MONTH_DAYS,
    reads: Math.max(0, dau * readsPerDay - FREE.reads) * MONTH_DAYS,
    deletes: Math.max(0, dau * deletesPerDay - FREE.deletes) * MONTH_DAYS,
    storage: Math.max(0, dau * storageGiB - FREE.storage),
  }
  return {
    billable,
    total:
      (billable.writes / 100_000) * RATES.writes +
      (billable.reads / 100_000) * RATES.reads +
      (billable.deletes / 100_000) * RATES.deletes +
      billable.storage * RATES.storage,
  }
}

// --- base: premisas del documento original ---------------------------------
// 30 min de tipeo activo a 2 escrituras/s = 3.600 bloques/día; compactación
// cada 40 bloques (90 manifiestos + 3.600 borrados); heartbeat 20 s durante
// 2 h = 360 escrituras; lecturas de edición + colaboración + agentes.
const base = {
  writesPerDay: 4_100,
  readsPerDay: 5_300,
  deletesPerDay: 3_600,
}

// --- code: constantes reales ----------------------------------------------
// El throttle del CRDT es la única constante que mueve el número de bloques, así
// que los tres conjuntos salen de él: es el parámetro de la decisión de UX de
// `docs/pricing.md` §5.1. Tipeo 1.800 s de un día activo (30 min); la
// compactación corre cada 40 bloques (`COMPACT_MIN_BLOCKS`), así que cada 40
// bloques escritos dejan un manifiesto y, más tarde, un borrado. Encima de eso,
// lo que no depende del throttle: heartbeat 10 s durante 2 h = 720 escrituras;
// ~40 guardados de markdown (2 documentos cada uno: body + nota); ~20 guardados
// de título; 240 escrituras del propio medidor de uso (1 cada 30 s por editor
// activo). Lecturas: los bloques propios vuelven por el listener, la presencia
// también, más abrir 15 notas (12 lecturas cada una) y el listado del sidebar.
const TYPING_SECONDS = 1_800
const BLOCKS_PER_COMPACTION = 40
const codeFor = (flushMs) => {
  const blocksPerDay = Math.round(TYPING_SECONDS / (flushMs / 1_000))
  const manifestsPerDay = Math.ceil(blocksPerDay / BLOCKS_PER_COMPACTION)
  return {
    blocksPerDay,
    manifestsPerDay,
    writesPerDay: blocksPerDay + manifestsPerDay + 720 + 80 + 20 + 240,
    readsPerDay: blocksPerDay + 720 + 180 + 50,
    deletesPerDay: blocksPerDay + 1,
  }
}
const code = codeFor(350) // el juego con el que se hizo el diagnóstico de §3

const users = { base: perUser(base), code: perUser(code) }
const fleets = { base: fleet(base), code: fleet(code) }

const usd = (n, digits = 4) => `$${n.toFixed(digits)}`
const ops = (n) => `${(n / 1_000_000).toFixed(2)}M`

console.log('Tarifas (Standard, US):', RATES)
console.log('')
for (const [name, user] of Object.entries(users)) {
  const f = fleets[name]
  console.log(`[${name}] usuario intensivo/mes: ${usd(user.total)}`)
  console.log(
    `  writes=${usd(user.cost.writes)} reads=${usd(user.cost.reads)} deletes=${usd(user.cost.deletes)} storage=${usd(user.cost.storage)}`
  )
  console.log(
    `  operaciones: ${ops(user.writes)} writes, ${ops(user.reads)} reads, ${ops(user.deletes)} deletes`
  )
  console.log(`  ${DAU} DAU/mes (neto de cuota): ${usd(f.total, 2)}`)
  console.log(
    `  facturable: ${ops(f.billable.writes)} writes, ${ops(f.billable.reads)} reads, ${ops(f.billable.deletes)} deletes, ${f.billable.storage.toFixed(2)} GiB`
  )
  console.log('')
}

// Costo de 1M de operaciones, para fijar el precio de los créditos.
const cost1m = { writes: 10 * RATES.writes, reads: 10 * RATES.reads, deletes: 10 * RATES.deletes }
console.log(`1M writes=${usd(cost1m.writes, 2)} 1M reads=${usd(cost1m.reads, 2)} 1M deletes=${usd(cost1m.deletes, 2)}`)

// Precio propuesto: $0.50 por 100k operaciones de agente = $5 por 1M.
const AGENT_PRICE_PER_1M = 5
const margin = (cost) => `${(((AGENT_PRICE_PER_1M - cost) / AGENT_PRICE_PER_1M) * 100).toFixed(0)}%`
console.log(`Margen con $5/1M operaciones: reads ${margin(cost1m.reads)}, writes ${margin(cost1m.writes)}`)

// Almacenamiento: $0.50/GB-mes contra costo de storage + PITR + backup.
const STORAGE_COST_PER_GIB = RATES.storage + 0.15 + 0.03
console.log(
  `Storage: costo ${usd(STORAGE_COST_PER_GIB, 2)}/GiB-mes, precio $0.50 -> margen ${(((0.5 - STORAGE_COST_PER_GIB) / 0.5) * 100).toFixed(0)}%`
)

// Sensibilidad al throttle del CRDT (`docs/pricing.md` §5.1). Las latencias que
// acompañan esta tabla se miden con `npm run bench:sync` (dos clientes reales
// contra el emulador); este script solo dice cuánto cuesta cada valor.
const THROTTLES = [350, 500, 600]
const reference = users.code.total
console.log('')
console.log('Sensibilidad al throttle del CRDT (usuario intensivo, 22 días):')
for (const flushMs of THROTTLES) {
  const set = codeFor(flushMs)
  const user = perUser(set)
  const f = fleet(set)
  const saved = ((reference - user.total) / reference) * 100
  console.log(
    `  ${flushMs} ms: ${set.blocksPerDay} bloques + ${set.manifestsPerDay} manifiestos = ${set.writesPerDay} writes/día, ${set.deletesPerDay} deletes/día -> ${usd(user.total)}/usuario-mes, ${usd(f.total, 2)} los 100 DAU (${saved.toFixed(1)}% menos que 350 ms)`
  )
}
console.log(
  'Vigente: 600 ms (`DEFAULT_FLUSH_MS` en src/lib/collab/provider.ts), así que la fila de 600 ms es el costo que corre hoy.'
)

// --- ARPU y conversión: modelo dual (`docs/prepaid-usage-model.md` §2.5) -------
// La pregunta ya no es cuánto cuesta un usuario (centavos) sino cuánto paga. Se
// cotiza el mismo usuario intensivo con el tarifario cost-plus de §2.1 de ese
// documento (lo que pagaría en prepago puro, sin descontar la cuota gratis, que
// lo baja todavía más) y se lo compara con la suscripción de $5/mes.
const TARIFF = { writes: 0.5, reads: 0.3, deletes: 0.1, storage: 0.6 } // USD por 100k / GiB-mes
const SUBSCRIPTION_USD = 5
const TEAM_USD = 12 // hasta 5 personas
const MOR = { pct: 0.05, fixed: 0.5 } // Polar: 5 % + $0,50 por transacción
const TARGET_USD = 500 // ingreso bruto mensual objetivo
const CONVERSION = 0.04 // MAU que pagan

const tariffed = (user) =>
  (user.writes / 100_000) * TARIFF.writes +
  (user.reads / 100_000) * TARIFF.reads +
  (user.deletes / 100_000) * TARIFF.deletes +
  STORAGE_GIB * TARIFF.storage

const humanCost = users.code.total // $0,18: el costo conservador (350 ms, §2)
const prepaid = { 350: tariffed(users.code), 600: tariffed(perUser(codeFor(600))) }
const payersFor = (arpu) => Math.ceil(TARGET_USD / arpu)
const mauFor = (arpu) => Math.ceil(payersFor(arpu) / CONVERSION)
const net = (price) => price - (price * MOR.pct + MOR.fixed)

console.log('')
console.log(`ARPU y conversión (objetivo ${usd(TARGET_USD, 0)}/mes brutos, conversión ${CONVERSION * 100} %):`)
for (const [flushMs, arpu] of Object.entries(prepaid)) {
  console.log(
    `  prepago puro, usuario intensivo a ${flushMs} ms: ARPU ${usd(arpu, 2)} -> ${payersFor(arpu)} pagos, ${mauFor(arpu)} MAU; un pack de $5 dura ${(5 / arpu).toFixed(1)} meses`
  )
}
console.log(
  `  suscripción $${SUBSCRIPTION_USD}: ARPU ${usd(SUBSCRIPTION_USD, 2)} -> ${payersFor(SUBSCRIPTION_USD)} pagos, ${mauFor(SUBSCRIPTION_USD)} MAU`
)
console.log(
  `  equipo $${TEAM_USD} (hasta 5): ARPU ${usd(TEAM_USD, 2)} por equipo -> ${payersFor(TEAM_USD)} equipos`
)
console.log(
  `  margen humano: costo ${usd(humanCost, 2)} sobre $${SUBSCRIPTION_USD} = ${(((SUBSCRIPTION_USD - humanCost) / SUBSCRIPTION_USD) * 100).toFixed(1)} % bruto; neto del MoR ${usd(net(SUBSCRIPTION_USD), 2)} - ${usd(humanCost, 2)} = ${usd(net(SUBSCRIPTION_USD) - humanCost, 2)} (${(((net(SUBSCRIPTION_USD) - humanCost) / SUBSCRIPTION_USD) * 100).toFixed(1)} % del precio)`
)

// Costo de una cuenta gratis con cada muro de la cuota diaria al tope
// (`src/lib/quota.ts`: 100 MB, 6.000 ops humanas, 700 de agente), 30 días.
const STORAGE_WITH_BACKUPS = STORAGE_COST_PER_GIB // $0,33/GiB-mes: storage + PITR + backup
const free = {
  storage: (100 / 1024) * STORAGE_WITH_BACKUPS,
  agents: ((700 * MONTH_DAYS) / 100_000) * RATES.writes,
  humanTypical: ((170 * MONTH_DAYS) / 100_000) * RATES.writes,
  humanMax: ((6_000 * MONTH_DAYS) / 100_000) * RATES.writes,
}
const freeAtWalls = free.storage + free.agents + free.humanTypical
console.log('')
console.log('Cuenta gratis al tope (30 días):')
console.log(
  `  storage 100 MB ${usd(free.storage, 3)} + agentes 700/día ${usd(free.agents, 3)} + humano típico 170/día ${usd(free.humanTypical, 3)} = ${usd(freeAtWalls, 3)}`
)
console.log(
  `  con escritura humana al tope (6.000/día, ${usd(free.humanMax, 3)}): ${usd(freeAtWalls - free.humanTypical + free.humanMax, 3)}`
)
