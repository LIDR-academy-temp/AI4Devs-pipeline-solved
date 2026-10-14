# Auto-remediación SRE en el clúster local

Configuración diseñada para `kind-dev-cluster`, namespace `default`, Kagent **0.6.21**
(con CRD `kagent.dev/v1alpha2`) y los servicios existentes de este repositorio.
Los archivos están preparados para aplicar; su generación y validación no activan
workflows, no llaman a OpenAI/Slack ni provocan fallos en el clúster.

```mermaid
flowchart LR
  B[Backend /metrics] --> P[Prometheus]
  P --> AM[Alertmanager]
  P --> G[Grafana]
  AM --> D[n8n: diagnóstico]
  D --> A[SRE Agent / A2A]
  A --> M[MCP Kubernetes]
  D --> S[Slack: diagnóstico y botón]
  S --> R[n8n: verificar firma y autorización]
  R --> A
  R --> U[Slack: resultado verificado]
  E[Eventos Kubernetes] --> H[Khook: pod-restart]
  H --> A
  M --> K[Kubernetes API]
```

Hay dos vías: diagnóstico de alertas con remediación aprobada en Slack y remediación
autónoma por eventos de reinicio. Grafana visualiza; no despacha las alertas de este
diseño. Alertmanager agrupa y entrega a n8n. Los flujos pasan datos al agente, nunca
ejecutan texto del modelo como un comando shell.

## 1. Observabilidad básica — `k8s/observability.yaml`

Para un despliegue nuevo de la aplicación, crear primero `app-db-credentials` con
`python3 k8s/configurar_db_secret.py --user postgres --database LTIdb` (ajustar usuario
y base a `k8s/db.yaml`). Los manifiestos de backend y PostgreSQL referencian este
Secret; no contienen la contraseña ni la URL de conexión en claro. En el clúster
local de esta sesión el Secret ya está creado. Crear un Secret no rota la contraseña
en PostgreSQL ni actualiza automáticamente pods existentes.

La base actual es efímera: antes de aplicar cambios a su Deployment, respaldar sus
datos y planificar almacenamiento persistente. La preparación de esta rama no
reinició la base. La credencial anterior sigue en el historial ya publicado de la
rama base; eliminarla de los archivos actuales no reemplaza su rotación.

**Primero preparar las credenciales de integración**, fuera del repositorio. Este
comando interactivo usa stdin del proceso kubectl; no imprime los valores ni los
pone en argumentos de shell. Requiere una Slack App propia con bot `chat:write`,
instalada en el workspace y añadida al canal. Los identificadores son IDs, no nombres.
No compartir estos valores en el chat.

```bash
python3 - <<'PY'
import getpass, json, secrets, subprocess
values = {
    'ALERT_WEBHOOK_TOKEN': secrets.token_urlsafe(32),
    'N8N_ENCRYPTION_KEY': secrets.token_hex(32),
    'SLACK_BOT_TOKEN': getpass.getpass('Slack bot token: '),
    'SLACK_SIGNING_SECRET': getpass.getpass('Slack signing secret: '),
    'SLACK_TEAM_ID': input('Slack team ID: ').strip(),
    'SLACK_CHANNEL_ID': input('Slack channel ID: ').strip(),
    'SLACK_ALLOWED_USER_IDS': input('User IDs autorizados, separados por comas: ').strip(),
    'WEBHOOK_URL': input('URL HTTPS pública del receptor n8n, con / final: ').strip(),
}
if not all(values.values()) or not values['WEBHOOK_URL'].startswith('https://'):
    raise SystemExit('Completar todos los valores y una URL HTTPS.')
obj = {'apiVersion':'v1','kind':'Secret','metadata':{'name':'sre-integrations','namespace':'default'},
       'type':'Opaque','stringData':values}
# create intencional: no rotar accidentalmente la clave que cifra credenciales ya guardadas.
subprocess.run(['kubectl','--context','kind-dev-cluster','create','-f','-'],
               input=json.dumps(obj),text=True,check=True)
PY
```

