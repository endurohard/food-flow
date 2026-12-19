"""Изолированный обработчик Nuhov: принимает только одну метку и профиль FoodFlow."""
import fcntl
import json
import os
import re
import shutil
import subprocess
import ssl
import sys
import tempfile
import urllib.parse
import urllib.request
import uuid
from pathlib import Path

MAIN = '176.98.155.78'
EDGE = '193.233.88.1'
DOMAIN = 'food-flow.ru'
RESERVED = set('www api admin app mail smtp imap pop ftp cdn static assets grafana kong status help support docs test dev staging login auth pos kiosk downloads'.split())


def host(label):
    if not re.fullmatch('[a-z0-9][a-z0-9-]{0,61}[a-z0-9]', label) or label in RESERVED:
        raise ValueError('Недопустимый поддомен')
    return label + '.' + DOMAIN


def change(zone, label, profile):
    host(label)
    def records(name):
        return [(r['rectype'],r['content']) for r in zone if r['subname'].lower()==name]
    if records('*') != [('A',MAIN)] or profile not in ('main','nuhov'):
        raise ValueError('Нет безопасного возврата на основной адрес')
    current = records(label)
    if current == [('A',EDGE)]:
        return None if profile == 'nuhov' else 'remove_record'
    if current:
        raise ValueError('Конфликт записей')
    return 'add_alias' if profile == 'nuhov' else None


def route(cfg,label):
    name = host(label)
    anchor = '    default_backend local_https_backend\n'
    if cfg.count(anchor) != 1 or cfg.count('backend ff_vdoh_origin\n') < 1:
        raise ValueError('Изменился формат HAProxy')
    rule = (f'    acl ff_{label} req.ssl_sni -i {name}\n'
            f'    use_backend ff_vdoh_origin if ff_{label}\n')
    if rule in cfg:
        return cfg
    if name in cfg or 'acl ff_'+label+' ' in cfg:
        raise ValueError('Конфликт маршрута')
    return cfg.replace(anchor,rule+anchor)


def run(*args):
    return subprocess.check_output(args,timeout=18,stderr=subprocess.DEVNULL,text=True)


def prepare(label):
    name = host(label)
    ha = Path('/etc/haproxy/zov-relays.cfg')
    ng = Path('/etc/nginx/sites-enabled/foodflow-'+label)
    old = ha.read_text()
    new = route(old,label)
    if new == old and ng.exists() and 'server_name '+name+';' in ng.read_text():
        return
    if os.path.lexists(ng) or new == old:
        raise ValueError('Неоднозначная конфигурация')
    template = Path('/etc/nginx/sites-enabled/foodflow-vdoh').read_text()
    if 'server_name vdoh.food-flow.ru;' not in template or 'http://176.98.155.78:80' not in template:
        raise ValueError('Неизвестный шаблон')
    backup = Path(tempfile.mkdtemp(dir='/root',prefix='foodflow-'))
    shutil.copy2(ha,backup/'before.cfg')
    candidate = backup/'candidate.cfg'
    shutil.copy2(ha,candidate)
    candidate.write_text(new)
    run('/usr/sbin/haproxy','-c','-f',str(candidate))
    if ha.read_text()!=old:
        raise RuntimeError('Параллельное изменение')
    with ng.open('x') as out:
        out.write(template.replace('vdoh.food-flow.ru',name))
    try:
        run('/usr/sbin/nginx','-t')
        os.replace(candidate,ha)
        run('systemctl','reload','haproxy-zov-relays','nginx')
        run('systemctl','is-active','haproxy-zov-relays','nginx')
    except Exception:
        if ha.read_text()==new:
            shutil.copy2(backup/'before.cfg',ha)
        ng.unlink()
        run('systemctl','reload','haproxy-zov-relays','nginx')
        raise


def verify(name,ip,owner):
    args = ['curl','--noproxy','*','--max-time','10','-fsS','--resolve',f'{name}:443:{ip}']
    url = 'https://'+name
    data = json.loads(run(*args,url+'/api/enterprises/by-host?host='+name))
    if data['enterprise']['id'] != owner or '<title>Вход — FoodFlow</title>' not in run(*args,url+'/admin-panel/login.html'):
        raise ValueError('Проверка организации не прошла')


def reg(method,**params):
    # Только на x99: используем действующую конфигурацию, не копируем её на входные серверы.
    script = Path('/usr/local/bin/regru-dns.sh').read_text()
    login = re.search(r'(?m)^USERNAME=\$\{REGRU_USER:-([^}]+)\}$',script)
    if not login:
        raise ValueError('Не найден логин регистратора')
    username = login.group(1).strip("'\"")
    password = Path('/etc/regru.pass').read_text().rstrip('\r\n')
    context = ssl.create_default_context()
    context.load_cert_chain('/etc/ssl/regru/client.crt','/etc/ssl/regru/client.key')
    payload = dict(username=username,password=password,domains=[{'dname':DOMAIN}],**params)
    body = urllib.parse.urlencode(dict(input_format='json',output_format='json',input_data=json.dumps(payload))).encode()
    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,*args):
            return None
    with urllib.request.build_opener(NoRedirect,urllib.request.HTTPSHandler(context=context)).open('https://api.reg.ru/api/regru2/zone/'+method,body,timeout=15) as response:
        data = json.load(response)
    domain, = data['answer']['domains']
    if data['result']!='success' or domain['result']!='success' or domain['dname']!=DOMAIN:
        raise ValueError('REG.RU отклонил запрос')
    return domain


def sync_record(label,profile):
    action = change(reg('get_resource_records')['rrs'],label,profile)
    if action:
        params = dict(ipaddr=EDGE) if action=='add_alias' else dict(record_type='A',content=EDGE)
        reg(action,subdomain=label,**params)
        if change(reg('get_resource_records')['rrs'],label,profile):
            return False
    return True


def apply(job,dns=False):
    label,profile,owner = job['subdomain'],job['connection_server'],str(uuid.UUID(job['id']))
    name = host(label)
    if profile not in ('main','nuhov'):
        raise ValueError()
    verify(name,MAIN,owner)
    if profile=='nuhov':
        if not dns:
            prepare(label)
        verify(name,EDGE,owner)
    if not dns:
        return 'prepared'
    if not sync_record(label,profile):
        return 'checking'
    ip = EDGE if profile=='nuhov' else MAIN
    for ns in ('ns1.reg.ru','ns2.reg.ru'):
        if run('dig','+short','+tries=1','+time=4','@'+ns,name,'A').split()!=[ip]:
            return 'checking'
    verify(name,ip,owner)
    return 'done'


if __name__=='__main__':
    os.umask(0o077)
    with open('/run/foodflow-entry.lock','w') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        try:
            print(apply(json.loads(sys.stdin.readline(1024)),sys.argv[1:]==['--dns']))
        except Exception as exc:
            print('failed')
            print(type(exc).__name__,file=sys.stderr)