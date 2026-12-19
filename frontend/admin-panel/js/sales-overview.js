(() => {
  'use strict';
  function week(today = new Date()) {
    return period('week',today);
  }
  function period(key,today = new Date()) {
    const local = d => [d.getFullYear(), String(d.getMonth()+1).padStart(2,'0'), String(d.getDate()).padStart(2,'0')].join('-');
    const start = new Date(today);
    if(key==='week') start.setDate(start.getDate()-6);
    if(key==='month') start.setDate(1);
    if(key==='yesterday') { start.setDate(start.getDate()-1); today=start; }
    return {from: local(start), to: local(today)};
  }

  function url({from, to, restaurantId}) {
    const days = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
    if (!(days >= 1 && days <= 93)) throw new Error('Выберите период от 1 до 93 дней.');
    const params = new URLSearchParams({from, to});
    if (restaurantId) params.set('restaurantId', restaurantId);
    return '/api/finance/reports/sales-overview?' + params;
  }

  const valid = Number.isFinite;
  function change(now, before) {
    if (!valid(now) || !valid(before) || before <= 0) return '';
    const delta = Math.round((now - before) * 1000 / before) / 10;
    return (delta > 0 ? '+' : '') + delta.toLocaleString('ru-RU').replace('-', '−') + '%';
  }

  if (typeof module !== 'undefined') module.exports = {week, period, url, change};
  if (typeof document === 'undefined') return;

  const root = document.getElementById('salesOverview');
  const details = document.getElementById('salesDetails');
  const tabs = document.querySelectorAll('.so-tabs button');
  tabs.forEach(tab => tab.addEventListener('click', () => {
    root.hidden = tab.getAttribute('aria-controls') !== root.id;
    details.hidden = !root.hidden;
    tabs.forEach(el => el.setAttribute('aria-pressed', String(el === tab)));
    if (!details.hidden) details.dispatchEvent(new Event('sales:open'));
  }));

  const range = week();
  root.innerHTML = `
    <div class="so-head">
      <div><h1>Аналитика</h1><p>Только оплаченные продажи</p></div>
      <form class="so-filters">
        <label>Точка<select name="restaurantId"><option value="">Вся сеть</option></select></label>
        <label>С<input type="date" name="from" value="${range.from}"></label>
        <label>По<input type="date" name="to" value="${range.to}"></label>
      </form>
    </div>
    <div class="so-presets" role="group" aria-label="Быстрый выбор периода">
      <button type="button" data-period="today">Сегодня</button>
      <button type="button" data-period="yesterday">Вчера</button>
      <button type="button" data-period="week" aria-pressed="true">7 дней</button>
      <button type="button" data-period="month">С начала месяца</button>
    </div>
    <div class="so-warning" role="alert"></div>
    <div class="so-result" aria-live="polite"></div>`;
  const form = root.querySelector('form');
  const result = root.querySelector('.so-result');
  const warning = root.querySelector('.so-warning');
  const esc = text => String(text ?? '—').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  const number = n => valid(n) ? n.toLocaleString('ru-RU') : 'Нет данных';
  const money = n => valid(n) ? n.toLocaleString('ru-RU', {maximumFractionDigits:2}) + ' ₽' : 'Нет данных';
  const empty = (msg = 'Нет данных') => `<div class="so-empty">${esc(msg)}</div>`;

  function chart(days, key, format) {
    if (!days?.some(day => valid(day[key]))) return empty('Нет данных по дням');
    const values = days.map(day => day[key]).filter(valid);
    const min = Math.min(0, ...values), max = Math.max(0, ...values);
    const x = i => days.length === 1 ? 150 : 5 + i * 290 / (days.length - 1);
    const y = v => 95 - (v - min) * 88 / (max - min || 1);
    const points = days.map((d,i) => valid(d[key]) ? `${x(i)},${y(d[key])}` : '');
    const lines = points.join(' ').trim().split(/ {2,}/).map(segment => {
      const coords = segment.split(' ');
      if (coords.length === 1) return '';
      return `<polygon fill="url(#so-${key})" points="${coords[0].split(',')[0]},95 ${segment} ${coords.at(-1).split(',')[0]},95"/>
        <polyline points="${segment}" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linejoin="round"/>`;
    }).join('');
    const marks = days.map((d,i) => {
      const label = esc(d.date) + ' · ' + format(d[key]);
      const left = i ? (x(i-1)+x(i))/2 : 0;
      const right = i === days.length-1 ? 300 : (x(i)+x(i+1))/2;
      return `<g>${points[i] ? `<circle cx="${x(i)}" cy="${y(d[key])}" r="${days.length>24 ? 1.5 : 3}" fill="currentColor"/>` : ''}
        <rect x="${left}" width="${right-left}" height="100" fill="transparent"><title>${label}</title></rect></g>`;
    }).join('');
    const ticks = Math.min(4, days.length);
    const labels = Array.from({length:ticks}, (_,i) => {
      const index = Math.round(i * (days.length - 1) / (ticks - 1 || 1));
      const date = days[index].date.slice(5,10).split('-').reverse().join('.');
      return `<span style="left:${x(index)/3}%">${esc(date)}</span>`;
    });
    return `<svg viewBox="0 0 300 100" preserveAspectRatio="none" aria-label="По дням">
      <defs><linearGradient id="so-${key}" x2="0" y2="1"><stop stop-color="currentColor" stop-opacity=".22"/><stop offset="1" stop-color="currentColor" stop-opacity=".02"/></linearGradient></defs>
      <path d="M5 7H295 M5 36H295 M5 66H295 M5 95H295" stroke="var(--admin-border)" stroke-dasharray="3 4"/>
      ${lines}${marks}</svg><div class="so-axis">${labels.join('')}</div>`;
  }

  function metric(data, key, name, format) {
    const now = data.current?.[key], before = data.previous?.[key];
    const delta = change(now, before);
    return `<article class="so-card so-${key}"><h2>${name}</h2>
      <div class="so-value"><strong>${format(now)}</strong>
      ${delta ? `<b class="${now < before ? 'so-down' : ''}">${delta}</b>` : ''}</div>
      <p>Предыдущий период: ${format(before)}</p>${chart(data.days,key,format)}</article>`;
  }

  const methods = new Map(Object.entries({cash:'Наличные', card:'Карта', online:'Онлайн', sbp:'СБП', mixed:'Смешанная', bonus:'Бонусы'}));
  function ranking(title, rows, qty = false, payment = false) {
    const sorted = [...(rows || [])].sort((a,b) => (b.amount ?? -Infinity) - (a.amount ?? -Infinity));
    const max = sorted[0]?.amount;
    const list = sorted.map(({name,amount,qty:count}, i) => `
      <li><span class="so-index">${payment ? '●' : i+1}</span>
        <span>${esc(payment ? methods.get(name) ?? name : name)}</span>${qty ? `<span>${valid(count) ? Units.qty(count) : '—'}</span>` : ''}
        <b>${money(amount)}</b>
        ${max > 0 && valid(amount) ? `<i style="--share:${Math.max(0,amount/max*100)}%"></i>` : ''}</li>`).join('');
    return `<article class="so-card ${qty || !payment ? 'so-wide' : 'so-pay'}"><h2>${title}</h2>
      ${list ? `<div class="so-list ${qty ? 'so-qty' : ''}">
      <div><span>Наименование</span>${qty ? '<span>Кол-во</span>' : ''}<span>Сумма</span></div>
      <ol>${list}</ol></div>` : empty(rows ? 'Нет продаж за период' : 'Нет данных')}</article>`;
  }

  function pair(title, first, a, second, b) {
    return `<article class="so-card"><h2>${title}</h2><dl>
      <div><dt>${first}</dt><dd>${number(a)}</dd></div>
      <div><dt>${second}</dt><dd>${number(b)}</dd></div></dl></article>`;
  }

  function render(data) {
    return `<div class="so-grid">
      ${metric(data,'revenue','Выручка',money)}
      ${metric(data,'avg','Средний чек',money)}
      ${metric(data,'count','Количество чеков',number)}
      ${ranking('Способы оплаты',data.payments,false,true)}
      ${ranking('Рейтинг товаров',data.products,true)}
      ${pair('Визиты','Уникальные гости',data.visits?.unique,'Повторные',data.visits?.repeat)}
      ${ranking('Рейтинг сотрудников по выручке',data.staff)}
      ${pair('Лояльность','Средняя оценка',data.loyalty?.rating,'Количество оценок',data.loyalty?.count)}
      ${ranking('Рейтинг услуг',data.services,true)}
    </div>`;
  }

  async function get(path) {
    const response = await AUTH.fetch(path);
    if (!response.ok) throw new Error('HTTP ' + response.status);
    return response.json();
  }

  async function restaurants() {
    warning.replaceChildren();
    try {
      const items = [];
      let total;
      do {
        const page = await get('/api/restaurants' + (items.length ? '?offset=' + items.length : ''));
        const rows = page.restaurants ?? page;
        if (!Array.isArray(rows) || (!rows.length && items.length < page.total)) throw new Error('Неверный ответ');
        items.push(...rows);
        total = page.total;
      } while (items.length < total);
      for (const item of items) form.restaurantId.add(new Option(item.name,item.id));
    } catch (error) {
      warning.innerHTML = `Не удалось загрузить точки: ${esc(error.message)} <button>Повторить</button>`;
      warning.querySelector('button').onclick = restaurants;
    }
  }

  let request = 0;
  async function load() {
    const id = ++request;
    let path;
    try {
      path = url(Object.fromEntries(new FormData(form)));
    } catch (error) {
      result.textContent = error.message;
      return;
    }
    result.textContent = 'Загрузка продаж…';
    try {
      const data = await get(path);
      if (id !== request) return;
      if (!('current' in data)) throw new Error('Неверный ответ сервера');
      result.innerHTML = render(data);
    } catch (error) {
      if (id !== request) return;
      result.innerHTML = `Не удалось загрузить продажи: ${esc(error.message)} <button data-retry>Повторить</button>`;
      result.querySelector('button').onclick = load;
    }
  }
  const presets=root.querySelectorAll('[data-period]');
  const mark=key=>presets.forEach(b=>b.setAttribute('aria-pressed',String(b.dataset.period===key)));
  mark('week');
  presets.forEach(b=>b.onclick=()=>{
    const key=b.dataset.period, dates=period(key);
    form.elements.from.value=dates.from;
    form.elements.to.value=dates.to;
    mark(key);load();
  });
  form.onchange = event=>{if(event.target.type==='date')mark(null);load();};
  form.onsubmit = event => { event.preventDefault(); load(); };
  restaurants();
  load();
})();