Si Slack aún no está configurado, preparar sus valores antes de activar los flujos.
Si el despliegue ya creó `sre-integrations` con las claves internas de Alertmanager
y n8n, completar únicamente Slack ejecutando `python3 n8n/configurar_slack.py`.
El asistente conserva `N8N_ENCRYPTION_KEY` y `ALERT_WEBHOOK_TOKEN`, y reinicia n8n
para que lea los valores nuevos. No ejecutar de nuevo el comando `create` anterior.
El Secret es prerrequisito de Alertmanager y n8n; no se suministran credenciales
falsas que parezcan funcionar. Conservar `N8N_ENCRYPTION_KEY` en un gestor de secretos
para poder recuperar las credenciales del PVC. Las variables de integración quedan
accesibles a los autores de workflows: el editor debe ser privado.

El backend ahora expone `/metrics` con `prom-client@15.1.3`. El Service conserva
`3010` y añade `8080`. Reconstruir el backend **antes** de esperar métricas:

```bash
docker build -t backend:latest backend
kind load docker-image backend:latest --name dev-cluster
kubectl --context kind-dev-cluster apply -f k8s/backend.yaml
kubectl --context kind-dev-cluster rollout restart deployment/backend
kubectl --context kind-dev-cluster rollout status deployment/backend
kubectl --context kind-dev-cluster apply -f k8s/observability.yaml
```

Scraping y evaluación cada 15 segundos. P99 usa histogramas en **segundos**, ventana
`rate[2m]`, umbral `0.5` y `for: 1m`. Errores son **5xx / todas las respuestas**,
ventana de 2 minutos, umbral `0.05` y `for: 30s`. Los 4xx no cuentan como fallo de
servidor. No hay alertas de tasa sin tráfico; no se mide `/metrics` en esos contadores.
`BackendDown` cubre la pérdida total del endpoint. Las duraciones `for` se suman al
muestreo/evaluación y al `group_wait`: no son un SLA exacto de detección.

El target estático `backend:8080` cumple la petición y sirve para la única réplica
actual. Con varias réplicas, usar descubrimiento por pod: el balanceo del Service
mezcla contadores de procesos y puede distorsionar `rate`/P99.

```bash
# Cada port-forward ocupa una terminal.
kubectl --context kind-dev-cluster port-forward svc/prometheus 9090:9090
kubectl --context kind-dev-cluster port-forward svc/grafana 3000:3000
```

Grafana: http://localhost:3000, `admin` / `admin`, datasource Prometheus ya provisionada.
Prometheus: http://localhost:9090/targets y http://localhost:9090/alerts.
El almacenamiento de observabilidad es efímero; añadir PVC y credenciales robustas
antes de usarlo fuera del laboratorio. Tras editar ConfigMaps, reiniciar el Deployment
correspondiente para cargar la nueva configuración.

## 2. Inteligencia Kagent — `kagent-openai.yaml`, `k8s/agent-sre.yaml`

El Helm local ya proporciona `kagent-controller:8083` y `kagent-tool-server`, cuyo
endpoint MCP es `http://kagent-tools.default:8084/mcp`. No se duplica ese recurso
administrado por Helm. Las seis herramientas solicitadas están expuestas por él.

Crear el Secret OpenAI sin guardarlo en Git:

```bash
python3 - <<'PY'
import getpass,json,subprocess
key=getpass.getpass('OpenAI API key: ')
if not key: raise SystemExit('La clave es obligatoria')
obj={'apiVersion':'v1','kind':'Secret','metadata':{'name':'openai-secret','namespace':'default'},
     'type':'Opaque','stringData':{'OPENAI_API_KEY':key}}
subprocess.run(['kubectl','--context','kind-dev-cluster','create','-f','-'],
               input=json.dumps(obj),text=True,check=True)
PY
kubectl --context kind-dev-cluster apply -f kagent-openai.yaml
kubectl --context kind-dev-cluster apply -f k8s/agent-sre.yaml
kubectl --context kind-dev-cluster get agent sre-agent
kubectl --context kind-dev-cluster get remotemcpserver kagent-tool-server
```

