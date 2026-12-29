# Modelo dual: suscripción humana + prepago de automatización — diseño y plan

**Estado**: decisiones confirmadas; implementación en curso. **El modelo es dual (D16)**: el
uso humano se paga con la cuota gratis diaria y una suscripción de $5/mes ($12 equipo hasta 5,
D14/D18); el uso automatizado (CLI/MCP, sync realtime de escritorio) se paga en prepago por
operación real, con piso de compra de $5 (D17). El prepago **no** es el modelo único: era el
diseño de noviembre y no cerraba por ARPU (§2.5). D1, D6, D8 y D12 están confirmadas; **el
cobro del prepago es diario** (23-nov-2026); E7 y el bootstrap admin están hechos; E0 está
parcial; **D15 (suscripción individual de $5/mes) está implementada** en el proxy, el webhook
y la UI (ver §2.7 y §3.6); el **plan Equipo** (D14, $12/mes hasta 5 personas) también está
implementado: seats, tope en reglas, checkout recurrente y atribución de gasto (ver §2.6).
Reemplaza el modelo comercial de [`pricing.md`](pricing.md) §4 y el orden de
[`pricing.md`](pricing.md) §7.
**Fecha**: 22-nov-2026. **Actualizado**: 23-nov-2026 (cobro diario, no fee mensual),
24-nov-2026 (D15: uso humano por suscripción, agentes prepago), 21-dic-2026 (throttle del
CRDT en 600 ms, medido en `pricing.md` §5.1) y 21-dic-2026 (D16-D18: modelo dual, piso de $5
y plan de equipo; ARPU en §2.5, issue #10).
**Fuente de los números de costo**: [`pricing.md`](pricing.md) §1-§2 y
`node scripts/pricing-model.mjs`. Los números de este documento son derivados de esos.

Este documento fija: qué se cobra, cómo se cobra, cómo se mide sin que el cliente pueda
mentir, qué pasa cuando se termina la cuota gratuita, y en qué orden se construye.

---

## 0. Decisiones tomadas (log)

Numeradas para poder citarlas en el código y en los issues. Las seis primeras son del
producto; las demás son consecuencias que se derivan de ellas y que el diseño obliga. Una
decisión posterior puede acotar a una anterior: cuando pasa, la anterior lo dice en su fila
(«acotada por Dn») y la nueva manda.

| # | Decisión | Consecuencia |
|---|---|---|
| **D1** | El tiempo real es **pago**. | El modo gratuito no tiene presencia. Los bloques realtime quedan en **600 ms** para todos: se midió 350 / 500 / 600 y 600 no cruza el umbral de flujo (`pricing.md` §5.1), así que no hay razón para darle un valor mejor a quien paga. |
| **D2** | Se construye **lo que sea necesario** para que el prepago sea real (proxy propio). | El cliente deja de escribir datos de usuario directo en Firestore. |
| **D3** | Cada cuenta paga **su uso real por encima de la cuota diaria**, más el margen de la app. Se cobra **por día**, no con un fee mensual. **Acotada por D16**: vale para el uso automatizado y para el humano sin plan; el humano con plan paga la suscripción. | El storage deja de ser un regalo sin techo y pasa a ser exacto y atribuible. |
| **D4** | El **sync de escritorio es realtime, bidireccional y prepago**. | El motor de escritorio pasa de poll cada 15 s a suscriptor metered del mismo canal. |
| **D5** | **No hay planes fijos**: un tarifario único por uso + fee. Nada de tiers ni de "incluye X". **Acotada por D15/D16/D18**: hay dos planes humanos (individual y equipo); el tarifario único sigue siendo el de la automatización, y ningún plan "incluye X" operaciones. | Se retira `entitlements.plan` como eje de gating. |
| **D6** | La gratuidad es una **cuota diaria renovable** (`free quota`), no un "free tier permanente" ni un crédito de bienvenida. Tres muros: **espacio**, **escritura humana** y **operaciones de agente**, con topes separados. | El corte es **temporal** (se renueva a las 00:00 UTC) o se resuelve cargando saldo. |
| **D7** | Un **invitado** que escribe en un documento compartido consume la cuota/saldo del **dueño**; leer un link compartido es gratis. | Se preserva el loop viral (canal de adquisición #1) y el costo queda atribuido. |
| **D8** | Se retira `entitlements` / `hasPaidPlan()` / `UpgradeDialog`. **Compartir vuelve a ser gratis.** | Menos estados, menos UI, menos soporte. |
| **D9** | **Nunca** se cortan las lecturas de los datos propios, ni se borra nada por falta de pago. | El export y la lectura sobreviven a cualquier corte. Requisito legal y de confianza. |
| **D10** | El corte es **degradación a local durable**, nunca negación seca. | Escribir cuesta lo mismo que hoy hasta que el proxy dice "no"; ahí se escribe local y se avisa. |
| **D11** | Las **cuentas admin no pagan** ni tienen tope. El admin se marca en `admins/{uid}`, que sólo escribe el Admin SDK (`node scripts/set-admin.mjs <email>`). | `freeTierStatus()` y `agentOpsAllowed()` reciben `admin`; el proxy no debita. |
| **D12** | El proxy corre en **Cloud Run**. | Se reusa el stack actual (Node/TypeScript), y la decisión es reversible. |
| **D13** | **No hay cuentas legacy**: la app no está en producción. Se migra todo al modelo nuevo. | `entitlements` se elimina; no hay datos que preservar. |
| **D14** | El **plan Equipo** es **$12/mes hasta 5 seats**, precio plano (no $5 × persona). El equipo es `teams/{ownerUid}`; el dueño paga el uso de todos. | Invitar no cuesta: el seat 6 se rechaza en las reglas, no se cobra. La atribución va en el libro que ya se escribe. |
| **D15** | El **uso humano** puede pagarse con una **suscripción individual de $5/mes**; los **agentes siguen en prepago** por operación real. | El precio de referencia del mercado es Obsidian Sync ($4–5/mes por usuario). Un plan, mensual y cancelable; **no** es un tier ni un "incluye X": apaga la cuota y el saldo **solo** para escribir, colaborar y sincronizar. **Acotada por D16**: el sync realtime de escritorio sale del plan y va a prepago. |
| **D16** | **Modelo dual.** El **uso humano** (editor web: escritura, presencia, colaboración) se paga con la cuota gratis diaria y, pasada, con la suscripción. El **uso automatizado** (CLI/MCP y sync realtime de escritorio) se paga en **prepago por operación real**, con o sin plan. El prepago deja de ser el modelo único. | Con tarifas cost-plus un humano intensivo cuesta $0,18/mes y consume ~$0,80–1,20 de tarifario: el prepago puro necesitaba >10.000 MAU para $500/mes; la suscripción, ~2.500 (§2.5). El sync de escritorio es un proceso desatendido con consumo variable, como un agente: va con ellos. |
| **D17** | **Piso de compra $5**: no hay pack de $1. Packs $5 / $20, monto libre $5–$100. | Con el fee del MoR (5 % + $0,50) el pack de $1 dejaba 45 % neto; $5 deja 85 % (`pricing.md` §4B, ticket #6). Vale para saldo y para la suscripción. |
| **D18** | **Plan de equipo $12/mes hasta 5 personas**: es la misma decisión que **D14**, vista desde el modelo dual. Mismo alcance que D15 para cada miembro; los agentes de cada miembro siguen en prepago. | Coincide con el tope de 5 invitados por documento (§2.4). **Acotada por D14**, que fija el precio plano y la unidad de facturación; está **implementada** (seats, tope en reglas, checkout y atribución, §2.6). |
| **D19** | **Canal realtime de sync de escritorio: `PRICES.read` ($0,30 / 100k) por evento entregado**, del saldo del dueño, con o sin plan; con saldo 0 responde `402` y el escritorio vuelve al polling gratis. | Decidido en #54 el 28-dic-2026; el canal todavía no existe. |
| **D20** | **No hay planes ni suscripciones.** Cuota gratis diaria y créditos prepagos: cada persona compra lo que quiere y usa hasta gastarlo. Sin saldo se vuelve a lo gratuito (sin cursores en vivo ni uso sobre la cuota); nunca se borra nada (D9/D10). **Reemplaza a D14, D15 y D18** y la parte de suscripción de D16. | Decidido por el dueño el 28-dic-2026. La app y las páginas ya no ofrecen planes; el código de suscripción y equipos (proxy, reglas, `TeamPanel`) queda sin uso, para retirar en un ticket aparte. |

---

## 1. Por qué: el estado actual, con evidencia

Ninguna de estas es una opinión; están verificadas en el árbol.

| Pieza | Dónde | Qué hace hoy | Problema |
|---|---|---|---|
| Cuota gratuita declarada | `src/lib/quota.ts:16-22` | `100 MB` + `20.000` ops/mes | Solo dibuja barras (`UsageDialog.tsx:139-152`). No frena nada. |
| Predicado de cuota | `src/lib/quota.ts:69` | `agentOpsAllowed()` | Exportado y **sin un solo uso** en `src/`. |
| Freno de agentes | `agent/cli.mjs:122`, `agent/mcp.mjs:206` | Corta a 10k ops leyendo el bucket | El bucket lo escribe el cliente (`firestore.rules:531-560`), y `agentOps` está en la whitelist → `PATCH {agentOps: 0}` resetea la cuota. |
| Créditos | `src/lib/credits.ts` + `firestore.rules:587` | `balanceUsd`, ledger inmutable, `requestTopUp` | **Nada debita.** Las recargas quedan `pending` para siempre. |
| Gating por plan | retirado | Compartir y agentes ya no exigen plan | D8 hecho; `entitlements` se elimina con D13. |
| Caché local | `src/firebase.ts:36` | `persistentLocalCache` 20 MB | Es caché LRU del SDK, no un archivo del usuario. Sin `navigator.storage.persist()` en todo `src/` → evictable. |
| Cola CRDT | `src/lib/collab/provider.ts:343` | `this.queued` en memoria | Reload = se pierde lo no enviado. La única durabilidad es el body con debounce 1,2 s (`NotePane.tsx:147`). |
| Metring del escritorio | `desktop/src` | Cero referencias a usage | El sync de escritorio es uso ilimitado y gratis de Firestore. |
| Export → Import | `AppTree.tsx:780-805` | `pushNote` crea notas nuevas | No es round trip: duplicados, links muertos, ACLs perdidas. |

### 1.1 Los números que obligan a decidir

- La cuota gratuita de Firestore es **del proyecto, por día**: 20.000 escrituras. Con el
  throttle en **600 ms** (`DEFAULT_FLUSH_MS`, medido en `pricing.md` §5.1) media hora de
  tipeo intenso son 3.000 bloques + 75 manifiestos de compactación = **~3.100 escrituras**,
  así que el free tier cubre **~6,5 medias horas de tipeo por día para todos los usuarios
  juntos** (~4,8 tipeadores intensos completos). Con los 350 ms de antes eran ~3,8 medias
  horas (~3,2 tipeadores): un 42 % menos de capacidad, por la misma cuenta.
- En colaboración las **lecturas** se agotan antes: cada bloque escrito es 1 lectura por
  listener.
- Costo medido: **100 DAU ≈ $14,72/mes** a 600 ms ($23,22 a 350 ms, `node
  scripts/pricing-model.mjs`); **1.000 usuarios intensos ≈ $513/mes** en el escenario de 44 h
  de `comercial-review.md`, cuyas escrituras caen ~42 % con el throttle nuevo.
- Storage es un **stock que no decae**: 250 MB con PITR+backup son ~$0,081/mes por cuenta,
  para siempre, y a ~2 KB por nota son ~125.000 notas → **ese muro no se toca nunca**. No
  sirve como disparador de conversión; sirve como válvula antabuso.

De ahí las dos conclusiones que estructuran todo lo demás: (a) cobrar exige un punto único
de control, (b) el disparador de conversión honesto es el **tipeo** (operaciones), no los MB.
Y una tercera, que llegó después (D16): con costos de centavos, el problema no es el costo
sino el **ARPU**. Cobrar el tipeo a tarifa cost-plus no junta suficiente ingreso (§2.5).

---

## 2. Modelo comercial: dual (D16)

Dos puertas, según **quién** produce el uso:

| | Uso humano | Uso automatizado |
|---|---|---|
| Qué es | el editor web: escribir, presencia, colaborar | CLI y MCP (agentes), sync realtime de escritorio |
| Gratis | cuota diaria: 6.000 ops humanas + 100 MB (§2.3) | cuota diaria: 700 ops de agente (§2.3); el escritorio no tiene cuota propia |
| Pasada la cuota | **suscripción $5/mes** (individual, §2.7) o **$12/mes** (equipo hasta 5, D14/D18); sin plan, el saldo a tarifario | **saldo prepago**, por operación real a tarifario (§2.1) |
| Cobro | mensual, recurrente, cancelable | por día, sobre el uso que pasa la cuota (§2.2) |
| Compra mínima | $5 (el plan) | $5 (el pack, D17) |
| Por qué | el humano no puede mirar un taxímetro mientras escribe, y su ARPU a tarifario es ~$1/mes (§2.5) | el consumo es variable, legítimo y puede ser enorme: se cobra lo que produce |

El humano sin plan **puede** pagar su excedente con saldo (es el mismo medidor), pero no es la
puerta que se ofrece: el corte de cuota humana ofrece el plan primero y el saldo después.

### 2.1 Tarifario de la automatización (D5)

Cost-plus, publicado, sobre unidades que el proxy conoce con exactitud. Sin tiers, sin
"Incluye X". Es el precio del uso automatizado y del excedente humano sin plan.

| Unidad | Costo real | Precio | Margen |
|---|---|---|---|
| Escritura (bloque, guardado de body) | $0,09 / 100k | **$0,50 / 100k** | 82 % |
| Lectura entregada (update, apertura de nota) | $0,03 / 100k | **$0,30 / 100k** | 90 % |
| Borrado / compactación | $0,01 / 100k | **$0,10 / 100k** | 90 % |
| Storage (con PITR + backup) | $0,33 / GiB-mes | **$0,60 / GiB-mes** | 45 % |
| Egreso | $0,12 / GiB | **$0,20 / GiB** | 40 % |
| Operación de agente | sus operaciones reales (mín. 1 escritura) | **se cobra por operación producida**, no por tool call | real |

El último renglón es la corrección de unidad: un `find` sobre 500 notas cuesta lo que cuesta;
un `cat` cuesta 1. Cobrar por "tool call" subvaluaba `find`/`vault pull` en dos órdenes de
magnitud y hacía falso el margen de 82-94 %.

### 2.2 El cargo diario

El saldo no tiene fee mensual. Se cobra **por día**: el uso que pasa la cuota diaria se
debita del saldo a la tarifa publicada (§2.1), que ya incluye el margen de la app. Día sin uso
sobre la cuota → cargo $0. Día con uso sobre la cuota → cargo = uso extra + margen. Dentro del
saldo no hay tiers ni "incluye"; la suscripción humana es otra puerta (§2.7), no un tier del
saldo.

- **Packs: $5 / $20.** El piso de compra es **$5** (D17): con el fee del MoR (5 % + $0,50) deja
  **$4,25 netos (85 %)** y el de $20, **$18,50 (92,5 %)**. Un pack de $1 deja $0,45 (45 %):
  es costo de adquisición disfrazado de producto y entrena el hábito de recargar de a $1, así
  que se retiró (#6). El margen por pack está en [`pricing.md`](pricing.md) §4B.
- **No hay recarga automática.** El usuario compra cuando quiere; si el saldo baja de **$1**
  la app muestra un aviso. Así ninguna tarjeta se cobra sin una acción explícita del usuario.
- **El procesamiento del MoR se cubre desde el pack de $5.** No queda ningún pack por debajo
  que se acepte como pérdida: el fee fijo deja de comerse el margen en $5.
- **El saldo vence a los 24 meses.** "No vence" es un pasivo contable infinito y una promesa
  que no conviene hacer. Vencido se lee como 0: no se gasta, `/v1/account` lo reporta como
  `balanceUsd: 0, expired: true` y una recarga nueva no revive lo vencido.

### 2.3 La cuota gratuita (D6)

**100 MB de storage + 6.000 acciones de escritura humana + 700 operaciones de agente por día
calendario UTC.** Se renueva sola a las 00:00 UTC. El storage es un stock, no un flujo: los
100 MB no se renuevan, se mantienen.

Los dos contadores de acciones están separados porque son dos usos distintos:

| Contador | Tope gratis | Quién lo consume | Por qué |
|---|---|---|---|
| `humanOps` | **6.000/día** (≈ 35 min de tipeo a 350 ms, ≈ 1 h a los 600 ms vigentes) | el editor: bloques y bodies | es el hábito que la app quiere crear; el muro no puede llegar en 4 minutos |
| `agentOps` | **700/día** | CLI y MCP: un comando o una tool call = 1 | el consumo alto de un agente es legítimo y esperado: se acota y se cobra |

Un solo pool de 700 compartido entre los dos hacía que el humano llegara al tope en ~4
minutos de tipeo continuo (350 ms/bloque) y que un agente en bucle le comiera la cuota: el
muro castigaba justo el hábito que la app quiere crear ("ansiedad de taxímetro").

| Concepto | Al tope | Costo tuyo/mes |
|---|---|---|
| 6.000 ops humanas/día (todas escrituras, 30 días = 180.000) | $0,09/100k | **$0,162** |
| Storage 100 MB con PITR + backup | $0,33/GiB-mes | **$0,032** |
| **Total por cuenta gratis con escritura intensa** | | **≈ $0,19** |
| 700 ops de agente/día (21.000/mes) | $0,09/100k | **$0,019** |

- El usuario intenso (30 min de tipeo por día) cuesta **≤ $0,20/mes**, cubierto con holgura
  por una suscripción de $5.
- 1.000 cuentas gratis al tope humano ≈ **$190/mes**; 10.000 ≈ **$1.900/mes**. Es el techo
  teórico, no el caso esperado: la cuenta típica (≈ 170 ops/día) cuesta ≈ $0,04/mes.
- De eso, **$0,032/cuenta es storage que persiste para siempre** aunque la cuenta no vuelva
  → hace falta política de dormancia (§6.4).
- Comparación con el statu quo: 1.000 DAU sin medidor ≈ **$513/mes** y sin techo.

**Por qué 6.000/día para el humano.** 30 minutos de tipeo continuo a 350 ms/bloque son
~5.140 bloques: 6.000 dejan ese hábito entero dentro de la cuota, con margen para el guardado
de bodies. El usuario de notas chicas (~170 ops/día) ni se acerca.

**Por qué 700/día para el agente.** Un comando de la CLI o una tool call del MCP es una
operación: 700/día alcanza para trabajo real y corta el bucle infinito antes de que queme
saldo. Los admins no tienen tope (D11).

**Por qué el muro de storage está en 100 MB y no antes.** Con texto no se llega nunca
(~50.000 notas); su función es cortar el abuso (un vault de adjuntos, un script), no
convertir. Y cuando se cruza, se rechaza **la escritura que cruza**, se nombra la nota más
pesada y se ofrece export. **Nunca se borra.**

### 2.4 Quién paga qué

| Situación | Paga |
|---|---|
| Edición propia dentro de la cuota | nadie (tu costo: ≤ $0,19/mes) |
| Edición propia pasada la cuota | el saldo del usuario |
| Lectura de un documento propio | nunca se cobra (D9) |
| Lectura de un link compartido | gratis (es barata y es el canal de adquisición) |
| Escritura de un invitado en un doc ajeno | **la cuota/saldo del dueño** (D7) |
| Edición propia pasada la cuota, con plan | la suscripción (D15/D18): sin débito |
| Escritura de un miembro del equipo en un doc del dueño | **la cuota/saldo del dueño**, atribuida al equipo (D14) |
| Agentes CLI/MCP | el saldo del que corre el agente (su uid), por operación real, **con o sin plan** |
| Sync de escritorio en modo pull/push | cuota/saldo del dueño, batcheado |
| Sync de escritorio realtime | saldo, **con o sin plan** (D1 + D4 + D16 + D19): `PRICES.read` ($0,30 / 100k eventos entregados); con saldo 0 responde `402` y el polling de respaldo sigue gratis (D9) |

Tope por documento: **5 personas, dueño incluido** (dueño + 4 invitados), para que un dueño
no hospede 50 personas gratis. Es el mismo número, contado igual, que los seats del plan
Equipo de $12 (D14/D18): un equipo completo entra en cualquier documento. Los documentos
compartidos antes del tope siguen funcionando y solo pueden achicar su lista
([`proxy.md`](proxy.md) §9).

### 2.5 ARPU y conversión (por qué el modelo es dual)

Con tarifas cost-plus el problema no es el costo: es el **ARPU**. Un humano intensivo (§2 de
`pricing.md`: 22 días activos, 30 min de tipeo por día) le cuesta a la app **$0,18/mes** y,
cotizado con el tarifario de §2.1, pagaría **~$0,80–1,20/mes** — y eso sin descontar la cuota
gratis, que se come casi todo. Un pack de $5 le dura de 4 a 6 meses. El prepago puro no cierra
por ingreso, no por margen.

Objetivo: **$500/mes brutos**, conversión **4 %** de MAU a pagos.

| Modelo | ARPU (pago/mes) | Pagos para $500 | MAU a 4 % |
|---|---|---|---|
| Prepago puro, humano intensivo a 350 ms | $1,22 | 409 | **10.225** |
| Prepago puro, humano intensivo a 600 ms (vigente) | $0,79 | 631 | **15.775** |
| **Suscripción individual (D15)** | **$5,00** | **100** | **2.500** |
| Plan de equipo, hasta 5 (D14/D18) | $12,00 por equipo | 42 equipos | — (depende del tamaño del equipo) |

El issue #10 citaba «~$1,10» como ARPU del prepago: es el rango de arriba redondeado. Con
cualquiera de los dos throttles hacen falta **más de 10.000 MAU**; con la suscripción, 2.500.

| Margen y costo | Valor |
|---|---|
| Costo del humano intensivo (`pricing.md` §2, conservador a 350 ms) | $0,18/mes |
| Margen bruto de la suscripción: ($5 − $0,18) / $5 | **96 %** |
| Neto del MoR (5 % + $0,50 → $4,25) menos costo | $4,07 (81 % del precio) |
| Cuenta gratis con los muros de storage y agentes al tope, uso humano típico (`pricing.md` §2.1) | **~$0,05/mes** |
| Cuenta gratis con además la escritura humana al tope todos los días | ~$0,21/mes |

Con 2.500 MAU, 2.400 gratis a ~$0,05 son ~$134/mes de costo contra $500 de ingreso; si todas
escribieran al tope humano (~$0,21), ~$511 — el techo teórico, no el caso esperado.

**Reproducible:** `node scripts/pricing-model.mjs` imprime los bloques «ARPU y conversión» y
«Cuenta gratis al tope» con estos mismos números (tarifario de §2.1, MoR de `pricing.md` §4B,
cuota de `src/lib/quota.ts`).

El negocio humano depende de convertir a la suscripción, no de que el uso pago se active; el
negocio de automatización depende de que el saldo sea fácil de cargar y de que el agente
consuma (que es lo esperado).

### 2.6 Plan Equipo: $12/mes hasta 5 personas (D14)

El cliente ideal no es quien toma notas solo: son equipos técnicos chicos (2–5), devs que
conectan Claude/Cursor a sus notas y freelancers con documentación viva. Cobrar por persona
($5 × 5) desincentiva invitar, y el loop viral vive de invitar. El plan es **precio plano**:
$12/mes hasta 5 personas, con seats reales.

| Pieza | Decisión |
|---|---|
| Documento | `teams/{ownerUid}`: `ownerId`, `memberIds[]`, `seatCount`, `plan: 'team'`, `priceUsd: 12`, `maxSeats: 5`, `subscription` (solo el proxy). Un equipo por dueño: el id es su uid, así el proxy no necesita un índice `profiles/{uid}.teamId`. |
| Quién paga | El dueño. El saldo prepago sigue siendo uno solo (`credits/{ownerUid}`); el equipo es la unidad de facturación, no una segunda billetera. |
| Atribución | Al abrir el checkout, el proxy escribe `credits/{ownerUid}.teamId = ownerUid`. Cada operación ya lee el saldo, así que el libro (`credits/{uid}/ledger`) y el recibo llevan `teamId` sin una lectura extra por operación. |
| Tope | 5 seats, validado en `firestore.rules` (`memberIds.size() <= 5`, `seatCount == memberIds.size()`, sin duplicados, dueño incluido) y en `server/src/teams.mjs`. El sexto se rechaza con `seat-limit`; no hay cobro que ajustar porque el precio es plano. |
| Checkout | `POST /v1/team/checkout` → suscripción recurrente de Polar (`POLAR_TEAM_PRODUCT_ID`). El webhook `subscription.*` activa/cancela el plan y es idempotente por `webhook-id`. El primer `order.paid` del plan **no** acredita saldo. |
| Revocar | Libera el seat en el acto. La persona conserva el acceso a lo compartido con ella de forma individual: los seats son facturación, no ACL. |

**Margen.** El peor caso medido ([`comercial-review.md`](comercial-review.md) §2: equipo de
5 con 5 activos, 20 h c/u) cuesta ≈ **$7,37/mes** en Firestore y paga **$12** → **38,6 %**
de margen. El caso típico (2 activos) cuesta ≈ $2,17 → 82 %. El precio plano es lo que hace
que invitar no cueste: el seat 5 no agrega precio, solo uso.

**Por qué no hay un contador de uso por equipo.** Escribir `teams/{id}/usage/{day}` en cada
operación agrega una escritura por operación (≈ $5,85/mes en el peor caso) y se come el
margen. La atribución va en el libro que ya se escribe cuando hay cobro, y el uso del equipo
es el de su pagador (`allowance/{ownerUid}`), que ya se cuenta.

### 2.7 Suscripción individual ($5/mes, D15)

El prepago puro funciona para agentes y automatizaciones, pero es antinatural para humanos:
obliga a recargar a mano y a vigilar un taxímetro mientras se escribe, y su ARPU no alcanza
(§2.5). La suscripción cubre **uso humano**; los **agentes y el sync realtime de escritorio
siguen en prepago por operación real** (D16), donde el consumo es variable y legítimo. Precio
de referencia del mercado: Obsidian Sync, $4–5/mes por usuario.

| | Sin plan | Con plan ($5/mes) |
|---|---|---|
| Escritura humana (`humanOps`) | 6.000/día y después saldo | **sin tope diario, sin débito** |
| Presencia y tiempo real | pago por uso (D1) | incluido |
| Colaboración | cuota/saldo del dueño (D7) | incluida |
| Sync realtime de escritorio (D4) | saldo | **igual**: saldo (D16; antes de D16 estaba incluido) |
| Operaciones de agente | 700/día y después saldo | **igual**: prepago, tarifario intacto |
| Storage | 100 MB | **igual**: 100 MB (es válvula antabuso, no gancho) |

**Dos planes**, mensuales y cancelables: individual (`SUBSCRIPTION_PRICE_USD = 5`,
implementado) y equipo (**$12 hasta 5 personas**, D14/D18, implementado: cada miembro tiene el
mismo alcance que el individual y el dueño del equipo paga; ver §2.6). No hay tiers: ningún plan
"incluye X" operaciones, apaga el medidor humano mientras esté activo.

Estados (los cuatro se evalúan contra `currentPeriodEnd`, que manda el proveedor en
absoluto — nunca se calcula sumando un mes de nuestro lado):

| Estado | Qué pasó | Acceso |
|---|---|---|
| `active` | pagando | sí, hasta `currentPeriodEnd` |
| `grace` | el último pago falló | sí, hasta `currentPeriodEnd` (el MoR reintenta) |
| `cancelled` | canceló | sí, **hasta `currentPeriodEnd`**; después cae |
| `expired` | terminó o se revocó | no: **degradación a la cuota gratuita**, nunca "sin acceso" (D9/D10) |

**Dónde vive el entitlement.** `profiles/{uid}.subscription` = `{ status, currentPeriodEnd,
provider, subscriptionId, cancelAtPeriodEnd, eventAt, updatedAt }`, escrito solo por el
webhook del MoR en una transacción con una marca de idempotencia
(`subscriptionEvents/{provider}_{eventId}`). Además viaja como **Custom Claim**
(`subscription`, `subscriptionUntil` en segundos epoch) para que el proxy lo lea del token ya
verificado **sin una lectura por operación**. El claim es absoluto: un token sin refrescar
caduca solo y no puede dar acceso de más. Un webhook duplicado no duplica el período, y uno
viejo que llega tarde no pisa el estado nuevo (`eventAt` fuera de orden se descarta).

**Techo antiabuso.** Las operaciones cubiertas tienen un límite por minuto
(`SUBSCRIBED_OPS_PER_MINUTE = 600`; un humano a 600 ms escribe ~100 bloques/min). Al cruzarlo
la operación **no se rechaza**: deja de estar cubierta y se cobra con la cuota y el saldo
como cualquier otra. El conteo es en memoria del proceso (no cuesta escrituras) y por eso es
aproximado entre instancias de Cloud Run: corta un bucle, no factura.

**Qué no cambia.** El muro de storage sigue en 100 MB para la cuenta **sin saldo** (es
antabuso); con saldo positivo la escritura pasa y el excedente se factura con la tarifa de
§2.1 (el cargo todavía no se debita). Las lecturas de los datos propios nunca se cobran
(D9), y **nada se borra** al vencer. Los agentes CLI/MCP y el sync realtime de escritorio no
miran la suscripción: su tarifario y su tope de 700/día son los mismos.

### 2.8 Qué sigue siendo cierto del modelo prepago puro

Para que nadie implemente contra texto superado: el modelo dual **cambia a quién se le cobra
qué**, no cómo se mide ni cuánto cuesta.

| Pieza | Estado | Dónde |
|---|---|---|
| Tarifario cost-plus por operación real | **vigente** (precio de la automatización y del excedente humano sin plan) | §2.1 |
| Cobro diario sobre lo que pasa la cuota | **vigente** para el saldo | §2.2 |
| Packs $5 / $20, piso $5, vencimiento 24 meses, sin recarga automática | **vigente** | §2.2, D17 |
| Cuota gratis diaria con contadores separados (100 MB, 6.000 humanas, 700 agente) | **vigente**; el muro de 100 MB corta solo **sin saldo**: con saldo positivo la escritura pasa y se factura (§2.7) | §2.3 |
| Proxy como único punto de medición y débito, `opId`, reserva por mensaje | **vigente** | §3 |
| Salvaguardas: throttle 600 ms, rate limit de agentes, techo antiabuso del plan, dormancia | **vigente** | `pricing.md` §5, §6 |
| Degradación a borrador local, nunca borrar, leer siempre (D9/D10) | **vigente** | §4 |
| «El prepago es el modelo único» / «no hay planes» | **superado** por D16/D18 | — |
| Pack de $1 como precio de entrada | **superado** por D17 | — |
| Sync de escritorio incluido en la suscripción | **superado** por D16 | — |
| Conversión estimada con ~$1,50 por cuenta paga (fee + uso) | **superado** por §2.5 | — |

---

## 3. Arquitectura: el punto único de control

### 3.1 Por qué Firestore no puede cobrar

1. **No hay evento por lectura.** No existe trigger, log ni export por lectura atribuible a
   un usuario. Las lecturas son el 30-40 % del costo y son inmedibles server-side.
2. **Las reglas no debitan.** No pueden leer un saldo mutable y descontarlo atómicamente por
   operación sin una lectura extra por request y sin carrera.
3. **Una Cloud Function por escritura cuesta más que la escritura.** A $0,40/1M invocaciones
   contra $0,09/1M escrituras, medir cuesta **4×** lo medido. Inservible en el hot path.
4. **El contador del cliente no sirve**: hoy el propio limitado escribe su contador
   (`firestore.rules:531-560`).

### 3.2 El choke point (D2)

> **Cerrar la escritura directa del cliente a datos de usuario** — `notes`, `body`,
> `updates`, `usage`, `credits` con `allow write: if false` — y mover esas escrituras a un
> **proxy propio** con service account.

Consecuencias, todas necesarias para D3:

- El metering deja de ser honor-system: **no hay camino alternativo**.
- Las **lecturas pasan a ser medibles**: el cliente no usa `onSnapshot` para bloques; el
  proxy le empuja updates y cuenta un read-equivalente por update entregado.
- El **storage pasa a ser exacto y atribuible**: el proxy escribe la nota y sabe los bytes
  por usuario; mantiene el agregado server-side (incrementa al escribir, decrementa al
  borrar).
- La **compactación se hace server-side** por inactividad, en vez de que cada cliente pague
  sus propios borrados (`provider.ts:406-445`).
- Las **rules quedan como defensa en profundidad** para caminos fríos (auth, listados,
  agentes REST); el proxy es la autoridad para datos de usuario.

### 3.3 Sustrato

| | Cloudflare Workers + Durable Objects + D1 | Cloud Run + y-websocket + Admin SDK |
|---|---|---|
| Costo por mensaje | $0,15/1M requests (+ duration) | ~$0,90/1M si escribe 1 doc por mensaje, o batch |
| Tipeo de 1.000 usuarios intensos (44 h/mes c/u ≈ 453M mensajes) | ≈ **$68/mes** + duration | ≈ **$408/mes** en escrituras |
| Reuso | reescribir ACL contra REST + JWT de servicio | reusa Node, Admin SDK y casi toda la lógica actual |
| Tiempo real | nativo (un objeto por documento) | WS propio, viable |

**Recomendación: Cloud Run primero.** Se reusa el código, escala a 0 y el contrato con el
cliente es el mismo que con Workers → la decisión es reversible. Workers/DO solo si el
costo por mensaje duele.

### 3.4 Contrato del canal (mínimo)

Un WebSocket por cliente, mensajes con `opId` (idempotencia), `kind` y `bytes`:

| `kind` | Qué hace el proxy | Qué cobra |
|---|---|---|
| `block` | Aplica el update Yjs al doc, lo persiste, lo difunde a los suscriptores | 1 escritura + N lecturas entregadas |
| `body` | Guarda markdown + metadatos de la nota (el batch que hoy hace `notes.ts:516`) | 2 escrituras |
| `presence` | Difunde sin persistir | 1 mensaje (lectura entregada por suscriptor) |
| `agent` | Ejecuta en nombre del uid del agente | operaciones reales |
| `sync-pull` / `sync-push` | Diff batcheado para el escritorio | 1 evento a `PRICES.read` + ops del lote (D19) |

Cada mensaje lleva `uid` del pagador resuelto por el ACL del documento (D7), no por el
remitente.

### 3.5 Datos y quién escribe cada cosa

| Documento | Escribe | Contenido |
|---|---|---|
| `allowance/{uid}/days/{YYYY-MM-DD}` | solo proxy | `humanOps` (alias `opsUsed`), `writes`, `deletes`, `quota`, `renewsAt` |
| `credits/{uid}` | solo servidor | `balanceUsd`, `totalToppedUpUsd`, `expiresAt` |
| `credits/{uid}/ledger/{id}` | solo servidor | entrada inmutable: cargo/recarga, motivo, `opId`, `writes`, `deletes`, `ops` |
| `proxyOps/{uid}_{opId}` | solo proxy | recibo de idempotencia: `writes`, `deletes`, `ops`, `expireAt` (+7 días, TTL de Firestore) |
| `credits/{uid}/topups/{id}` | el usuario (solicitud) | `amountUsd`, `status: pending` |
| `usage/{uid}/days/{YYYY-MM-DD}` | el cliente y el medidor de agentes | `humanOps`, `agentOps`, `writes`, `reads`, `deletes`, `storageBytes`: transparencia, nunca cobro |
| `profiles/{uid}` | el cliente (nombre) y **solo el proxy** (`subscription`) | `name` y el entitlement del plan (D15) |
| `subscriptionEvents/{provider}_{eventId}` | solo proxy | marca de idempotencia del webhook de suscripción |

`credits` es de solo lectura para el dueño (`firestore.rules`: el saldo lo escribe el servidor
con el Admin SDK). El débito ya lo hace el proxy.

### 3.6 Orden de decisión de una operación

```text
1. ACL: ¿puede este uid escribir este documento? (proxy, cacheado por doc)
2. Pagador: dueño del documento o remitente, según D7
3. Idempotencia: ¿opId ya aplicado? → responder ok sin cobrar
4. Suscripción: ¿el pagador tiene plan activo y está bajo el techo por minuto? → aplicar, NO debitar (D15)
5. Cuota: ¿humanOps + costo ≤ cuota gratuita? → aplicar, sumar, NO debitar
6. Saldo: ¿balanceUsd ≥ costo? (vencido cuenta como 0) → aplicar, debitar, escribir ledger
7. Ninguno: rechazar con estado explícito (free-exhausted | pay-exhausted)
            + reservar el cobro de la última operación en vuelo (nunca negativo)
```

La reserva por mensaje (paso 7) evita saldos negativos: se permite terminar la operación en
vuelo y se corta en la siguiente.

---

## 4. Estados de la app

| Estado | Disparador | Qué puede hacer el usuario | UI |
|---|---|---|---|
| `free` | dentro de la cuota | todo, en modo liviano | barra discreta en el diálogo de uso |
| `subscribed` | plan activo (D15) | todo, sin tope diario ni débito humano | «Plan activo hasta {fecha}» + gestión/cancelación |
| `free-exhausted` | `humanOps` al tope, día en curso | lectura cloud + escritura local | «Llegaste al tope de hoy. Se renueva a las 00:00 UTC, **o** pasá al plan de $5/mes.» (el saldo, desde $5, queda como segunda opción) |
| `low` | saldo < $1 | todo | aviso de saldo bajo + botón de recarga |
| `pay-exhausted` | saldo 0 | lectura cloud + escritura local | «Sin saldo» + export + cargar |
| `storage-over` | storage > 100 MB **y sin saldo** | lectura + export; se rechaza la escritura que cruza | nombra la nota más pesada, no borra |

**Invariantes, sin excepciones:**

1. Leer los datos propios siempre se permite (D9).
2. Nunca se borra nada por falta de pago (D9).
3. El corte siempre nombra **la fecha de renovación o el monto exacto** (D10).
4. El texto en vuelo nunca se pierde: va a un borrador local durable.
5. El corte se anuncia antes: al 80 % de la cuota.

### 4.1 El borrador local es prerequisito, no un extra

Para que D10 sea cierto hacían falta dos cosas. **Las dos están hechas** (issue #3):

- **Cola CRDT persistida.** `src/lib/collab/pendingQueue.ts` guarda en IndexedDB el documento y
  la cola sin confirmar; `provider.ts` la escribe en `pagehide`/`visibilitychange` y también
  mientras la cola no está vacía, y la rehidrata al abrir la nota. El registro se borra en
  cuanto el servidor confirma el bloque, así que nunca resucita texto ya sincronizado.
  Se guardan **dos** cosas y no solo la cola: los updates pendientes dependen de los items que
  sembró la sesión anterior, y esos items nunca llegan al servidor (sembrar es local), así que
  reproducir solo la cola sobre un documento recién sembrado no integraría nada. El estado
  completo es lo que devuelve el texto a la pantalla antes de cualquier lectura de red.
- **`navigator.storage.persist()`** al primer guardado, una sola vez por página
  (`src/lib/storagePersistence.ts`). El resultado se ve en Diagnóstico y decide el texto del
  estado: `syncStatus.ts` ya no dice «tus cambios se guardan acá» si el navegador no prometió
  conservarlos.

Y el mensaje: `transportError.ts` manda cualquier negación al texto «No tenés permiso para
editar esta nota». Cuando la negación venga por cuota o saldo, tiene que decir eso y ofrecer
la salida.

**Lo que ya existe y no alcanza.** El borrador de invitado (`src/lib/guestDraft.ts`:
título + cuerpo en `localStorage`, migración de una vía al entrar, `GuestDraftDialog`) es el
patrón correcto pero cubre otro caso: el visitante **sin sesión** que todavía no decidió
entrar. No cubre al usuario logueado que se queda sin cuota (que necesita el texto de *su*
nota, con su `id` y su `etag`, no un borrador suelto) ni la cola CRDT.

---

## 5. Clientes

### 5.1 Web

- Modo liviano (gratis): sin presencia, debounce de bloque 1.200-2.000 ms, sin compactación
  del cliente.
- Modo live (saldo, plan o admin): presencia, 600 ms, cursores, compactación durante la
  edición.

> **Cómo se decide el modo.** Lo informa `/v1/account`. La sesión arranca en liviano y, si esa
> llamada falla, se repite a los 2, 5 y 15 s; después, cada vez que la persona vuelve a la
> pestaña o recupera la conexión. Un fallo transitorio no deja sin tiempo real a quien paga.

### 5.2 Sync de escritorio (D4)

- Deja de hacer `pull` + `push` cada 15 s contra Firestore: se suscribe al mismo canal.
- Cada evento `note` entregado por el canal SSE (`GET /v1/sync/events`) se debita a
  `PRICES.read` ($0,30 / 100k eventos) del saldo del dueño, con o sin plan (D19). Los
  heartbeats, `retry` y reconexiones cuentan 0. El débito se vuelca batcheado por conexión
  (cada 100 eventos, cada 5 min o al cerrar); `usage/{uid}/days/{YYYY-MM-DD}` suma
  `syncEvents` para transparencia.
- Con saldo 0: `GET /v1/sync/events` responde `402` y el escritorio vuelve al polling de
  respaldo de 15 s, que sigue siendo gratis (D9). El push mantiene su comportamiento: **sigue
  escribiendo archivos**, deja de subir, el ícono de bandeja dice «sin saldo» y los pendientes
  quedan en `.firemd/manifest.json`. Los conflictos (`.conflicto-AAAA…`) ya funcionan y se
  reusan tal cual.
- Efecto bueno: un pull pasa de N lecturas de Firestore a 1 evento del proxy → el realtime se
  vuelve **más barato** que el polling actual.

> **Estado (ticket #18 / #54).** La fase 1 está hecha: el push escribe por
> `POST /v1/notes/{id}/body` con `opId` y `expectedVersion`, así que funciona con
> `config/proxy.enforced` y se mide (cuota o saldo del dueño, D16). Un `402` no toca el
> archivo local: lo deja `pending` en `.firemd/manifest.json` y la bandeja dice «sin cuota /
> saldo» hasta que se renueve o llegue el saldo. La fase 2 (#54) agrega el canal SSE
> `GET /v1/sync/events` con la tarifa D19 (`PRICES.read` por evento entregado, volcado
> batcheado) y fallback automático al polling de 15 s (gratis, D9) ante `402`, `404` o error
> de red.

### 5.3 CLI / MCP

- Token propio de agente, todas las operaciones por el proxy → el número de ops deja de ser
  falsificable y el rate limit pasa a ser server-side (`agent/rate-limit.mjs` queda como
  segunda línea).

---

## 6. Antabuso y fraude

1. **Cuenta de Google gratis → cuentas múltiples.** Mitigación: la cuota gratuita exige
   `emailVerified` en el token (aplicado en `server/src/auth.mjs` y `server/src/core.mjs`:
   `403 email-not-verified` sin saldo pago); el proxy recibe la señal de device/IP (bloqueo
   manual, no automático) y aplica rate limiting por UID/IP (`server/src/rateLimit.mjs`).
2. **Farming de invitados**: no rinde, porque el invitado paga con el saldo del dueño (D7).
3. **App Check aplicado** (`src/firebase.ts` lo difiere en modo *monitor*; con
   `VITE_APPCHECK_ENFORCE=true` se inicializa al arranque): el plan de paso a *enforced*
   tras E2/E4/D4 está documentado en [`proxy.md`](proxy.md) §9.
4. **Dormancia**: 12 meses sin actividad y sin saldo → mail con export → borrado. Sin esto,
   el stock de 100 MB × N crece para siempre.
5. **Reserva por mensaje**: nunca quedan saldos negativos.
6. **Tope de personas por documento** (5, dueño incluido; alineado en `firestore.rules` y
   `teams/{ownerUid}`)
   y rate limiting en billing/notas (`429 Too Many Requests`).

---

## 7. Migración por etapas

| Etapa | Qué | Depende de | Tamaño |
|---|---|---|---|
| **E0** | P0 de datos: cola CRDT persistida, `persist()`, estados `free-exhausted`/`storage-over`, mensajes correctos, import idempotente por `id` del manifest | nada (valor por sí solo) | M |
| **E1** | Proxy para el canal caliente de **una nota**: bloques + body + presencia, con `opId` e idempotencia | D2 | L |
| **E2** | Cerrar escrituras directas (`allow write: if false`) → el proxy es el único escritor | E1 | M |
| **E3** | `allowance` + débito + ledger + reserva por mensaje + aviso de saldo bajo | E2 | M |
| **E4** | Agentes CLI/MCP por el proxy; rate limit server-side | E3 | S/M |
| **E5** | Storage exacto y compactación server-side | E2 | M |
| **E6** | Checkout MoR (packs $5/$20, cargo diario, vigencia 24 meses, factura) | E3 | L |
| **E7** | Retirar `entitlements`/`hasPaidPlan`/`UpgradeDialog`; reescribir el copy de "gratis para siempre" | E3, E6 | S |

**Estado observado en el árbol de trabajo (23-nov-2026).** E7 está hecha: `entitlements` y
`UpgradeDialog` se eliminaron y compartir ya no pide plan. También está el modo invitado
(`src/lib/guestMode.ts`, `localStore.ts` con el workspace completo en `localStorage` y
migración al entrar; el visitante corre el mismo `AppTree`, sin editor propio). La contabilidad ya es diaria: `usage/{uid}/days/{YYYY-MM-DD}`, cuota
diaria, `dailyCharge()` y admin sin tope. De E0 faltaban la cola CRDT persistida y
`storage.persist()`; las dos están hechas después (ver §4.1 y la actualización de abajo).

**Actualización 24-nov-2026.** E1, E3 y E6 están implementados en `server/` y el cliente
escribe por el proxy cuando `VITE_PROXY_URL` está configurado (ver [`proxy.md`](proxy.md)):

- **E1 (parcial)**: `POST /v1/notes/{id}/blocks` y `/body`, con `opId`, ACL, cobro y escritura
  en una sola transacción. Presencia y compactación siguen del lado del cliente.
- **E2**: las rules ya aceptan el corte, apagado por defecto (`config/proxy.enforced`). Solo
  cubre bloques y `body` update; prenderlo exige mover antes la compactación al proxy.
- **E3**: `allowance/{uid}/days/{d}` + débito del saldo + libro inmutable + reserva por
  operación + aviso de saldo bajo. El cliente lee la cuota del servidor y muestra el cargo con
  esos números.
- **E6**: checkout de Lemon Squeezy y webhook firmado que acredita saldo (packs $5/$20,
  vencimiento 24 meses). Falta cargar las claves del MoR.

Lo que sigue afuera del medidor: presencia, compactación, agentes CLI/MCP (E4) y el sync de
escritorio (D4).

**Actualización (issue #3).** Los dos ítems de datos de E0 ya no están pendientes: la cola
CRDT se persiste en IndexedDB y `storage.persist()` se pide al primer guardado (§4.1). Lo que
queda de E0 son los estados `free-exhausted`/`storage-over`, los mensajes de corte y el import
idempotente por `id` del manifest.

E0 se puede hacer **hoy** y no depende de ninguna decisión pendiente: arregla pérdida de
datos real (la cola en memoria) y es la base de D10. E1 arranca con el proxy en Cloud Run
(D12).

---

## 8. Slice mínimo verificable

Un solo escenario end-to-end, en este orden. Es el criterio de aceptación de E1-E3.

| # | Escenario | Se verifica |
|---|---|---|
| 1 | Usuario nuevo escribe 30 mensajes | `allowance.humanOps` sube por el proxy; `credits` no se toca |
| 2 | Llega al tope a mitad de tipeo | la nota pasa a «borrador local», **el texto sigue visible**, y tras reload sigue ahí |
| 3 | Cambia el día | el borrador se sincroniza sin duplicar; `humanOps` arranca en 0 |
| 4 | Carga $5 a mitad de mes | el texto se sube; el conflicto se resuelve por el `etag` del manifest, no por «el último gana» |
| 5 | Segundo usuario abre el link y escribe | se debita la cuota/saldo **del dueño**; el invitado no ve muro |
| 6 | Cliente directo intenta escribir una nota | falla: `allow write: if false`. Solo el proxy escribe |
| 7 | Un agente en bucle hace 700 tool calls | se corta en `agentOps` sin tocar `humanOps` ni el saldo humano |
| 8 | Una cuenta con plan escribe 1 h seguida | `humanOps` no se mueve ni hay débito; el agente de la misma cuenta sigue pagando prepago |
| 9 | El webhook de suscripción se entrega dos veces | el período queda en el mismo instante; no se duplica ni se extiende |

Sin el 6, la cuota es una sugerencia. Sin el 2 y el 3, se pierden datos.

---

## 9. Riesgos aceptados

- **Un servicio propio que mantener**: deploy, uptime, logs. Es el precio de facturar de verdad.
- **La ACL se implementa una vez en el proxy** (reusando `acl.ts`) y las rules pasan a ser
  defensa en profundidad: dos lugares que mantener coherentes.
- **Latencia extra** en el hot path: un WS al proxy en vez de directo a Firestore. Probablemente
  *menor* que los 417 ms medidos hoy, porque desaparece el round trip del listener.
- **El copy cambia de promesa**: «gratis para siempre» → «cuota gratuita + local para
  siempre». Mejor producto, peor marketing: hay que reescribir `UpgradeDialog.tsx` y el README.
- **El cargo diario no tiene piso fijo**: quien usa poco dentro de la cuota no paga nada, y
  el ingreso depende de que el uso pago se active. Es más justo y más difícil de proyectar.
- **Dependencia del MoR** para cada compra manual: el checkout tiene que ofrecer montos
  arbitrarios y packs; no hay mandato de tarjeta que lo haga desatendido.
- **El plan mensual reintroduce un cargo fijo** que D3/D5 habían retirado. Se acepta porque
  es la única forma de que el uso humano junte ARPU (§2.5, D16). La cuota gratis sigue siendo
  la puerta de entrada y nunca se corta la lectura; el riesgo es que el corte de cuota se lea
  como paywall.
- **El sync de escritorio con plan sigue pagando saldo** (D16): quien paga $5 puede esperar
  que «sync» esté incluido. El copy del plan tiene que nombrarlo como automatización.
- **El claim tarda hasta una hora** en llegar al proxy si el cliente no refresca el token (la
  app lo fuerza al volver del checkout). Mientras tanto el plan no cobra de menos: cae en la
  cuota gratuita, nunca en un rechazo.

---

## 10. Lo que NO se hace

- **No** se implementa el corte en `firestore.rules` como primer paso (el orden que proponía
  `pricing.md` §7.5). El primer corte de esta app sería el primer servidor que dice «no»; sin
  borrador local es una feature de pérdida de datos.
- **No** se mide con una Cloud Function por escritura: cuesta 4× lo medido.
- **No** se migra el canal caliente a RTDB ahora: el bloqueo son las reglas, no el precio
  (`sync-algorithms.md` §11), y el proxy ya resuelve el costo.
- **No** se agrega metering al escritorio en modo local: ese es el modo `local-only`, y es
  gratis a propósito.
- **No** se vende storage como gancho: el muro no se toca con texto.

---

## 11. Decisiones abiertas

| # | Pregunta | Dueño | Estado |
|---|---|---|---|
| 1 | ¿Cloud Run (rápido) o Workers/DO (más barato por mensaje)? | técnico, reversible | **Cloud Run** (D12). |
| 2 | ¿100 MB o menos para el muro de storage? | producto | Adoptado 100 MB (D6). |
| 3 | ~~¿El fee de $0,50 aplica a toda cuenta con saldo o solo a la que tuvo actividad?~~ | producto/financiero | **Resuelto**: no hay fee mensual; se cobra por día el uso sobre la cuota. |
| 4 | ¿12 meses de dormancia es razonable antes de borrar? | legal/producto | Pendiente. |
| 5 | ¿Qué pasa con las cuentas que hoy tienen `entitlements.plan = 'paid'`? | producto | **No hay**: la app no está en producción (D13). |
| 6 | ¿El invitado de un link de **escritura** cuenta para el tope de 5 aunque no tenga cuenta? | producto | Pendiente. |
| 7 | ¿El plan Equipo incluye el uso de los 5 seats o solo los seats? | producto | **Incluye el uso**: el dueño paga todo (D14); el precio plano cubre el peor caso medido con 38,6 % de margen. |
| 8 | ¿Se publica el tarifario por operación o se traduce a "horas de edición" para el usuario? | marketing | Pendiente. |

---

## 12. Deriva de documentación

Este documento **reemplaza**:

- `pricing.md` §4 (modelo comercial: flat $4/$12 + créditos) → modelo dual (D16): cuota
  gratis + suscripción $5/$12 para humanos, tarifario prepago para automatización.
- `pricing.md` §7 pasos 4-6 (orden: cuota antes que medición server-side) → el proxy es la
  medición, y va antes de cualquier cobro.
- `roadmap.md` §4 «Cuota y créditos» (free tier permanente 250 MB / 10k agentes) → cuota
  diaria 100 MB + 6.000 ops humanas + 700 de agente, separadas.
- `comercial-review.md` §2 tabla de márgenes con precio flat $4/$12 → suscripción $5/$12
  para humanos y tarifario por uso para automatización (§2.5 tiene el ARPU).
- El propio §2 de este documento en su versión de noviembre (prepago puro, pack de $1,
  conversión a ~$1,50 por cuenta) → §2 dual; qué sigue vigente está en §2.8.

Lo que **sigue vigente** de `pricing.md`: §1 tarifas, §2 medición del costo por usuario (y
§2.1, costo de la cuenta gratis), §3 discrepancias, §4B margen por pack, §4E suscripción, §5
salvaguardas (§5.1 throttle) y §6 medición. Y de `comercial-review.md`: §1 bloqueantes
(Stripe no opera en UY), §3 legal/impuestos.
