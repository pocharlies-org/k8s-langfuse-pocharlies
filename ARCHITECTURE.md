# ARCHITECTURE.md — k8s-langfuse-pocharlies

> Langfuse v3 autoalojado (trazas, sesiones y evaluación de LLM) integrado con LiteLLM. Capa **aditiva**: las métricas
> operativas siguen en VictoriaMetrics. Escrito por `architect` (SC-1426).

> **APAGADO desde el 27-12-2026 (INFRA-2235, orden de Dani).** Solo se enciende para depurar algo y después se vuelve a
> apagar. Pasos exactos en §9. Las trazas se borraron y no se recuperan. §1–§8 describen el servicio encendido.

## 1. Clientes y versiones

| cliente | repositorio / ruta | versión desplegada | cómo se despliega |
|---|---|---|---|
| UI/API Langfuse (`langfuse-web`, workers) | `k8s/values.yaml` sobre el chart upstream | chart `langfuse` **1.5.38** (appVersion 3.205.1), `langfuse.github.io/langfuse-k8s` | ArgoCD app `langfuse` (multi-source) |
| Manifiestos de plataforma | `k8s/platform/` (ExternalSecret, NetworkPolicy, IngressRoute LAN, CronJob de retención, CronJob suspendido de particionado) | `origin/main` = 4cb9a8a | misma app, 2.º source path `k8s/platform` |

UI pública `langfuse.e-dani.com` vía IngressRoute central en `k8s-infra-pocharlies/networking/traefik-edge/langfuse-public.yaml`;
LAN por `ingressroute-lan.yaml` (sin SSO).

## 2. Dependencias, en ambos sentidos

- **Depende de** — Postgres compartido (`postgres-shared-rw.databases`, bd/rol `langfuse`), Object Storage
  de OVH (`https://s3.sbg.io.cloud.ovh.net`, region `sbg`, path-style; buckets `langfuse-pocharlies` para
  media/exports y `langfuse-events-pocharlies` para el write-ahead de eventos, que caduca a 1 día por el Job `events-lifecycle-job.yaml` (INFRA-1659) — INFRA-1175, 07-11: antes, la
  MinIO de sauvage y una MinIO propia en ks5-cp-1), ClickHouse y Valkey **dedicados** del chart, 1Password
  (`ClusterSecretStore onepassword-connect`, items `langfuse` y `ovh-object-storage-s3`), `sso-chain` de Traefik.
- **Dependen de él** — `k8s-litellm-pocharlies` (callback de trazas; mismas `LANGFUSE_PUBLIC/SECRET_KEY` en el item
  `litellm`); consumidores del test `tests/retention-diagnostics.test.mjs`: nadie más.
- **ArgoCD** `langfuse`: repo `pocharlies-org/k8s-langfuse-pocharlies`, path `k8s/platform` + chart externo, tronco **`main`**.

## 3. Stack

| pieza | versión | para qué | no se usa en su lugar |
|---|---|---|---|
| Langfuse | 3.205.1 | observabilidad LLM | LangSmith/Helicone |
| ClickHouse (1 nodo, chart) | chart | requerido por v3 | — |
| Valkey dedicado (`noeviction`) | chart | cola BullMQ | `shared-valkey` (Sentinel + ACL fuera de Git) |
| Node 20 (imagen langfuse) | — | CronJob `langfuse-retention` **cada hora** (`0 * * * *`) | imagen propia |

## 4. Componentes compartidos

| concepto | pieza canónica | ruta | quién la usa |
|---|---|---|---|
| Postgres | `postgres-shared` | `k8s-infra-pocharlies` | langfuse |
| Object Storage (blob) | buckets `langfuse*` en OVH, usuario S3 `k8s-objectstore` | manager de OVH; credencial en 1Password `ovh-object-storage-s3` | langfuse |
| Retención de trazas | `langfuse-retention` | `k8s/platform/retention-cronjob.yaml` | este repo |
| Particionado ClickHouse (`observations`/`traces` por día) | `langfuse-partition-by-day` (CronJob suspendido + DDL canónico) | `k8s/platform/partition-by-day-cronjob.yaml` | este repo (lo lanza el operador) |
| Secretos | ExternalSecret `langfuse-secrets` | `k8s/platform/externalsecret.yaml` | chart |

## 5. Cómo se construye aquí

