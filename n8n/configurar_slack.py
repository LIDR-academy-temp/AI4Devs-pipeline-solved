#!/usr/bin/env python3
"""Configura Slack localmente sin imprimir secretos ni cambiar N8N_ENCRYPTION_KEY."""
import getpass
import json
import subprocess
from urllib.parse import urlparse

context = 'kind-dev-cluster'
values = {
    'SLACK_BOT_TOKEN': getpass.getpass('Slack bot token: '),
    'SLACK_SIGNING_SECRET': getpass.getpass('Slack signing secret: '),
    'SLACK_TEAM_ID': input('Slack team ID: ').strip(),
    'SLACK_CHANNEL_ID': input('Slack channel ID: ').strip(),
    'SLACK_ALLOWED_USER_IDS': input('User IDs autorizados, separados por comas: ').strip(),
    'WEBHOOK_URL': input('URL HTTPS pública del receptor n8n: ').strip().rstrip('/') + '/',
}
url = urlparse(values['WEBHOOK_URL'])
if not all(values.values()) or url.scheme != 'https' or not url.netloc:
    raise SystemExit('Completar todos los campos y usar una URL HTTPS válida.')
subprocess.run(
    ['kubectl', '--context', context, '-n', 'default', 'patch', 'secret',
     'sre-integrations', '--type=merge', '--patch-file=/dev/stdin'],
    input=json.dumps({'stringData': values}), text=True, check=True,
)
subprocess.run(['kubectl', '--context', context, '-n', 'default', 'rollout',
                'restart', 'deployment/n8n'], check=True)
print('Slack configurado. Publica los dos workflows desde la UI de n8n.')
