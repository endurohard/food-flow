// Запуск вручную: node frontend/admin-panel/js/__tests__/sales-overview.browser.cjs
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const puppeteer = require('puppeteer-core');

(async () => {
  const browser = await puppeteer.launch({executablePath: process.env.CHROME_PATH || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'});
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.setViewport({width:1440,height:1050});
    await page.setRequestInterception(true);
    page.on('request', req => {
      const {origin, pathname} = new URL(req.url());
      if (origin !== 'http://foodflow.test') return req.abort();
      if (pathname.endsWith('/auth.js')) return req.respond({contentType:'application/javascript',body:`
        window.calls = [];
        window.AUTH = {requireAuth(){}, getRole:()=> 'admin', getUser:()=> ({}), fetch: async url => {
          calls.push(url);
          if (url === '/api/restaurants') return Response.json({restaurants:[{id:'abc-def', name:'Центр'}]});
          if (!url.startsWith('/api/finance/reports/sales-overview?')) return Response.json({orders:[]});
          if (window.fail) return new Response('',{status:503});
          const from = Date.parse(new URL(url,location.href).searchParams.get('from'));
          const days = [10,14,9,16,12,20,19].map((count,i)=>({date:new Date(from+i*86400000).toISOString().slice(0,10),revenue:count*500,count,avg:500}));
          return Response.json({days, current:{revenue:50000,count:100,avg:500}, previous:{revenue:40000,count:64,avg:625},
            payments:[{name:'card',amount:32000},{name:'Наличные',amount:18000}],
            products:[{name:'Кофе <img>',qty:50,amount:15000},{name:'Завтрак',qty:50,amount:35000}],
            staff:[{name:'Анна',amount:50000}], visits:{unique:53,repeat:12},loyalty:{rating:null,count:0},services:null});
        }};`});
      if (pathname.endsWith('stock-alerts.js')) return req.respond({body:''});
      const file = path.join(__dirname,'../../..',pathname);
      if (!fs.existsSync(file)) return req.abort();
      return req.respond({contentType:({'.js':'application/javascript','.css':'text/css','.html':'text/html; charset=utf-8'})[path.extname(file)],body:fs.readFileSync(file)});
    });
    await page.goto('http://foodflow.test/admin-panel/analytics.html');
    const overview = '#salesOverview';
    await page.waitForSelector(overview+' svg',{timeout:2000});
    const text = () => page.$eval(overview, el=>el.innerText);
    const content = await text();
    for (const label of ['+25%', '−20%', 'Карта','Кофе <img>', 'Анна','53','Нет данных','Рейтинг услуг']) assert.ok(content.includes(label), content);
    assert.equal(await page.$$eval('#salesOverview svg', els=>els.length),3);
    assert.equal(await page.$('#salesOverview img'),null);
    assert.ok(content.indexOf('Завтрак') < content.indexOf('Кофе'));
    assert.ok(await page.evaluate(()=>calls.some(c=>c.includes('sales-overview?')&&!c.includes('restaurantId'))));
    const offsets = await page.$$eval('.so-revenue .so-axis span', labels => labels.map(label => {
      const card = label.closest('article');
      const index = [...card.querySelectorAll('title')].findIndex(t => t.textContent.startsWith(label.textContent.split('.').reverse().join('-'),5));
      const center = el => el.getBoundingClientRect().left + el.getBoundingClientRect().width/2;
      return Math.abs(center(label)-center(card.querySelectorAll('circle')[index]));
    }));
    assert.ok(offsets.every(x=>x<15),String(offsets));
    if (process.env.PREVIEW) await page.screenshot({path:process.env.PREVIEW});
    await page.click('[aria-controls="salesDetails"]');
    await page.waitForSelector('#anSeg',{visible:true,timeout:1500});
    await page.click('[aria-controls="salesOverview"]');
    await page.evaluate(()=>window.fail=true);
    await page.select('#salesOverview select','abc-def');
    assert.match(await text(),/503/);
    assert.doesNotMatch(await text(),/Анна/);
    assert.ok(await page.evaluate(()=>calls.some(c=>c.includes('restaurantId=abc-def'))));
    await page.evaluate(()=>window.fail=false);
    await page.click('#salesOverview [data-retry]');
    await page.waitForSelector('#salesOverview svg',{timeout:1500});
    for (const width of [1024,390,320]) {
      await page.setViewport({width,height:850});
      assert.ok(await page.$eval(overview,el=>el.scrollWidth<=el.clientWidth && el.getBoundingClientRect().right<=innerWidth),`Ширина ${width}`);
    }
    assert.deepEqual(errors,[]);
    console.log('Обзор, графики, вкладки, фильтр, ошибка и повтор, адаптивность: OK');
  } finally { await browser.close(); }
})();