**Efecto compartido:** `default-model-config` ya existe y otros agentes lo utilizan.
Aplicar el archivo cambia también esos consumidores a `gpt-4o-mini` y `openai-secret`;
un upgrade de Helm podría sobrescribirlo. Conservar estos mismos valores en la
configuración Helm para evitar divergencias. Si se desea aislamiento, usar otro
nombre tanto en ModelConfig como en Agent (se mantuvo el nombre exigido).

El prompt distingue diagnóstico de solo lectura, remediación aprobada y autonomía
para pods del backend. Da prioridad a evidencia, patches pequeños, baseline, cooldown,
un cambio por invocación y verificación posterior. No autoriza borrar PostgreSQL/PVC.
Los logs que el agente consulte pueden enviarse al proveedor OpenAI; limitar su
contenido y evitar credenciales/datos personales en los logs de la aplicación.

Estas instrucciones **no son una barrera de autorización**. El MCP usa su propia
ServiceAccount, no `n8n-sa`. Para producción: servidor MCP dedicado, RBAC por
namespace/recurso, políticas de admisión que limiten patches y exclusión de Secrets.
El cooldown del prompt no es un lock atómico: dos invocaciones concurrentes pueden
correr; usar un coordinador con Lease/CAS y límites de intentos persistentes para HA.

## 3. n8n — `k8s/n8n.yaml`

```bash
kubectl --context kind-dev-cluster apply -f k8s/n8n.yaml
kubectl --context kind-dev-cluster rollout status deployment/n8n --timeout=300s
kubectl --context kind-dev-cluster exec deploy/n8n -- kubectl version --client
kubectl --context kind-dev-cluster port-forward svc/n8n 5678:5678
```

PVC de 1 GiB con StorageClass por defecto (Kind instala `standard`), SQLite,
una réplica y estrategia Recreate. Un initContainer ejecuta el script `sh`, descarga
kubectl para amd64/arm64, verifica SHA256 y lo deja en un volumen añadido al PATH.
Se fija `v1.34.0` al minor del clúster; cambiarlo si cambia el servidor. Así no se
presupone que `n8n:latest` traiga shell/curl ni se instala nada como root.

`n8n-sa-admin-binding` concede **cluster-admin**, tal como se solicitó; es una
excepción de laboratorio. Los flujos A2A no necesitan ese privilegio. En producción
eliminarlo y usar Role/RoleBinding con las operaciones realmente necesarias.

La imagen es `latest`, por petición, por lo que no hay garantía de reproducibilidad.
La importación de ambos workflows se comprobó con n8n **2.43.4**, resuelto como
`sha256:c34ee9107a42b837e25cec0c8a927ab90a45b776aa2ccbf15e5b9cda466fad2c`.
Tras verificar la versión utilizada, fijar un digest. Los Code nodes requieren
`crypto` y acceso a `$env`; se habilitan explícitamente y solo deben editarse por
administradores de confianza. El runner interno simplifica el laboratorio; para
producción usar runners externos con allowlists equivalentes y aislamiento.

**Compatibilidad de autenticación:** `N8N_BASIC_AUTH_ACTIVE=false` y
`N8N_USER_MANAGEMENT_DISABLED=true` están presentes, pero n8n retiró su soporte en
1.0. Abrir http://localhost:5678 y crear el propietario mediante el asistente normal.
No existe bypass de login soportado por esas variables en `latest`.

## 4. Flujos — `n8n/diagnostico_workflow.json` y `n8n/remediacion_workflow.json`

