(function(){
  'use strict';
  async function list(api,org){
    if(!org) throw Error('Сначала войдите в организацию.');
    const rows=[];
    do {
      const page=await api('/api/restaurants?limit=100&offset='+rows.length);
      if(!Array.isArray(page.restaurants)||page.restaurants.some(p=>p.enterprise_id!==org)) throw Error('Не удалось подтвердить организацию. Войдите заново.');
      rows.push(...page.restaurants);
      if(!page.restaurants.length||rows.length>=Number(page.total||0))break;
    } while(rows.length<10000);
    return rows;
  }
  async function save(api,org,values,id){
    const body={name:String(values.name||'').trim()};
    if(!org || !body.name)throw Error('Введите название точки.');
    for(const key of ['phone','opensAt','closesAt','deliveryFee','minimumOrder']){
      const value=String(values[key]??'').trim();
      if(value) body[key]=['deliveryFee','minimumOrder'].includes(key)?Number(value):value;
      else if(id && key in values)body[key]=null;
    }
    const result=await api('/api/restaurants'+(id?'/'+encodeURIComponent(id):''),id?'PUT':'POST',body);
    const row=result.restaurant;
    if(!row?.id || (id && row.id!==id) || row.enterprise_id!==org)throw Error('Не удалось подтвердить запись. Обновите список перед повтором.');
    const rows=await list(api,org);
    if(!rows.some(p=>p.id===row.id && p.name===body.name))throw Error('Точка не найдена при повторной проверке. Обновите список.');
    return rows;
  }
  if(typeof module!=='undefined'){module.exports={save,list};return;}
  const $=id=>document.getElementById(id);
  const form=$('pointForm'), msg=$('pointNotice'),box=$('pointList'),user=AUTH.getUser()||{};
  const org=user.enterpriseId||user.enterprise_id;
  const manage=['owner','admin','restaurant_owner','manager'].includes(user.enterpriseRole||user.enterprise_role||user.role);
  let editing=null,rows=[],busy=false;
  async function api(url,method='GET',body){
    const now=AUTH.getUser()||{};
    if(!org||(now.enterpriseId||now.enterprise_id)!==org) throw Error('Организация изменилась. Обновите страницу.');
    const res=await AUTH.fetch(url,{method,body:JSON.stringify(body),cache:'no-store'});
    const json=await res.json().catch(()=>({}));
    if(!res.ok) throw Error(res.status===403?'Недостаточно прав. Обратитесь к владельцу организации.':json.message||json.error||'Ошибка загрузки точек');
    return json;
  }
  function notice(t,bad=false){msg.textContent=t;msg.style.color=bad?'#b42318':'var(--admin-text,#216a52)';}
  function edit(p){
    if(busy)return;
    editing=p?.id||null; form.reset();form.hidden=false;notice('');
    for(const [key,col] of Object.entries({name:'name',phone:'phone',opensAt:'opens_at',closesAt:'closes_at',deliveryFee:'delivery_fee',minimumOrder:'minimum_order'})){
      const v=p?.[col]??'';form.elements.namedItem(key).value=key.endsWith('At')?String(v).slice(0,5):v;
    }
    $('pointSave').textContent=editing?'Сохранить изменения':'Создать точку';
    $('pointCancel').hidden=!rows.length;form.elements.namedItem('name').focus();
  }
  function draw(){
    box.replaceChildren();$('pointNew').hidden=!manage||!rows.length;
    if(!rows.length) box.textContent=manage?'Пока нет точек. Для первой достаточно названия.':'Нет точек. Попросите владельца организации добавить точку.';
    for(const p of rows){
      const line=document.createElement('div');line.className='point-row';
      const info=document.createElement('div'), title=document.createElement('strong'),meta=document.createElement('div');
      title.textContent=p.name;meta.textContent=[p.city,p.street_address,p.phone,p.opens_at&&p.closes_at?`${p.opens_at.slice(0,5)}–${p.closes_at.slice(0,5)}`:'',p.delivery_fee!=null?`Доставка ${p.delivery_fee} ₽`:'',p.minimum_order!=null?`Минимум ${p.minimum_order} ₽`:''].filter(Boolean).join(' · ');
      info.append(title,meta);line.append(info);
      if(manage){const btn=document.createElement('button');btn.type='button';btn.className='btn btn-secondary';btn.textContent='Изменить';btn.onclick=()=>edit(p);line.append(btn);}
      box.append(line);
    }
  }
  async function load(){
    if(busy)return;busy=true;notice('Загрузка…');
    try{rows=await list(api,org);draw();notice('');}
    catch(e){notice(e.message,true);return;}finally{busy=false;}
    if(manage&&!rows.length)edit(null);
  }
  $('pointNew').onclick=()=>edit(null);$('pointCancel').onclick=()=>{form.hidden=true;notice('');};
  $('pointReload').onclick=()=>{if(!busy){form.hidden=true;load();}};
  form.onsubmit=async ev=>{
    ev.preventDefault();if(busy||!manage)return;
    const values=Object.fromEntries(new FormData(form));
    if(rows.some(p=>p.id!==editing&&p.name.trim().toLowerCase()===values.name.trim().toLowerCase()))return notice('Точка с таким названием уже есть. Уточните адрес в названии.',true);
    busy=true;$('pointSave').disabled=true;notice('Сохранение…');
    try{rows=await save(api,org,values,editing);draw();form.hidden=true;notice(editing?'Изменения сохранены.':'Точка создана. Теперь можно добавить кассу.');$('pointDevices').hidden=false;}
    catch(e){notice(e.message,true);}finally{busy=false;$('pointSave').disabled=false;}
  };
  document.querySelector('[data-tab="points"]').addEventListener('click',()=>{if(!rows.length&&form.hidden)load();});
  if($('points').classList.contains('active'))load();
})();
