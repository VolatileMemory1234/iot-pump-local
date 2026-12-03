'use strict';
const {test}=require('node:test');const assert=require('node:assert/strict');const {mkdtempSync,rmSync}=require('node:fs');const {tmpdir}=require('node:os');const path=require('node:path');const {createServer}=require('./server');
const key='0123456789abcdef0123456789abcdef';
const sample={boot_id:'0123456789abcdef',seq:1,soil_adc:1616,soil_pct:18.5,temperature:29.5,humidity:68,fill_pct:45,tank_empty:false,tank_valid:true,pump_state:false,esp_fault:false,state:'IDLE'};
test('LAN server integration and persistence',async()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'irrigation-test-'));const dbPath=path.join(dir,'test.db');let time=Date.now();let s;
 async function start(){s=createServer({dbPath,key,clock:()=>time});await new Promise(r=>s.listen(0,'127.0.0.1',r));return `http://127.0.0.1:${s.address().port}`;}
 const close=()=>new Promise(r=>s.close(r));
 try{let base=await start();const get=async p=>(await fetch(base+p)).json();const send=(d,k=key)=>fetch(base+'/api/ingest',{method:'POST',headers:{'content-type':'application/json','x-device-key':k},body:JSON.stringify(d)});
 assert.equal((await get('/api/data/latest')).reading,null);
 assert.equal((await fetch(base+'/')).status,200);assert.equal((await fetch(base+'/app.js')).status,200);assert.equal((await fetch(base+'/style.css')).status,200);
 assert.equal((await send(sample,'bad')).status,401);assert.equal((await send({...sample,soil_pct:90})).status,400);assert.equal((await send({...sample,tank_valid:false})).status,400);assert.equal((await send({...sample,soil_adc:0})).status,400);
 assert.equal((await send(sample)).status,200);assert.equal((await get('/api/data/latest')).reading.soil_pct,18.5);assert.equal((await get('/api/data/latest')).online,true);
 assert.equal((await (await send(sample)).json()).duplicate,true);assert.equal((await get('/api/history')).readings.length,1);
 time+=180001;assert.equal((await get('/api/data/latest')).online,false);await send(sample);assert.equal((await get('/api/data/latest')).online,false);
 const bad={...sample,seq:2,soil_adc:0,soil_pct:null,tank_valid:false,tank_empty:true,fill_pct:null,esp_fault:true,state:'FAULT'};assert.equal((await send(bad)).status,200);assert.equal((await get('/api/data/latest')).reading.esp_fault,true);assert.equal((await get('/api/history?limit=1')).readings.length,1);
 assert.equal((await fetch(base+'/api/pump',{method:'POST'})).status,403);assert.equal((await fetch(base+'/api/pump/command')).status,403);assert.equal((await fetch(base+'/.env')).status,404);
 await close();base=await start();assert.equal((await get('/api/history')).readings.length,2);
 }finally{if(s?.listening)await close();rmSync(dir,{recursive:true,force:true});}
});
