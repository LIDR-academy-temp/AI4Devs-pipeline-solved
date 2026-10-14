#!/usr/bin/env python3
"""Create database credentials for a fresh local deployment without storing them in Git."""
import argparse
import getpass
import json
import subprocess
from urllib.parse import quote

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--context', default='kind-dev-cluster')
parser.add_argument('--user', default='postgres')
parser.add_argument('--database', default='LTIdb')
args = parser.parse_args()
password = getpass.getpass('PostgreSQL password (must match an existing database): ')
if not password:
    raise SystemExit('A password is required.')
url = f'postgresql://{quote(args.user, safe="")}:{quote(password, safe="")}@db:5432/{quote(args.database, safe="")}'
obj = {
    'apiVersion': 'v1', 'kind': 'Secret',
    'metadata': {'name': 'app-db-credentials', 'namespace': 'default'},
    'type': 'Opaque',
    'stringData': {'POSTGRES_PASSWORD': password, 'DATABASE_URL': url},
}
# create intentionally refuses to overwrite credentials of an existing database.
subprocess.run(['kubectl', '--context', args.context, '-n', 'default', 'create', '-f', '-'],
               input=json.dumps(obj), text=True, check=True)