Importar los dos JSON desde la interfaz de n8n. Son JSON estándar: los comentarios
están en `notes`, `notesInFlow` y el código de los nodos, no en sintaxis JSON inválida.
Revisar las variables del Secret, configurar Slack y después **publicar/activar**
ambos flujos. Se entregan inactivos para no enviar mensajes durante la importación.

- Diagnóstico: `POST /webhook/prometheus-alert`, token Bearer compartido con
  Alertmanager, filtrado a alertas conocidas de `default/backend`, ACK 202,
  `message/send` JSON-RPC 2.0 con `messageId` y `configuration.blocking=true`.
  Serializa el texto `result.artifacts[0].parts[0].text` con `JSON.stringify()` y lo
  publica por `chat.postMessage`. Acepta además respuestas A2A tipo Message.
- Interactividad: `POST /webhook/slack-interactivity`, ACK inmediato para Slack;
  antes de invocar Kagent verifica HMAC del cuerpo **original**, antigüedad máxima
  de 5 min, equipo/canal/usuario autorizado y ticket firmado con vigencia de 15 min.
  Envía `REMEDIACION_APROBADA` al mismo agente; usa `chat.update` con `channel` y `ts`
  del mensaje, sin usar URLs suministradas por el evento.
- Una tarea incompleta, timeout, error JSON-RPC o texto sin JSON no es éxito. Se
  actualiza verde (`good`) exclusivamente con tarea completada, `status=resolved`,
  `verified=true` y evidencias del agente. Amarillo significa pendiente; rojo, error.
  Verde expresa **verificación declarada por el agente**, no una validación externa
  infalible. Para latencia/5xx el prompt exige evidencia de métricas; con las seis
  herramientas pedidas puede requerir revisión humana y quedar pendiente.

En Slack App, habilitar **Interactivity & Shortcuts** y definir:
`https://TU-DOMINIO/webhook/slack-interactivity`. Slack necesita alcanzar esa URL;
`localhost`, `ClusterIP` y el port-forward no son accesibles desde Slack. Configurar
un túnel/reverse proxy HTTPS que publique **solo esa ruta** hacia n8n. No publicar
el editor ni el webhook interno de Prometheus con cluster-admin disponible.
`WEBHOOK_URL` es la base pública usada por n8n, no el destino interno de Alertmanager.

Sobre la nota de aprendizaje: `/webhook/1/alerta%2520prometheus/prometheus-alert`
puede corresponder a una ruta heredada o una instalación concreta que decodifica
varias veces. **Los espacios en el nombre del nodo no obligan universalmente a esa
URL**: en el Webhook actual el parámetro `path` define la ruta. Aquí los nodos se
llaman `AlertaPrometheus` e `InteractividadSlack`, sin espacios, y se configura
`path` explícitamente. Usar la **Production URL mostrada por la instalación**, sin
inventar IDs ni aplicar doble codificación si no la exige esa ruta concreta.

Hay deduplicación de diagnósticos por 30 min y tickets consumidos por 15 min, guardada
en static data de workflows con una sola ejecución concurrente. No garantiza
exactly-once frente a caídas o errores de Slack; el agente siempre debe releer estado
antes de mutar. Alertmanager reintenta hasta el ACK, pero un fallo **posterior** al
ACK requiere revisar/reintentar la ejecución en n8n. No se reintenta ciegamente la
llamada de remediación. Una tarea que siga `working` tras la petición bloqueante
requiere consultar `tasks/get` por su ID antes de iniciar otra remediación.
Los eventos `resolved` de Alertmanager se filtran; no cambian retrospectivamente
mensajes anteriores. La actualización verde corresponde al flujo interactivo.

## 5. Reactividad nativa — `k8s/remediation-hook.yaml`

Khook no viene incluido en el Helm de Kagent. El clúster inspeccionado aún no tiene
`hooks.kagent.dev`. El Hook se validó contra el código oficial en commit
`9c3ffe640d45b54ee0ce7518adc21461731caa0f` (campo `agentRef`, no el antiguo `agentId`).
Para un laboratorio reproducible se puede construir ese controlador localmente:

