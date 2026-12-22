# Costos de Firestore y modelo de precios — FireMD

**Estado**: propuesta. El cobro no está implementado; la medición y la UI sí (ver §6).
**Modelo comercial superado**: §4 y §7 los reemplaza
[`prepaid-usage-model.md`](prepaid-usage-model.md) §2 con el **modelo dual** (D16): cuota
gratis diaria + suscripción $5/mes ($12 equipo hasta 5) para uso humano, y prepago por
operación real para uso automatizado (CLI/MCP, sync realtime de escritorio), con piso de
compra de $5. El prepago puro **no** es el modelo vigente. Este documento sigue siendo la
fuente de los costos (§1-§3), de la medición (§6) y de las salvaguardas (§5).
**Fecha**: 22-nov-2026. **Actualizado**: 21-dic-2026 (throttle del CRDT medido y decidido
en 600 ms, §5.1) y 21-dic-2026 (modelo dual, §2.1 costo de la cuenta gratis, §4 y §7
superados; issue #10). **Fuente de los números**: `scripts/pricing-model.mjs`
(reproducible con `node scripts/pricing-model.mjs`; no depende de Firebase).

Este documento fija dos cosas: (1) cuánto cuesta operar la arquitectura actual en
Firestore Standard (US), y (2) qué se cobra y a quién. El punto 2 no se puede ejecutar
todavía porque falta medición confiable del lado servidor (§6).

---

## 1. Tarifas y cuota gratuita

Región **US** (`us-central1` / `nam5`). En `southamerica-east1` (São Paulo) las
operaciones cuestan ~50–60 % más: la base queda en US, como está hoy.

| Concepto | Cuota gratis (proyecto) | Precio excedente | Nota para FireMD |
|---|---|---|---|
| Escrituras | 20.000 / día | **$0,09 / 100k** ($0,90 / 1M) | Cada bloque del CRDT (throttle 600 ms, §5.1), cada guardado de nota y cada heartbeat de presencia es 1 escritura. Es el costo dominante. |
| Lecturas | 50.000 / día | **$0,03 / 100k** ($0,30 / 1M) | Listeners `onSnapshot`, apertura de notas, `get()` de reglas y los `ls`/`find` de agentes. |
| Borrados | 20.000 / día | **$0,01 / 100k** ($0,10 / 1M) | Compactación de la subcolección `updates` y borrado de notas. |
| Almacenamiento | 1 GiB total | **$0,15 / GiB-mes** | ~4.000 notas markdown al límite de 250 KB, o ~1.700 lienzos de 600 KB, por GiB. |
| PITR | sin cuota | **$0,15 / GiB-mes** | Activo en producción (README §Operación). |
| Backup | sin cuota | **$0,03 / GiB-mes** | Activo en producción. |
| Egress | 10 GiB / mes | **$0,12 / GiB** | Markdown comprimido: consume poco. |
| Auth / Hosting | 50.000 MAU / 10 GiB | gratis hasta escalar | Login con Google sin costo hasta 50k MAU. |

La cuota de operaciones es **por día y por proyecto**, no por usuario. La de storage y
egress es mensual. Eso importa: el free tier se consume entre todos los usuarios a la
vez, así que el costo marginal de un usuario no es cero hasta agotar la cuota del día.

---

## 2. Costo por usuario y por flota

Perfil simulado: usuario intensivo, 22 días activos/mes, 30 min de tipeo real por día,
colabora con una persona y corre ~100 comandos de agente CLI/MCP por día. 20 MB de
notas + historial.

El script corre dos juegos de supuestos sobre el mismo modelo:

- **base** — las premisas del documento original (2 escrituras/s, heartbeat 20 s).
- **code** — las constantes reales del código cuando se hizo este diagnóstico (throttle
  350 ms → 2,86 escrituras/s, heartbeat 10 s, borrados de compactación, guardados de nota y
  escrituras del medidor). El throttle vigente es 600 ms: su costo está en §5.1 y en la
  tabla de sensibilidad de `scripts/pricing-model.mjs`.

| | base | code (real) |
|---|---|---|
| Escrituras / día | 4.100 | 6.332 |
| Lecturas / día | 5.300 | 6.093 |
| Borrados / día | 3.600 | 5.144 |
| **Costo bruto usuario/mes** | **$0,1271** | **$0,1799** |
| — escrituras | $0,0812 | $0,1254 |
| — lecturas | $0,0350 | $0,0402 |
| — borrados | $0,0079 | $0,0113 |
| — storage | $0,0030 | $0,0030 |
| **100 DAU/mes (neto de cuota)** | **$16,02** | **$23,22** |
| Operaciones facturables (100 DAU) | 11,7M writes · 14,4M reads · 10,2M deletes | 18,4M writes · 16,8M reads · 14,8M deletes |

Salida literal del script:

```text
[base] usuario intensivo/mes: $0.1271
  writes=$0.0812 reads=$0.0350 deletes=$0.0079 storage=$0.0030
  100 DAU/mes (neto de cuota): $16.02
[code] usuario intensivo/mes: $0.1799
  writes=$0.1254 reads=$0.0402 deletes=$0.0113 storage=$0.0030
  100 DAU/mes (neto de cuota): $23.22
1M writes=$0.90 1M reads=$0.30 1M deletes=$0.10
Margen con $5/1M operaciones: reads 94%, writes 82%
Storage: costo $0.33/GiB-mes, precio $0.50 -> margen 34%
```

**Por qué el modelo original subestima ~40 %** (detalle en §3):

1. El comentario dice "throttle 350 ms (~2,8 writes/s)" pero después calcula con
   **2 writes/s**. El código usaba 350 ms cuando se hizo este diagnóstico (`FLUSH_MS`, hoy
   600: §5.1): 1.800 s / 0,35 = 5.143 bloques, no 3.600.
2. El modelo asume heartbeat de presencia cada **20 s**; el código usa **10 s**
   (`awareness.ts:30`): 720 escrituras/día en 2 h, no 360.
3. No cuenta los **guardados de nota** (debounce 1,2 s en `NotePane.tsx:147-154`): cada uno
   escribe 2 documentos (`body/main` + `notes/{id}`).
4. No cuenta el **propio medidor de uso**: 1 escritura cada 30 s por editor activo
   (`CollaborativeEditor.tsx:80-92`).
5. No cuenta los **borrados reales** de la compactación (borra todos los bloques
   aplicados, `provider.ts:423-427`).

El orden de magnitud se mantiene: un usuario intensivo cuesta **centavos**, y 100 DAU
cuestan **decenas de dólares**, no cientos. El riesgo financiero no está en el usuario
humano: está en el agente en bucle y en el free tier sin medidor.

### 2.1 Costo de una cuenta gratis al tope

La cuota diaria por cuenta (`src/lib/quota.ts`: 100 MB, 6.000 ops humanas, 700 de agente),
cotizada a costo durante 30 días. Salida de `node scripts/pricing-model.mjs`:

| Muro | Al tope | Costo/mes |
|---|---|---|
| Storage 100 MB con PITR + backup ($0,33/GiB-mes) | stock | $0,032 |
| Agentes 700 ops/día (21.000 escrituras) | $0,09/100k | $0,019 |
| Humano típico ~170 ops/día | $0,09/100k | $0,005 |
| **Cuenta gratis con storage y agentes al tope** | | **~$0,05** |
| Humano al tope 6.000 ops/día (en vez del típico) | $0,09/100k | $0,162 → total **~$0,21** |

```text
Cuenta gratis al tope (30 días):
  storage 100 MB $0.032 + agentes 700/día $0.019 + humano típico 170/día $0.005 = $0.056
  con escritura humana al tope (6.000/día, $0.162): $0.213
```

Es lo que cuesta cada MAU que no paga; el ARPU que lo cubre está en
[`prepaid-usage-model.md`](prepaid-usage-model.md) §2.5.

---

## 3. Discrepancias entre el modelo y el código

| # | Modelo dice | El código hace | Efecto |
|---|---|---|---|
| 1 | 2 escrituras/s | 2,86/s (`FLUSH_MS = 350` en el diagnóstico; hoy 600, §5.1) | +43 % de bloques |
| 2 | Heartbeat 20 s | 10 s (`HEARTBEAT_MS = 10_000`) | +100 % de presencia |
| 3 | 3.600 borrados/día | Borra todos los bloques aplicados al compactar | Borrados ≈ escrituras de bloque |
| 4 | Compacta cada 40 bloques o 160 KB | Además compacta por inactividad a los 5 min (`COMPACT_IDLE_MS`) | Manifiestos extra al cerrar sesión |
| 5 | Costo = escrituras + lecturas | `estimateCost()` solo suma reads y writes (`usage.ts:43-44`) | El costo mostrado omite deletes, storage y egress |
| 6 | Cuota gratis por proyecto | No hay contabilidad de cuota ni tope en el cliente | El free tier se consume sin aviso |
| 7 | Egress $0,12/GiB | `bytesRead`/`bytesWritten` se miden pero no se cotizan | Egress no aparece en el costo |
| 8 | PITR + backup | Activos en producción (README), fuera del modelo | +$0,18/GiB-mes no contabilizado |

Nota menor: las reglas hacen `get()` de la nota y del entitlement. Cada `get()` en
reglas se factura como lectura (cacheada por request), así que abrir una nota puede
costar 1 lectura más de las que cuenta el modelo.

Las filas 2, 3, 4, 5, 7 y 8 ya están corregidas en el medidor: cuenta borrados y
manifiestos, presencia, prorratea storage/PITR/backup/egress y usa un bucket mensual. La
tabla queda como registro del diagnóstico original, no como estado actual.

---

## 4. Modelo comercial (superado: registro + §4B, §4D y §4E vigentes)

> **Superado por el modelo dual** ([`prepaid-usage-model.md`](prepaid-usage-model.md) §2, D1,
> D3, D6, D15-D18). Ni la «cuota permanente + saldo» de abajo ni el prepago puro que la
> reemplazó en noviembre son el modelo vigente:
>
> - **Uso humano**: cuota gratis **diaria** (100 MB + 6.000 operaciones humanas) y, pasada,
>   **suscripción $5/mes** individual (§4E, implementada) o **$12/mes equipo hasta 5**
>   (§4C, implementada; D14/D18). El tiempo real es parte del uso humano: la «colaboración
>   ilimitada» de §4A ya no es gratuita sin tope.
> - **Uso automatizado** (CLI/MCP y sync realtime de escritorio): 700 ops de agente gratis por
>   día y después **saldo prepago** por operación real, cobrado **por día** a tarifario.
> - **Piso de compra $5** (D17): packs $5/$20, sin pack de $1 (§4B), vencimiento 24 meses.
> - Por qué: el humano intensivo cuesta $0,18/mes y a tarifario pagaría ~$1/mes; con
>   suscripción el ARPU es $5 y $500/mes piden ~2.500 MAU en vez de >10.000 (§2.5 del otro
>   documento).
>
> Siguen vigentes de esta sección: §4B (margen neto por pack), §4D (proveedor) y §4E
> (suscripción). §4A y §4C quedan como registro de la decisión anterior.

**Decisión:** cuota gratuita permanente + saldo prepago con top-up. La edición humana no
se cobra; se cobra el volumen (agentes, storage extra, historial). Ver §6 para lo que ya
está implementado.

El costo marginal es tan bajo que **no conviene poner barrera de pago en la edición
humana**: mata la adopción y el loop viral de compartir links. Se monetiza lo que
escala por volumen o automatización.

### A. Cuota gratuita permanente (sin tarjeta)

- Notas y carpetas ilimitadas, hasta **250 MB** de almacenamiento total (costo real
  máximo ~$0,04/mes).
- Colaboración en tiempo real ilimitada (o 3–5 editores por documento).
- **10.000 operaciones de agente/mes** (CLI/MCP). Costo < $0,01/mes por usuario; deja
  probar la integración con Claude/Cursor/OpenClaw sin fricción.

### B. Saldo prepago (packs que no vencen)

- Packs de **$5 o $20**, sin recarga automática: la app avisa cuando el saldo baja de $1.
  El piso de compra es **$5** y se puede cargar cualquier monto entre $5 y $100.
- Tarifas en la página de uso:
  - **Operaciones de agente: $0,50 / 100k** ($5 / 1M). Margen bruto 82 % (si son
    escrituras) a 94 % (si son lecturas).
  - **Almacenamiento extra: $0,50 / GB-mes** sobre los 250 MB gratis. Costo con PITR +
    backup: $0,33/GiB-mes → margen 34 %.
  - Historial extendido / snapshots / exportación automática: micro-cargo o
    desbloqueado con saldo cargado.

#### Margen neto por pack

Polar cobra **5 % + $0,50 por transacción**. Neto por pack, antes del costo de servir:

| Pack | Fee del MoR | Neto | Margen |
|---|---|---|---|
| $1 (retirado) | $0,55 | $0,45 | 45 % |
| **$5** | $0,75 | **$4,25** | **85 %** |
| **$20** | $1,50 | **$18,50** | **92,5 %** |

Un pack de $1 deja menos de la mitad y entrena el hábito de recargar de a $1: es costo de
adquisición disfrazado de producto. Se retiró (ticket #6); $5 es el punto donde el fee fijo
deja de comerse el margen y $20 el que lo sostiene.

### C. Plan Equipo: $12/mes hasta 5 personas (D14)

El gating por plan de `UpgradeDialog`/`entitlements` se retiró (D8): compartir y agentes son
gratis. El plan flat que queda es el **Equipo**, explícito y con seats reales: **$12/mes
hasta 5 personas**, precio plano (no $5 × persona). El dueño paga el uso de todos; el tope
de 5 se valida en `firestore.rules` y en `server/src/teams.mjs`, y el sexto seat se rechaza
con `seat-limit` sin cobrar de más. El primer `order.paid` de la suscripción no acredita
saldo: el plan se activa con `subscription.*`.

Margen: el peor caso medido (§2 de [`comercial-review.md`](comercial-review.md): 5 activos,
20 h c/u) cuesta ≈ $7,37/mes → **38,6 %**; el caso típico (2 activos) cuesta ≈ $2,17 → 82 %.
El diseño completo está en [`prepaid-usage-model.md`](prepaid-usage-model.md) §2.6.

### D. Proveedor de pagos

Stripe no opera desde Uruguay. Opciones: Merchant of Record (Paddle / Lemon Squeezy /
Polar, ~5 % + $0,50, resuelve IVA) o MercadoPago / dLocal local. El fee fijo hace caro
cualquier pack chico: en $2 se lleva 30 % (MoR), en $5 baja a 15 % y en $20 a 7,5 %. Por
eso el piso quedó en **$5** y los packs son **$5 / $20** (§B).

### E. Suscripción individual ($5/mes) — D15

El prepago puro es correcto para agentes y hostil para humanos: recargar a mano y mirar un
taxímetro mientras se escribe no es un producto, es una planilla. Por eso el **uso humano**
tiene una segunda puerta: **$5/mes**, mensual, cancelable, sin tiers (D15 de
[`prepaid-usage-model.md`](prepaid-usage-model.md)).

- **Qué cubre:** escritura humana sin tope diario ni débito, presencia/tiempo real y
  colaboración.
- **Qué no cubre:** operaciones de agente y sync realtime de escritorio (siguen en prepago
  por operación real, D16) ni storage (los 100 MB siguen igual: son válvula antabuso, no
  gancho comercial).
- **Estados:** activa, en gracia (pago fallido, con acceso), cancelada (con acceso hasta
  `currentPeriodEnd`) y vencida. Al vencer **degrada a la cuota gratuita**, nunca a «sin
  acceso»: leer y exportar sobreviven y no se borra nada (D9/D10).
- **Precio de referencia:** Obsidian Sync, $4–5/mes por usuario. El costo real de la cuenta
  intensa es $0,18/mes (§2), así que el margen bruto del plan es **96 %**; neto del fee del
  MoR ($4,25) quedan $4,07 por usuario, 81 % del precio.
- **Plan de equipo:** $12/mes hasta 5 personas (D14/D18, §4C: seats, tope en reglas,
  checkout recurrente y atribución), mismo alcance por miembro.
- **Mecánica de cobro:** producto recurrente en Polar junto a los packs de saldo. El webhook
  `subscription.*` escribe `profiles/{uid}.subscription` y el Custom Claim; el proxy no cobra
  ni consume cuota para escritura humana mientras el plan esté vigente, con un techo
  antiabuso de 600 operaciones/minuto.
- **Lugar en el modelo:** es la puerta paga del uso humano (D16), no un extra opcional. La
  cuota gratuita sigue siendo la entrada; el saldo prepago es el único camino de la
  automatización y una segunda opción para el excedente humano sin plan.

---

## 5. Salvaguardas financieras

1. **Throttle del CRDT**: **600 ms**, decidido con medición (§5.1). Es la única palanca
   que no cuesta ni UX ni infraestructura.
2. **Rate limit por minuto en CLI/MCP**: hoy no existe. Un agente en bucle haciendo
   `find`/`patch` puede quemar el saldo en minutos. Default 60 req/min, configurable.
3. **Cuota cacheada en el cliente/reglas**: no hacer una lectura extra por tecla. El
   estado de cuota/tier va en `profiles/{uid}` o en Custom Claims (viajan en el JWT y
   se leen en reglas sin lectura extra).
4. **Tope duro de gasto**: un presupuesto de Firebase avisa pero no corta. Para el free
   tier hace falta un tope real (contador del servidor o límite por reglas).

### 5.1 Throttle del CRDT: 600 ms, medido

`FLUSH_MS` (`src/lib/collab/provider.ts`, constante `DEFAULT_FLUSH_MS`) es el número del
sync al que es proporcional el costo de una sesión de tipeo: cada flush es un bloque
escrito y, cuando la compactación lo poda, un borrado. El reporte pedía subirlo a 500–600 ms
«sin que se note». Se midieron los dos lados.

**Latencia observable.** Suite real de dos clientes contra el emulador
(`npm run bench:sync`, `tests/sync.bench.test.ts`): 8,4 s de tipeo (200 ráfagas cada 40 ms)
con la única vía de sync siendo Firestore, y se registra `firstRemoteEditMs`, el primer edit
visible en el otro cliente — el caso peor, porque es el primer golpe después de una pausa.
Tres corridas por valor; la mediana es la que se cita.

| `FLUSH_MS` | primer edit remoto | corridas | Δ vs 350 | bloques en 8,4 s | ritmo que ve el otro |
|---|---|---|---|---|---|
| 350 | **468 ms** | 466 / 468 / 474 | — | 23 | 2,7 bloques/s |
| 500 | **624 ms** | 598 / 624 / 631 | +156 ms | 16 | 1,9 bloques/s |
| 600 | **719 ms** | 712 / 719 / 724 | +251 ms | 14 | 1,7 bloques/s |

El emulador aporta ~118 ms de transporte (468 − 350): escribir, que el listener lo entregue y
que el editor lo pinte. La corrida con la constante ya en 600 ms y sin override dio 685 ms y
14 bloques, con `converged: true`; entrar a la nota en frío bajó de 24 a 15 lecturas, porque
la bitácora tiene menos bloques.

Comandos:

```bash
VITE_SYNC_FLUSH_MS=350 BENCH_OUT=/tmp/350.json npm run bench:sync
VITE_SYNC_FLUSH_MS=500 BENCH_OUT=/tmp/500.json npm run bench:sync
VITE_SYNC_FLUSH_MS=600 BENCH_OUT=/tmp/600.json npm run bench:sync
node scripts/pricing-model.mjs
```

`VITE_SYNC_FLUSH_MS` lo lee solo el bench (el provider lo valida y cae al default si no es un
número positivo); ningún build lo define. El bench falla si el valor pedido no llegó al
transporte, así que las tres filas son de la constante que dicen ser.

**Costo.** `node scripts/pricing-model.mjs`, usuario intensivo (§2), con el throttle como
único parámetro:

| `FLUSH_MS` | bloques/día | writes/día | deletes/día | $/usuario-mes | 100 DAU/mes | Δ factura |
|---|---|---|---|---|---|---|
| 350 | 5.143 | 6.332 | 5.144 | $0,1799 | $23,22 | — |
| 500 | 3.600 | 4.750 | 3.601 | $0,1350 | $17,10 | −25,0 % |
| 600 | 3.000 | 4.135 | 3.001 | $0,1175 | $14,72 | −34,7 % |

**Criterio y decisión.** *El valor más alto que deja el primer edit remoto por debajo del
segundo en el que se corta el flujo de trabajo, y entre los que cumplen el más barato.*

- 600 ms cumple con margen: 719 ms medidos más la red real que el emulador no tiene. Aun con
  ~300 ms de un enlace móvil, el primer edit se ve en ~1 s; con 350 ms ya eran 468 ms, así que
  la diferencia es de 251 ms sobre la vista del colaborador, no sobre la de quien escribe.
- El eco local es inmediato en los tres valores (el `Y.Doc` y el editor son locales): lo
  único que cambia es cada cuánto ve el cambio el otro cliente. Con la presencia en 10 s, un
  bloque cada 600 ms sigue siendo la señal más rápida del documento.
- 600 ms entrega lo que el reporte prometía: **−41,7 % de bloques** (5.143 → 3.000) y
  **−41,7 % de borrados** de compactación (5.144 → 3.001). La factura baja menos (−34,7 %)
  porque presencia, guardados y medidor no dependen del throttle.
- El ahorro en dólares es chico ($0,06/usuario-mes) y no es el punto: lo que compra es
  **capacidad del free tier**, que es del proyecto y por día. Las 20.000 escrituras diarias
  cubren ~3,2 tipeadores intensos con 350 ms y ~4,8 con 600 ms.

**Por qué no un throttle adaptativo.** El ticket lo dejaba como «si el resultado lo
justifica». No lo justifica: 600 ms ya está por debajo del umbral de flujo, así que con
350 ms no se rescata nada perceptible para quien paga, y a cambio el adaptativo pide una
señal de cuota/saldo *antes* del primer flush, que hoy no existe — el provider se entera de
la cuota cuando el proxy rechaza un write (`quotaState`), y para entonces el timer ya está
armado. D1 dice que el modo gratuito no tiene realtime; ese corte se diseña junto con la
degradación durable de D10, con su propio ticket, no como una constante condicional
escondida en el transporte.

---

## 6. Qué está implementado y qué falta

### Implementado (con evidencia)

| Pieza | Dónde | Qué hace |
|---|---|---|
| Contadores de uso | `src/lib/usage.ts:67-129` | Bucket mensual `usage/{uid}/months/{YYYY-MM}` con `writes`, `reads`, `deletes`, `bytesWritten`, `bytesRead`, `storageBytes`; incrementos con `setDoc(..., {merge:true})`. El bucket se renueva solo al cambiar de mes. |
| Alimentación desde el sync | `src/AppTree.tsx:452-475` | Deltas de `SyncStats` (bloques/bytes escritos y aplicados, borrados de compactación, manifiestos y presencia) cada 30 s (`CollaborativeEditor.tsx:80-92`). |
| Borrados y manifiestos | `src/lib/collab/provider.ts:38-40,429,440` | La compactación cuenta sus manifiestos y cada documento borrado. |
| Presencia contada | `src/lib/collab/awareness.ts:43` | El canal de presencia expone sus propias escrituras y borrados; `NoteSession` los fusiona con las del provider. |
| Storage recalculado | `src/AppTree.tsx:478-486` | Suma de `markdownBytes` de las notas, debounce 5 s. |
| Costo completo | `src/lib/usage.ts:228-243` | `costBreakdown()`: escrituras, lecturas, borrados, storage, PITR, backup y egress. `estimateCost()` sigue devolviendo el total. |
| Diálogo de uso | `src/components/UsageDialog.tsx` | Desglose del cargo del día, operaciones (incluye borrados), storage, créditos y diagnóstico de memoria. |
| Throttle del CRDT | `src/lib/collab/provider.ts` (`DEFAULT_FLUSH_MS`) + `tests/sync.bench.test.ts` | 600 ms, decidido con la tabla de §5.1 (latencia real de dos clientes y costo por valor). El bench mide cualquier valor con `VITE_SYNC_FLUSH_MS` y falla si el override no llegó al transporte. |
| Rate limit y presupuesto del agente | `agent/rate-limit.mjs` + `agent/firestore-rest.mjs` + `agent/mcp.mjs` | Ventana fija por minuto (`FIREMD_AGENT_RATE_LIMIT`, default 60) y techo de requests por corrida (`FIREMD_REQUEST_BUDGET`, default 2000); el MCP resetea el presupuesto por tool call. |
| Metering de agentes | `agent/firestore-rest.mjs` + `agent/cli.mjs` + `agent/mcp.mjs` | El store REST cuenta reads/writes/deletes por request; `flushUsage()` los vuelca con incrementos al bucket `usage/{uid}/days/{YYYY-MM-DD}`. La CLI vuelca al terminar cada comando y el MCP cada 30 s y al recibir SIGINT/SIGTERM. Best-effort: si el volcado falla, se descarta (subcontar antes que duplicar). |
| Cuota gratuita | `src/lib/quota.ts` + `src/components/UsageDialog.tsx` | `FREE_TIER` con 100 MB, 6.000 operaciones de escritura humana y 700 de agente por día; `quotaLine()` calcula uso, tope y aviso (80% suave, 100% duro); `dailyCharge()` cobra solo lo que pasa la cuota humana; el diálogo muestra barras de storage, escritura humana y agentes. Las cuentas admin no tienen tope. |
| Saldo prepago | `src/lib/credits.ts` + `src/components/UsageDialog.tsx` | Packs de $5 y $20 (monto libre de $5 a $100) con vencimiento a 24 meses; `requestTopUp()` crea una solicitud pendiente en `credits/{uid}/topups`; `isLowBalance()` dispara el aviso bajo $1. El saldo sigue siendo del servidor. |
| Créditos (modelo) | `src/lib/usage.ts:182-208` + `firestore.rules:570-631` | `credits/{uid}` con `balanceUsd`, `totalToppedUpUsd` y `expiresAt`; el dueño solo lee (el saldo lo escribe el servidor); ledger inmutable; solicitudes de recarga en `topups`. |
| Admin | `src/lib/admin.ts` + `isAdmin()` en `firestore.rules` | `admins/{uid}` marca la cuenta (lo escribe `scripts/set-admin.mjs` con el Admin SDK); los admins no pagan ni tienen tope. |
| Gating flat | retirado | `sharingUnlocked` y `UpgradeDialog` se eliminaron: compartir y agentes son parte del free tier. El cobro es por uso (cuota + créditos). |
| Reglas de uso y créditos | `firestore.rules:531-631` | Solo el dueño escribe el bucket diario (id `YYYY-MM-DD`, enteros ≥ 0, campos con lista blanca, `agentOps` incluido); el documento único `usage/{uid}` quedó retirado; en `credits`, el dueño edita configuración sin tocar el saldo y pide recargas; saldo y ledger, solo admin. |
| Tests | `tests/usage.test.ts`; `tests/quota.test.ts`; `tests/credits.test.ts`; `tests/agent-rate-limit.test.ts`; `tests/agent.test.ts`; `tests/firestore.rules.test.ts:1089+` | Tarifas, desglose, rollover de día, cuota, cargo diario, créditos, rate limiter y presupuesto; metering del agente contra el emulador; reglas del bucket, `credits` y `topups`. |
| Backups / PITR | README §Operación | Activos en producción. |

### Falta (por prioridad)

Los ítems 2, 3, 4, 6 y 11 del listado original ya están hechos (borrados contados, costo
completo, bucket mensual, rate limit y PITR/backup en el costo), el metering de agentes
se agregó después y el gating flat se retiró. Queda:

| # | Falta | Evidencia del hueco | Tamaño |
|---|---|---|---|
| 1 | **Medición confiable server-side** | El bucket lo escribe el cliente (y ahora también la CLI/MCP) y las reglas lo permiten (`firestore.rules:531-631`): sirve para mostrar, no para cobrar. El propio código lo dice (`usage.ts:15-18`). | L — Cloud Function + contadores. |
| 2 | **Tope duro de storage** | La cuota de 100 MB se muestra y se avisa, pero no se bloquea: el storage lo calcula el cliente y las reglas no lo verifican. | M — reglas + contador server-side. |
| 3 | **Consumo de créditos** | `credits` y `topups` existen, pero nada debita el saldo ni acredita una recarga; el ledger es inmutable desde el cliente. | M — backend. |
| 4 | **Checkout / proveedor** | La solicitud de recarga queda pendiente; no hay pasarela. Stripe no opera en UY. | L — MoR o MercadoPago/dLocal. |

> El throttle de 500–600 ms ya no falta: se midió y quedó en 600 ms (§5.1).

### Deriva de documentación (corregida)

- `docs/roadmap.md` decía que el proyecto estaba en **Spark**; el README §Operación dice
  **Blaze**. Corregido: el roadmap ahora dice Blaze sin Cloud Functions.
- `docs/comercial-review.md` decía "no hay backups ni PITR habilitados"; el README los
  lista como activos. Corregido: el review ahora los da por activos.
- `docs/comercial-review.md` estimaba storage a $0,006/GiB-mes; la tarifa Standard es
  **$0,15/GiB-mes**. Corregido, con puntero a este documento.

---

## 7. Plan sugerido (orden)

> **Superado.** Primero por [`prepaid-usage-model.md`](prepaid-usage-model.md) §7 (el proxy
> mide antes de cobrar y el corte en reglas se retira hasta que exista degradación a borrador
> local durable) y después por el modelo dual (D16). La lista original queda en §7.2 como
> registro; el orden vigente es el de §7.1.

### 7.1 Orden de construcción vigente (modelo dual)

| # | Paso | Qué | Estado |
|---|---|---|---|
| 1 | **Datos** | No perder texto: cola CRDT persistida, `storage.persist()`, borrador local durable (E0) | lo de datos, hecho; faltan los estados y mensajes de corte |
| 2 | **Cuota humana** | Cuota diaria con `humanOps` separado de `agentOps`, medida y cortada por el proxy (E1-E3) | hecho en el proxy; el corte duro espera `config/proxy.enforced` |
| 3 | **Suscripción** | Plan individual $5/mes (D15) y plan de equipo $12 hasta 5 personas (D14/D18) | ambos hechos |
| 4 | **Checkout** | MoR (Polar) para el plan y para los packs $5/$20 de la automatización (E6) | código hecho; faltan las claves del MoR |
| 5 | **Analítica** | MAU, conversión a plan, ARPU y churn, contra la tabla de `prepaid-usage-model.md` §2.5 | pendiente |

La automatización (agentes por el proxy, E4; sync realtime de escritorio, D4) va en paralelo
y no bloquea el ingreso humano: su cobro ya existe (saldo + tarifario).

### 7.2 Lista original (registro)

1. ~~**Completar el medidor**~~ (hecho): borrados, bucket mensual, costo con deletes +
   storage + PITR/backup + egress, y desglose en el diálogo.
2. ~~**Rate limit del agente**~~ (hecho): ventana por minuto y presupuesto por corrida.
3. ~~**Metering de agentes**~~ (hecho): el store REST cuenta operaciones y la CLI/MCP
   vuelcan al bucket mensual.
4. ~~**Decidir el modelo comercial**~~ (hecho): free tier + créditos prepagos. Después
   superado por el modelo dual (§7.1).
5. ~~**Cuota free tier**~~ (hecho): 100 MB, 6.000 operaciones humanas y 700 de agente
diarias, con aviso en el
   diálogo y corte en la CLI/MCP. Las cuentas admin no tienen tope.
6. ~~**Saldo prepago**~~ (hecho): packs y solicitudes; el aviso de saldo bajo reemplaza a la recarga automática.
7. **Medición server-side** (L): Cloud Function que agregue eventos y escriba el bucket;
   el cliente pasa a solo lectura. Recién ahí el cobro es posible.
8. **Checkout** (L): MoR o MercadoPago/dLocal, webhook idempotente, ledger, factura.
9. ~~**Retirar el gating flat**~~ (hecho): compartir y agentes ya no piden plan pago.

Los pasos 1–6 y 9 ya están hechos y no dependen de Blaze ni del proveedor de pagos. El paso 7
depende de Cloud Run (decisión D12); el 8, de elegir pasarela.
