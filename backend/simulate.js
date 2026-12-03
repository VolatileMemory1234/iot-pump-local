'use strict';
const {randomBytes}=require('node:crypto');
const d={boot_id:randomBytes(8).toString('hex'),seq:1,soil_adc:1616,soil_pct:18.5,temperature:29.5,humidity:68,fill_pct:45,tank_empty:false,tank_valid:true,pump_state:false,esp_fault:false,state:'IDLE'};
(async()=>{const r=await fetch(`http://127.0.0.1:${process.env.PORT||3000}/api/ingest`,{method:'POST',headers:{'content-type':'application/json','x-device-key':process.env.DEVICE_API_KEY},body:JSON.stringify(d)});console.log(r.status,await r.text());if(!r.ok)process.exitCode=1;})().catch(e=>{console.error(e);process.exitCode=1;});