```bash
KH_SRC=$(mktemp -d)/khook
git clone https://github.com/kagent-dev/khook.git "$KH_SRC"
git -C "$KH_SRC" checkout 9c3ffe640d45b54ee0ce7518adc21461731caa0f
docker build -t khook:local-9c3ffe6 "$KH_SRC"
kind load docker-image khook:local-9c3ffe6 --name dev-cluster
# Generar los metadatos Helm sin depender de tags de imágenes publicados.
python3 - "$KH_SRC" <<'PY'
from pathlib import Path
import sys
for name in ('khook','khook-crds'):
    d=Path(sys.argv[1])/'helm'/name
    (d/'Chart.yaml').write_text((d/'Chart-template.yaml').read_text().replace('${VERSION}','0.0.0-local'))
PY
helm upgrade --install khook-crds "$KH_SRC/helm/khook-crds" \
  --kube-context kind-dev-cluster -n default --set namespace.name=default
helm upgrade --install khook "$KH_SRC/helm/khook" \
  --kube-context kind-dev-cluster -n default --set namespace.name=default \
  --set image.registry=docker.io --set image.repository=library/khook \
  --set image.tag=local-9c3ffe6 --set image.pullPolicy=Never \
  --set kagent.apiUrl=http://kagent-controller.default.svc.cluster.local:8083 \
  --set kagent.timeout=180s
kubectl --context kind-dev-cluster wait --for=condition=Established crd/hooks.kagent.dev
kubectl --context kind-dev-cluster apply -f k8s/remediation-hook.yaml
kubectl --context kind-dev-cluster get hooks
```

Herramientas para esta instalación: Docker, Kind, Helm, Git y Python 3. Un Hook solo
no instala un controlador. Configurar la deduplicación del controlador y observar
sus logs; el prompt además ignora pods ajenos a `app=backend`. Khook invoca el agente
sin aprobación Slack; por eso se aplica **después** de revisar el agente y sus permisos.
La combinación de vías no constituye exclusión mutua entre agentes.

## 6. Simulación y verificación — `simular_errores.sh`

Ejecutar una prueba a la vez, sobre un backend sano, y restaurar entre ellas:

```bash
./simular_errores.sh oom
./simular_errores.sh restaurar
./simular_errores.sh imagen
./simular_errores.sh restaurar
./simular_errores.sh cero
./simular_errores.sh restaurar
```

- `oom`: memoria request y limit a `10Mi`; evita que un request mayor haga rechazar
  el manifiesto. Node suele morir por falta de memoria, pero confirmar `OOMKilled`
  en `lastState.terminated.reason`: según el runtime puede fallar antes con otro
  motivo. No se afirma que todos los entornos produzcan exactamente ese evento.
- `imagen`: imagen inexistente bajo `.invalid`, produce fallo de pull. Con RollingUpdate
  el pod anterior puede seguir sano: observar el pod nuevo y no asumir caída del Service.
- `cero`: no quedan pods; dispara `BackendDown` pero no un evento `pod-restart`.
- `restaurar`: restaura exactamente imagen, recursos y réplicas del baseline; conserva
  otros campos y anotaciones. Espera el rollout. Comprueba UID y resourceVersion para
  no aplicar a un Deployment recreado ni pisar una actualización concurrente.

El baseline se guarda una única vez en `ConfigMap/backend-sre-baseline`, sin env ni
credenciales. Se conserva después de restaurar. Si cambias deliberadamente el baseline,
revisa primero el estado sano y elimina ese ConfigMap manualmente antes de otra prueba.
El script restringe contextos a nombres locales; el nombre no es una garantía frente a
un kubeconfig manipulado. Todas las operaciones especifican contexto y namespace.