Config del chart en `k8s/values.yaml`; lo que el chart no cubre va como manifiesto crudo en `k8s/platform/`. Secretos
**solo** en 1Password (item `langfuse`, campos `SALT`, `ENCRYPTION_KEY`, `NEXTAUTH_SECRET`, claves de proyecto…),
sembrados **antes** de sincronizar. NetworkPolicy deny-by-default + allow cluster/tailscale.

## 6. Tests y validaciones

```sh
node --test tests/retention-diagnostics.test.mjs
```
2 ficheros de test (el script de retención y el manifiesto de particionado SC-7680); sin tests del resto de manifiestos (los valida el CI si lo hubiera, ver §7).

## 7. CI/CD y despliegue

- Solo `pr-review.yml` (**sin `ci.yml`**: ni kustomize/helm lint ni el test Node se ejecutan en CI → hueco para el tech-lead).
- Despliegue: merge a `main` → ArgoCD. **Validación en producción**: login en `https://langfuse.e-dani.com` y ver una traza
  reciente de LiteLLM; CronJob `langfuse-retention` con último Job `Complete`. Synced ≠ funcionando.
  Último run medido: 2026-11-07 02:00 UTC, `expired=1535 deleted=1535` en `Complete`.
- Subir versión: cambiar `targetRevision` del chart **en `k8s-gitops-pocharlies/apps/langfuse.yaml`** y la imagen de retención.

## 8. Decisiones y trampas

- `2026-12-26` · INFRA-2156: **reparto entre nodos (orden de Dani): atlantic para lo que pide disco rápido y poca CPU;
  sauvage para lo que pide mucha CPU y tolera disco lento.** Langfuse web y worker prefieren sauvage (tolerancia
  `role=edge`, sin atadura); ClickHouse sigue en atlantic (Longhorn) y Valkey donde estaba.
- `2026-12-27` · INFRA-2200: **la única copia del volumen de ClickHouse sigue en ks5-cp-2** (pod en atlantic,
  `numberOfReplicas: 1`, `dataLocality: disabled`, sin respaldo de Longhorn). Dani aprobó traerla a atlantic con
  `best-effort` si cabía sin bajar del 20 % libre: no cabe. Medido 19:06Z: atlantic 202 GiB libres de 877,5 (23 %),
  copia de 29 GiB recién recortada (19:07Z; 27 GiB usados dentro) → 19,6 %; con el dump semanal de `postgres-shared`
  (~39 GiB) y la foto de Orca (~9,5 GiB), 14 %. Para moverla hay que liberar antes ~52 GiB en atlantic, más si la copia
  crece entre trims (llegó a 87 GiB el mismo día). Si se mueve, perder el disco
  de atlantic pierde el histórico de trazas.
- Valkey dedicado en vez de `shared-valkey`: el ACL de ese está fuera de Git (`shared-valkey-acl`); cambiarlo exige añadir usuario
  allí (ver «Rollback» del README).
- Hasta SC-490 los secretos vivían en Vault KV-v2; ahora en 1Password (mismo convenio `item/field` que `litellm`).
- La credencial de blob es el usuario S3 **compartido** `k8s-objectstore` de OVH (misma que velero/cnpg/loki/harbor/dumps/aurora):
  un pod de Langfuse comprometido alcanza todos los buckets de la casa. Es el caveat aceptado del epic; la cobertura es la
  rotación semanal con Dani, no un aislamiento por bucket.
- SC-7680 (10-12): `observations`/`traces` vienen de las migraciones de Langfuse particionadas **por mes**; con retención de
  6 h el `OPTIMIZE` del TTL se traía el mes entero y fundía el techo del servidor (Code 241, 7,21 GiB vs 7,20 GiB). El
  particionado **por día** es un componente nuestro (fila de §4) con una deuda declarada: una migración futura de Langfuse
  que hiciera DROP+CREATE lo revertiría — la guardia del cron `langfuse-clickhouse-retention` falla (su `succeeded=1` es la
  alarma) y se re-aplica relanzando el Job, nunca editando SQL a mano.
- ClickHouse recrea `system.query_log` al arrancar y renombra la anterior a `system.query_log_N`: las entradas de merges y
  `OPTIMIZE` de antes del último arranque se leen ahí (medido 10-12: las del cron y del repro de SC-7678 estaban en
  `query_log_24`). Medir «el último OPTIMIZE» exige mirar también las tablas renombradas.
