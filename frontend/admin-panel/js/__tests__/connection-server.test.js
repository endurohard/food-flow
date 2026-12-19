const page = require('fs').readFileSync(require('path').join(__dirname,'../../super-admin.html'),'utf8');
test.each(['org','edit'])('форма %s отправляет сервер и показывает статус отдельно', prefix => {
  expect(page.includes(`id="${prefix}Server"`)).toBe(true);
  expect(page.includes(`connection_server: document.getElementById('${prefix}Server').value`)).toBe(true);
  expect(page.includes('/connection-status')).toBe(true);
});
