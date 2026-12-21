const fs=require('fs'), assert=require('node:assert/strict'), puppeteer=require('puppeteer-core');
(async()=>{
 const browser=await puppeteer.launch({executablePath:process.env.CHROME_BIN||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});
 try{
 const p=await browser.newPage();p.setDefaultTimeout(2500);p.on('pageerror',e=>console.error(e.message));
 const html=fs.readFileSync('frontend/cash-register.html','utf8');
 assert(html.includes('id="dish-search"'),'В режиме кассы нет поля поиска блюд');
 const js=fs.readFileSync('frontend/js/cash-register.js','utf8');
 await p.setRequestInterception(true);p.on('request',req=>{
 const path=new URL(req.url()).pathname;
 if(path==='/cash-register.html')return req.respond({contentType:'text/html; charset=utf-8',body:html});
 if(path==='/js/cash-register.js')return req.respond({contentType:'application/javascript; charset=utf-8',body:js.replace('  (function init() {',`  window.startTest=async function(items){state.restaurant={id:'r'};state.register={name:'Касса'};state.items=items.filter(i=>!isStopped(i));state.categories=[{id:'d',name:'Десерты'},{id:'c',name:'Кофе'}];loadChecks=function(){};await openTill();};return; (function init() {`)});
 if(path==='/js/auth.js')return req.respond({contentType:'application/javascript',body:'window.AUTH={getUser:()=>({})}'});
 return req.abort();});
 await p.goto('https://fixture.invalid/cash-register.html');
 const items=[['Капучино Маленький','c','0017'],['Капучино Большой','c'],['Мёд','d'],['Капучино стоп','c']].map(([name,category_id,sku],i)=>({id:String(i),name,category_id,sku,price:200,is_available:i!==3}));
 await p.evaluate(items=>window.startTest(items),items);
 const count=()=>p.$$eval('#grid .tile',a=>a.length);const search=async q=>p.$eval('#dish-search',(el,q)=>{el.value=q;el.dispatchEvent(new Event('input'))},q);
 await p.click('#cats [data-id="d"]');assert.equal(await count(),1);await search('  КАПУ  ');assert.equal(await count(),2);
 await search('бол кап');assert.equal(await count(),1);await p.click('#grid .tile');assert.match(await p.$eval('#cart',e=>e.textContent),/Большой/);
 await search('нет такого');assert.equal(await count(),0);await p.click('#dish-clear');assert.equal(await count(),1);
 await search('0017');assert.equal(await count(),1);await search('мед');assert.equal(await count(),1);
 await p.focus('#dish-search');await p.keyboard.press('Escape');assert.equal(await p.$eval('#dish-search',e=>e.value),'');
 await search('кап');await p.click('#cats [data-id="c"]');assert.equal(await count(),2);assert.equal(await p.$eval('#dish-search',e=>e.value),'');
 await p.setViewport({width:800,height:480});assert(await p.$eval('#dish-search',e=>e.getBoundingClientRect().width>150));
 console.log('OK: категории, поиск, стоп-лист, артикул, чек, сброс, 800×480');
 }finally{await browser.close()}
})().catch(e=>{console.error(e);process.exitCode=1});