`pod-restart` no cubre por sí solo ImagePullBackOff ni Scale=0. Para reaccionar
nativamente a pulls fallidos, añadir otro evento Khook `pod-pending` tras revisar su
política. En este diseño Scale=0 se atiende por `BackendDown` y aprobación Slack.
No se añadieron endpoints públicos que generen artificialmente 500 o retarden el backend.
Los umbrales HTTP se prueban con series sintéticas de promtool.

```bash
kubectl --context kind-dev-cluster get pods -l app=backend -w
kubectl --context kind-dev-cluster get events --sort-by=.lastTimestamp
kubectl --context kind-dev-cluster describe hook sre-remediation-hook
kubectl --context kind-dev-cluster logs deployment/khook --tail=100
# Verificar métricas tras generar peticiones normales a localhost:3010/positions:
curl -fsS http://localhost:3010/metrics
```

Para detener la vía autónoma: eliminar únicamente `Hook/sre-remediation-hook` y
comprobar que no quede una tarea A2A en ejecución antes de restaurar. Desactivar los
workflows detiene la otra vía. La base de datos del repo sigue sin PVC; ninguna
remediación ni simulación suministrada debe borrarla o recrearla.

## Validación repetible

```bash
npm run build --prefix backend
node tests/sre/workflows.test.cjs
python3 tests/sre/simulator.test.py
bash -n simular_errores.sh
kubectl --context kind-dev-cluster apply --dry-run=server \
  -f k8s/observability.yaml -f kagent-openai.yaml -f k8s/agent-sre.yaml -f k8s/n8n.yaml
# Tras instalar Khook:
kubectl --context kind-dev-cluster apply --dry-run=server -f k8s/remediation-hook.yaml
```

Pruebas PromQL con Python/PyYAML y Docker:

```bash
PROM_TEST_DIR=$(mktemp -d)
python3 - "$PROM_TEST_DIR" <<'PY'
import sys,shutil,yaml
from pathlib import Path
out=Path(sys.argv[1])
for obj in yaml.safe_load_all(Path('k8s/observability.yaml').read_text()):
    if obj['kind']=='ConfigMap' and obj['metadata']['name']=='prometheus-config':
        for name,text in obj['data'].items():
            (out/name).write_text(text.replace('/etc/prometheus/alerts.yml','/work/alerts.yml'))
shutil.copy('tests/sre/prometheus.test.yml',out)
PY
docker run --rm --entrypoint /bin/promtool -v "$PROM_TEST_DIR:/work:ro" \
  prom/prometheus:v3.2.1 check config /work/prometheus.yml
docker run --rm --entrypoint /bin/promtool -v "$PROM_TEST_DIR:/work:ro" -w /work \
  prom/prometheus:v3.2.1 test rules prometheus.test.yml
```

Estas pruebas verifican firmas/replays/allowlists, serialización, errores A2A,
clasificación de resultados, métricas, umbrales y restauración con kubectl simulado.
No equivalen a una prueba real de OpenAI, entrega Slack, remediación por MCP o Khook.
La etiqueta `latest` y los permisos amplios son requisitos de laboratorio, no una
propuesta de configuración endurecida de producción.

## Referencias consultadas

- [Kagent API v1alpha2](https://kagent.dev/docs/kagent/0.x/resources/api-ref/) y CRD del clúster 0.6.21.
- [Khook, API y charts](https://github.com/kagent-dev/khook/tree/9c3ffe640d45b54ee0ce7518adc21461731caa0f).
- [Prometheus/Alertmanager: configuración](https://prometheus.io/docs/alerting/latest/configuration/).
- [n8n: autenticación retirada](https://docs.n8n.io/deploy/host-n8n/configure-n8n/user-management.md).
- [n8n: rutas y modos Webhook](https://docs.n8n.io/integrations/builtin/core-nodes/n8n-nodes-base.webhook/).
- [Slack: verificación de firma](https://docs.slack.dev/authentication/verifying-requests-from-slack/).
- [Slack: chat.update](https://docs.slack.dev/reference/methods/chat.update/).