- INFRA-2116: **`langfuse-clickhouse-retention` (03:30Z) tiene 3 h de plazo (`activeDeadlineSeconds: 10800`)**. Casi todo
  el tiempo es el `OPTIMIZE ... FINAL` por partición y depende de lo ocupado que esté el disco: 13,6 min el 27-12, más de
  68 min el 26-12. **Qué mira SRE:** la alerta `K8sCronJobFailed` (VMRule `monitoring/pocharlies-k8s-cronjobs`), y a mano
  `time() - kube_cronjob_status_last_successful_time{namespace="langfuse",cronjob="langfuse-clickhouse-retention"} > 86400 + 10800`.
  Se conservan 3 Jobs (72 en el horario `langfuse-retention`, tres noches; los dos declaran
  `ttlSecondsAfterFinished: 345600`, porque sin él Kyverno `job-ttl-default` los borra a las 24 h); los logs viejos están en Loki. El mensaje
  `Timeout exceeded while receiving data from server` del log no es un fallo: es el aviso del cliente a los 300 s y el
  `OPTIMIZE` termina en el servidor.

Última verificación contra el código: 2026-11-07 · INFRA-1175 (corte de blob a OVH)

## 9. Apagado: encender y volver a apagar (INFRA-2235)

Orden de Dani (27-12-2026): «Apágalo», con la base limpia y documentado; «si se necesita debugear algo se activa».

**Estado apagado:** web, worker y ClickHouse a 0 réplicas; Valkey sin StatefulSet (el chart no lo renderiza con 0);
`langfuse-retention` y `langfuse-clickhouse-retention` suspendidos; LiteLLM sin callback `langfuse_otel` ni variables
`LANGFUSE_*`. Se conservan Postgres (usuarios, proyecto, claves), los PVC de ClickHouse y Valkey, los items de 1Password
y los buckets. El volumen de ClickHouse se vacía pero no se borra: guarda el esquema, `schema_migrations` y el
particionado por día, que es nuestro. Ningún otro servicio depende de Langfuse; los enlaces a Langfuse del panel DGX y
de la app quedan sin destino.

**Encender** (PR en cada repo; ArgoCD aplica al fusionar):

1. Este repo, `k8s/values.yaml`: `langfuse.replicas: 1`, `clickhouse.replicaCount: 1`, `redis.primary.replicaCount: 1`.
   No poner `replicas` en `web` ni `worker`.
2. Este repo, `k8s/platform/retention-cronjob.yaml`: quitar las dos líneas `suspend: true`. Sin retención las trazas se
   acumulan y llenan el volumen. `partition-by-day-cronjob.yaml` sigue suspendido siempre.
3. Esperar a que `kubectl -n langfuse get pods` esté todo `Running` y a que
   `https://langfuse.e-dani.com/api/public/ready` dé 200.
4. `k8s-litellm-pocharlies`, deshacer el cambio de los manifiestos y abrir PR:
   `git show $(git log origin/main --grep='^INFRA-2235' --format=%H | tail -1) -- k8s/manifest.yaml k8s-canary/canary.yaml | git apply -R --3way`
5. Pedir una completion y ver la traza en la UI (proyecto `litellm-gateway`).

**Apagar** (en este orden):

1. `k8s-litellm-pocharlies`: volver a quitar el callback y las variables; esperar el rollout y unos 5 min a que el
   worker vacíe la cola.
2. Vaciar trazas (no se recuperan):
   `kubectl -n langfuse exec langfuse-clickhouse-shard0-0 -- sh -c 'for t in observations traces scores blob_storage_file_log event_log dataset_run_items dataset_run_items_rmt; do clickhouse-client --password "$CLICKHOUSE_ADMIN_PASSWORD" -q "TRUNCATE TABLE default.$t SYNC"; done'`
3. Trim del volumen antes de apagar ClickHouse (desmontado no se puede):
   `kubectl -n longhorn-system create job --from=cronjob/filesystem-trim trim-langfuse`
4. Este repo: deshacer los pasos 1 y 2 de «Encender» (PR).
5. ArgoCD, app `langfuse`: Sync con **Prune** marcando solo los recursos `langfuse-redis*` (la app no poda sola). El PVC
   de Valkey se conserva.
