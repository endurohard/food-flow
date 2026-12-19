import { EnterpriseService } from '../enterprise.service';
const svc = Object.create(EnterpriseService.prototype);
const query = jest.fn(async (_sql:string, _params:any[]) => ({rows:[{id:'one'}]}));
svc.pool = {query};
it('суперадмин меняет сервер адресно, без произвольного IP', async () => {
  await svc.updateEnterprise('one',{connection_server:'nuhov'},true);
  expect(query).toHaveBeenCalledWith(expect.stringMatching(/connection_server = \$1[\s\S]*WHERE id = \$2/), ['nuhov','one']);
  await expect(svc.updateEnterprise('one',{connection_server:'1.2.3.4'},true)).rejects.toMatchObject({statusCode:400});
  await expect(svc.updateEnterprise('one',{connection_server:'main'})).rejects.toMatchObject({statusCode:403});
});

it('проверяет адрес и владельца, различает DNS и HTTPS', async () => {
  const {checkEntry} = require('../tenant-entry');
  const org = {id:'one',subdomain:'coffee',connection_server:'nuhov'};
  const probe = jest.fn(async () => 'one');
  const check = (ips:string[]) => checkEntry(org,async()=>ips,probe);
  expect((await check(['176.98.155.78'])).status).toBe('dns');
  expect((await check(['193.233.88.1','176.98.155.78'])).status).toBe('dns');
  expect(probe).not.toHaveBeenCalled();
  expect((await check(['193.233.88.1'])).status).toBe('ready');
  expect(probe).toHaveBeenCalledWith('coffee.food-flow.ru','193.233.88.1');
  probe.mockResolvedValueOnce('two');
  expect((await check(['193.233.88.1'])).status).toBe('mismatch');
  probe.mockRejectedValueOnce(new Error());
  expect((await check(['193.233.88.1'])).status).toBe('https');
});
