#!/usr/bin/env bash
# 6. Fallos deliberados SOLO en el Kind local. No invocar automáticamente en despliegues.
# Guarda baseline sin env/credenciales en ConfigMap; persiste entre invocaciones.
set -euo pipefail
CONTEXT="${KUBE_CONTEXT:-kind-dev-cluster}"
NAMESPACE=default
DEPLOYMENT=backend
BASELINE=backend-sre-baseline
[[ "$CONTEXT" == kind-* || "$CONTEXT" == rancher-desktop || "$CONTEXT" == docker-desktop ]] || {
  echo 'Se rechaza un contexto que no sea local.' >&2; exit 1;
}
command -v kubectl >/dev/null
command -v python3 >/dev/null
k() { kubectl --context "$CONTEXT" -n "$NAMESPACE" "$@"; }
case "${1:-}" in
  oom|1) mode=oom ;;
  imagen|image|2) mode=imagen ;;
  cero|scale|3) mode=cero ;;
  restaurar|restore|4) mode=restaurar ;;
  *) echo "Uso: $0 {oom|imagen|cero|restaurar}"; exit 2 ;;
esac
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Archivos temporales privados: nunca imprimir spec/env del Deployment.
umask 077
k get deployment "$DEPLOYMENT" -o json > "$work/live.json"
k get configmap "$BASELINE" --ignore-not-found -o json > "$work/baseline-cm.json"
if [[ ! -s "$work/baseline-cm.json" ]]; then
  [[ "$mode" != restaurar ]] || { echo 'No existe baseline para restaurar.' >&2; exit 1; }
  python3 - "$work/live.json" "$work/cm.json" <<'PY'
import sys,json
p=json.load(open(sys.argv[1])); containers=p['spec']['template']['spec']['containers']
c=next(c for c in containers if c['name']=='backend')
if p['spec'].get('replicas',1)<1 or p['status'].get('availableReplicas',0)<1:
 raise SystemExit('El primer baseline exige un backend disponible con réplicas >0.')
b={'uid':p['metadata']['uid'],'replicas':p['spec'].get('replicas',1),
   'container':'backend','image':c['image'],'resources':c.get('resources',{})}
cm={'apiVersion':'v1','kind':'ConfigMap','metadata':{'name':'backend-sre-baseline','namespace':'default'},'data':{'baseline.json':json.dumps(b)}}
json.dump(cm,open(sys.argv[2],'w'))
PY
  # create, no apply: una ejecución concurrente no sobrescribe el original.
  k create -f "$work/cm.json"
  k get configmap "$BASELINE" -o json > "$work/baseline-cm.json"
fi
python3 - "$work/live.json" "$work/baseline-cm.json" "$mode" "$work/patch.json" <<'PY'
import sys,json
p=json.load(open(sys.argv[1])); b=json.loads(json.load(open(sys.argv[2]))['data']['baseline.json'])
if p['metadata']['uid']!=b['uid']: raise SystemExit('UID distinto del baseline; revisar manualmente. No se modifica nada.')
i=next(i for i,c in enumerate(p['spec']['template']['spec']['containers']) if c['name']==b['container'])
base=f'/spec/template/spec/containers/{i}'
ops=[{'op':'test','path':'/metadata/resourceVersion','value':p['metadata']['resourceVersion']}]
def add(path,value): ops.append({'op':'add','path':path,'value':value})
mode=sys.argv[3]
if mode=='oom':
 # request <= límite para evitar rechazo del API server antes de inducir OOM.
 r=p['spec']['template']['spec']['containers'][i].get('resources',{})
 r.setdefault('requests',{})['memory']='10Mi'; r.setdefault('limits',{})['memory']='10Mi'
 add(base+'/resources',r)
elif mode=='imagen': add(base+'/image','registry.invalid/ai4devs/backend:simulated-imagepullbackoff')
elif mode=='cero': add('/spec/replicas',0)
else:
 add(base+'/image',b['image']); add(base+'/resources',b['resources']); add('/spec/replicas',b['replicas'])
json.dump(ops,open(sys.argv[4],'w'))
PY
k patch deployment "$DEPLOYMENT" --type=json --patch-file "$work/patch.json"
if [[ "$mode" == restaurar ]]; then
  k rollout status deployment/backend --timeout=180s
  echo 'Imagen, recursos y réplicas restaurados. Baseline conservado para futuras pruebas.'
else
  echo "Fallo solicitado: $mode. Khook puede remediarlo antes de que lo observes."
  echo "Observar: kubectl --context $CONTEXT -n default get pods -l app=backend -w"
  echo "Recuperar: $0 restaurar"
fi
