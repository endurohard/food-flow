import { Resolver } from 'dns/promises';
import https from 'https';
import { TENANT_BASE_DOMAIN, isReservedSubdomain } from './tenant-domain.service';
import type { Enterprise } from './enterprise.service';

const targets = { main:'176.98.155.78', nuhov:'193.233.88.1' };

// Соединяемся только с известным входом. DNS не может перенаправить проверку во внутреннюю сеть.
function probe(host:string, ip:string):Promise<string | undefined> {
  return new Promise((resolve,reject) => {
    const request = https.get({hostname:ip, servername:host, headers:{Host:host}, agent:false,
      path:'/api/enterprises/by-host?host='+encodeURIComponent(host), signal:AbortSignal.timeout(6000)}, res => {
      let body = '';
      res.on('error',reject);
      res.on('data', chunk => {
        body += chunk;
        if (body.length > 65536) request.destroy(new Error('Ответ слишком большой'));
      });
      res.on('end', () => {
        try {
          if (res.statusCode !== 200) return reject(new Error('HTTP '+res.statusCode));
          resolve(JSON.parse(body).enterprise?.id);
        } catch (e) { reject(e); }
      });
    });
    request.on('error',reject);
  });
}

// Внутренний DNS на площадке подменяет адреса FoodFlow локальным IP.
async function publicAnswers(name:string):Promise<string[]> {
  const results = await Promise.all(['ns1.reg.ru','ns2.reg.ru'].map(async ns => {
    const resolver = new Resolver({timeout:2000,tries:2});
    const servers = await resolver.resolve4(ns);
    resolver.setServers(servers);
    return resolver.resolve4(name);
  }));
  return [...new Set(results.flat())];
}

export async function checkEntry(org:Enterprise,
  lookup = publicAnswers,
  verify = probe) {
  const label = org.subdomain;
  if (!label || !/^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$/.test(label) || isReservedSubdomain(label)) return {status:'no_host'};
  const host = label+'.'+TENANT_BASE_DOMAIN;
  const expected = targets[org.connection_server ?? 'main'];
  const ips = await lookup(host).catch(() => [] as string[]);
  const info = {host,expected,ips};
  if (!ips.length) return {...info,status:'unknown'};
  if (ips.some(ip=>ip !== expected)) return {...info,status:'dns'};
  try {
    const id = await verify(host,expected);
    return {...info,status:id === org.id ? 'ready' : 'mismatch'};
  } catch { return {...info,status:'https'}; }
}
