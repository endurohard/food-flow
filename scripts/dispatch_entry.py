"""Задания DNS обрабатываются независимо от API и без пароля регистратора на основном сервере."""
import json
from pathlib import Path
import subprocess
import uuid

HOME = Path.home()
SSH = ['ssh','-F','/dev/null','-o','BatchMode=yes','-o','ConnectTimeout=8',
       '-o','IdentitiesOnly=yes','-o','StrictHostKeyChecking=yes',
       '-o','UserKnownHostsFile='+str(HOME/'.ssh/foodflow_known_hosts'),
       '-i',str(HOME/'.ssh/foodflow_entry'),'root@193.233.88.1']


DNS = SSH[:-5] + ['-o','UserKnownHostsFile='+str(HOME/'.ssh/foodflow_dns_hosts'),
                  '-i',str(HOME/'.ssh/foodflow_dns'),'itadmin@192.168.6.191']


def dispatch(job):
    payload = json.dumps(job)+'\n'
    if subprocess.check_output(SSH,input=payload,text=True,timeout=120).strip() != 'prepared':
        return 'failed'
    return subprocess.check_output(DNS,input=payload,text=True,timeout=120).strip()


def sql(text):
    return subprocess.check_output(['docker','exec','-i','food-flow-postgres','psql','-XAtq',
        '-v','ON_ERROR_STOP=1','-U','foodflow','-d','foodflow'],input=text,text=True,timeout=12).splitlines()


def process():
    # Изменившееся за время обращения к регистратору задание не отмечаем выполненным.
    rows = sql("""SELECT json_build_object('id',id,'subdomain',subdomain,'connection_server',connection_server,'version',xmin::text)
       FROM enterprises WHERE entry_state <> 'done' AND entry_retry_at <= now() AND is_active
       ORDER BY entry_retry_at LIMIT 5;""")
    for row in rows:
        job = json.loads(row)
        version = int(job.pop('version'))
        enterprise = uuid.UUID(job['id'])
        try:
            state = dispatch(job)
        except subprocess.SubprocessError:
            state = 'failed'
        if state not in ('checking','credentials','failed','done'):
            state = 'failed'
        delay = {'credentials':15,'failed':5,'checking':2,'done':0}[state]
        sql(f"""UPDATE enterprises SET entry_state='{state}',
          entry_retry_at=CASE WHEN {delay}=0 THEN NULL ELSE now()+interval '{delay} minutes' END
          WHERE id='{enterprise}' AND xmin::text='{version}';""")
        print(enterprise,state)


if __name__ == '__main__':
    process()