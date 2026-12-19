const fs=require('fs');
const html=name=>fs.readFileSync(require.resolve('../../'+name+'.html'),'utf8');
test('Точки доступны из настроек и касс',()=>{
 expect(html('settings').includes('data-tab="points"')).toBe(true);
 expect(html('devices').includes('settings.html#points')).toBe(true);
});
test('не показываем сохранение до подтверждения API для своей организации',async()=>{
 const points=require('../points');const api=jest.fn().mockResolvedValueOnce({restaurant:{id:'r'}}).mockResolvedValueOnce({restaurants:[{id:'r',enterprise_id:'b',name:'Точка'}]});
 await expect(points.save(api,'a',{name:'Точка'})).rejects.toThrow();
});
test('создание и изменение не передают enterpriseId из формы',async()=>{
 const points=require('../points');for(const id of [null,'r']){
 const row={id:'r',enterprise_id:'a',name:'Точка'};
 const api=jest.fn().mockResolvedValueOnce({restaurant:row}).mockResolvedValueOnce({restaurants:[row]});
 expect((await points.save(api,'a',{name:'  Точка ',enterpriseId:'b'},id))[0]).toEqual(row);
 expect(api.mock.calls[0]).toEqual([id?'/api/restaurants/r':'/api/restaurants',id?'PUT':'POST',{name:'Точка'}]);
 }
});