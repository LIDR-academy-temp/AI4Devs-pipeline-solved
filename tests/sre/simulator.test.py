"""Prueba el script real con kubectl simulado; nunca modifica Kubernetes."""
import json, os, pathlib, subprocess, tempfile
root = pathlib.Path(__file__).resolve().parents[2]
with tempfile.TemporaryDirectory() as td:
    tmp = pathlib.Path(td)
    original = {'metadata': {'uid': 'test-uid', 'resourceVersion': '1'},
                'spec': {'replicas': 2, 'template': {'spec': {'containers': [
                    {'name': 'sidecar', 'image': 'sidecar:1'},
                    {'name': 'backend', 'image': 'backend:known', 'resources': {
                        'requests': {'cpu': '100m', 'memory': '64Mi'},
                        'limits': {'memory': '256Mi'}}, 'env': [{'name': 'PRIVATE', 'value': 'must-not-be-saved'}]}
                ]}}}, 'status': {'availableReplicas': 2}}
    (tmp / 'live.json').write_text(json.dumps(original))
    (tmp / 'kubectl').write_text('''#!/usr/bin/env python3
import sys,json,os,pathlib
p=pathlib.Path(os.environ['MOCK_CLUSTER'])
a=sys.argv[5:]
if a[:2]==['get','deployment']: print((p/'live.json').read_text())
elif a[:2]==['get','configmap']:
 if (p/'cm.json').exists(): print((p/'cm.json').read_text())
elif a[0]=='create': (p/'cm.json').write_text(pathlib.Path(a[2]).read_text())
elif a[0]=='patch':
 doc=json.loads((p/'live.json').read_text()); ops=json.loads(pathlib.Path(a[-1]).read_text())
 for op in ops:
  parts=op['path'].split('/')[1:]; cur=doc
  for key in parts[:-1]: cur=cur[int(key)] if isinstance(cur,list) else cur[key]
  key=int(parts[-1]) if isinstance(cur,list) else parts[-1]
  if op['op']=='test': assert cur[key]==op['value']
  else: cur[key]=op['value']
 doc['metadata']['resourceVersion']=str(int(doc['metadata']['resourceVersion'])+1)
 (p/'live.json').write_text(json.dumps(doc))
elif a[0]=='rollout': pass
else: raise SystemExit('Unexpected args: '+repr(a))
''')
    (tmp / 'kubectl').chmod(0o755)
    env={**os.environ, 'PATH': str(tmp)+os.pathsep+os.environ['PATH'], 'MOCK_CLUSTER': td, 'KUBE_CONTEXT':'kind-test'}
    for mode in ['oom','imagen','cero']:
        subprocess.run(['bash',str(root/'simular_errores.sh'),mode],env=env,check=True,capture_output=True)
        live=json.loads((tmp/'live.json').read_text())
        c=live['spec']['template']['spec']['containers'][1]
        if mode=='oom': assert c['resources']['requests']['memory']==c['resources']['limits']['memory']=='10Mi'
        if mode=='imagen': assert c['image'].startswith('registry.invalid/')
        if mode=='cero': assert live['spec']['replicas']==0
        assert 'must-not-be-saved' not in (tmp/'cm.json').read_text()
        subprocess.run(['bash',str(root/'simular_errores.sh'),'restaurar'],env=env,check=True,capture_output=True)
        assert json.loads((tmp/'live.json').read_text())['spec']==original['spec']
    bad=subprocess.run(['bash',str(root/'simular_errores.sh'),'oom'],env={**env,'KUBE_CONTEXT':'gke-production'},capture_output=True)
    assert bad.returncode!=0
    live=json.loads((tmp/'live.json').read_text()); live['metadata']['uid']='recreated'; (tmp/'live.json').write_text(json.dumps(live))
    bad=subprocess.run(['bash',str(root/'simular_errores.sh'),'restaurar'],env=env,capture_output=True)
    assert bad.returncode!=0
print('OK: OOM, imagen, cero, restauración exacta, baseline sin secretos, protección contexto/UID.')
