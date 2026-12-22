// Run from root with TS_NODE_PROJECT=services/order-service/tsconfig.json node -r ts-node/register/transpile-only scripts/test-checks-pg.cjs
const {randomUUID:id}=require('crypto'),fs=require('fs'),os=require('os'),path=require('path'),assert=require('node:assert/strict'),{execFileSync:run}=require('child_process');
process.env.JWT_SECRET=id();
const express=require('express'),jwt=require('jsonwebtoken'),{Client}=require('pg'),chrome=require('puppeteer-core');
const {createPosRouter}=require('../services/order-service/src/routes/pos'),{PosRefundService}=require('../services/order-service/src/services/pos-refund.service');
(async()=>{
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'ffrc-')),dbdir=dir+'/db';
const [org,pt,reg,user,session,item,shift]=Array.from({length:7},()=>id());
run('initdb',['-D',dbdir,'-A','trust','--locale=C','-E','UTF8']);run('pg_ctl',['-D',dbdir,'-l',dir+'/log','-o',`-k ${dir} -h ''`,'-w','start']);
const db=new Client({host:dir,database:'postgres'});let browser,srv;
try{await db.connect();await db.query(`CREATE TABLE enterprises(id uuid primary key,timezone text);CREATE TABLE restaurants(id uuid primary key,enterprise_id uuid);CREATE TABLE users(id uuid primary key,first_name text,last_name text);INSERT INTO enterprises VALUES('${org}','Europe/Moscow');INSERT INTO restaurants VALUES('${pt}','${org}');INSERT INTO users VALUES('${user}','Test','Cashier');CREATE TABLE cash_register_sessions AS SELECT '${session}'::uuid id,'${user}'::uuid user_id,'${reg}'::uuid register_id,'active'::text status,now()+interval '1 hour' expires_at;
CREATE TABLE cash_registers AS SELECT '${reg}'::uuid id,'${org}'::uuid enterprise_id,'${pt}'::uuid restaurant_id,'Касса'::text name,'open'::text status,'2026-12-22 04:00+03'::timestamptz opened_at;
CREATE TABLE cash_daily_reports AS SELECT '${shift}'::uuid id,enterprise_id,id register_id,'2026-12-21 22:00+03'::timestamptz opened_at,'2026-12-22 03:00+03'::timestamptz closed_at FROM cash_registers;
CREATE TABLE orders AS SELECT gen_random_uuid() id, '${org}'::uuid enterprise_id,'${pt}'::uuid restaurant_id, 'N-'||n order_number, (case when n=1 then '2026-12-21 23:00+03' when n=2 then '2026-12-22 02:00+03' else '2026-12-22 05:00+03' end)::timestamptz created_at,1 subtotal,0 discount_amount,1 total,0 refunded_amount,'cash'::text payment_method,'completed'::text payment_status,'completed'::text status FROM generate_series(1,304)n;
CREATE TABLE pos_sales AS SELECT enterprise_id,restaurant_id,id order_id,'${user}'::uuid cashier_id,'${reg}'::uuid register_id,created_at,status FROM orders WHERE order_number<>'N-2';UPDATE pos_sales SET register_id=gen_random_uuid() WHERE order_id=(SELECT id FROM orders WHERE order_number='N-304');
CREATE TABLE cash_operations AS SELECT gen_random_uuid() id,enterprise_id,id order_id,'${reg}'::uuid register_id,'${user}'::uuid performed_by,created_at,'sale'::text operation_type,total amount,payment_method FROM orders WHERE order_number IN ('N-1','N-2');
CREATE TABLE payments AS SELECT enterprise_id,id order_id,'completed'::text status,total amount,payment_method,created_at FROM orders;
CREATE TABLE order_items(id uuid,menu_item_id uuid,order_id uuid,quantity int,refunded_quantity int,unit_price numeric,subtotal numeric);CREATE TABLE menu_items(id uuid,name text);CREATE TABLE pos_refunds(order_id uuid,kind text,amount numeric,reason text,new_payment_method text,created_at timestamptz,approved_by uuid);`);
await db.query(fs.readFileSync('database/migrations/051_pos_open_checks.sql','utf8'));
const app=express();app.use(express.json());let fail=false;
let delaySave=false;
app.post('/api/pos/checks',(req,res,next)=>delaySave?setTimeout(next,500):next());
app.get('/api/pos/checks',(req,res,next)=>fail?res.sendStatus(503):next());
app.use('/api/pos',createPosRouter({},db,new PosRefundService(db,process.env.JWT_SECRET)));
const token=jwt.sign({userId:user,enterpriseId:org,role:'restaurant_owner',enterpriseRole:'owner'},process.env.JWT_SECRET,{expiresIn:120});
app.get('/js/auth.js',(_,res)=>res.type('js').send(`window.AUTH={getToken:()=> '${token}',getUser:()=>({})}`));
app.get('/js/cash-register.js',(_,res)=>res.type('js').send(fs.readFileSync('frontend/js/cash-register.js','utf8').replace('  (function init() {',`state.restaurant={id:'${pt}'};state.register={id:'${reg}',name:'Касса'};state.sessionId='${session}';state.items=[{id:'${item}',name:'Чай',price:100}];openTill();return;(function init() {`)));
app.use(express.static('frontend'));srv=app.listen(0,'127.0.0.1');await require('events').once(srv,'listening');const origin='http://127.0.0.1:'+srv.address().port;
browser=await chrome.launch({executablePath:process.env.CHROME_BIN||'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',headless:true});const p=await browser.newPage();p.setDefaultTimeout(3500);p.on('pageerror',e=>console.log(e.message));await p.goto(origin+'/cash-register.html');await p.click('#grid .tile');await p.click('#btn-hold');await p.waitForFunction(()=>document.querySelector('#checks-count').textContent==='1');await p.reload();await p.click('#btn-checks');await p.waitForSelector('[data-open]');console.log('PG hold and reload OK');
fail=true;await p.click('#btn-checks-close');const bad=p.waitForResponse(r=>r.status()===503);await p.click('#btn-checks');await bad;await new Promise(r=>setTimeout(r,200));assert.match(await p.$eval('#checks-error',el=>el.textContent),/не загрузились/);assert.doesNotMatch(await p.$eval('#checks-list',el=>el.textContent),/Чеков нет|чеков нет/);fail=false;await p.click('#checks-retry');await p.waitForSelector('[data-open]');await p.click('[data-open]');await p.click('#grid .tile');await p.click('#btn-hold');await p.waitForFunction(()=>document.querySelector('#till-ok').textContent.includes('отложен'));await p.reload();await p.click('#btn-checks');await p.waitForSelector('[data-open]');assert.equal((await db.query('SELECT items FROM pos_open_checks')).rows[0].items[0].quantity,2);console.log('retry + update OK');
await p.click('#btn-checks-close');await p.click('#btn-receipts');await p.waitForFunction(()=>document.querySelectorAll('.rc-row').length===301);await p.select('#rc-shift',shift);await p.waitForFunction(()=>document.querySelectorAll('.rc-row').length===2);await p.click('.rc-row');assert.equal(await p.$('#btn-rc-refund-all'),null);console.log('301 receipts, register isolation, archive, midnight, legacy payment, no doubles OK');
await p.click('#btn-receipts-close');await p.click('#grid .tile');delaySave=true;
const sent=p.waitForRequest(r=>r.method()==='POST'&&r.url().endsWith('/pos/checks'));
await p.click('#btn-hold');await sent;await p.reload();await p.click('#btn-checks');
await p.waitForFunction(()=>document.querySelectorAll('[data-open]').length===2);
assert.equal((await db.query('SELECT count(*) FROM pos_open_checks')).rows[0].count,'2');console.log('reload before POST response OK');
}finally{if(browser)await browser.close();if(srv)srv.close();await db.end();run('pg_ctl',['-D',dbdir,'-w','stop']);fs.rmSync(dir,{recursive:true,force:true})}
})().catch(e=>{console.error(e);process.exitCode=1});