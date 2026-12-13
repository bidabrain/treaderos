// Executes the real launcher: capability hiding, control changes and navigation.
const fs = require('node:fs'), vm = require('node:vm'), assert = require('node:assert/strict');
let screen, state={available:false,enabled:false,brightness:50,warmth:50};
const info={scale:100};
const context = vm.createContext({
  // os.t / os.lang: the firmware's translation (here Chinese, placeholders filled in).
  os:{t:(s,a)=>a?s.replace(/\{(\w+)\}/g,(m,k)=>a[k]===undefined?m:String(a[k])):s,lang:()=>'zh',install:()=>[],startPage:()=>'',apps:()=>[],info:()=>info,
    wallpaper:{get:()=>''}, display:{scale:()=>100,textDepth:()=>0,tarot:()=>false,smooth:()=>true},
    host:{status:()=>({})},frontlight:{get:()=>({...state}),set:v=>{Object.assign(state,v);return true;}},
    recents:()=>[],power:{get:()=>({})}},
  storage:{get:(key,fallback)=>fallback},app:{onBack:()=>{},onKey:()=>{}},
  ui:{render:tree=>{screen=tree;}},Date,console
});
vm.runInContext(fs.readFileSync('main/apps/launcher.js','utf8'),context);
vm.runInContext("go('set_display')",context);
assert(!screen.body.some(row=>row.text==='前光'));
state.available=true;
vm.runInContext("go('set_display')",context);
const entry=screen.body.find(row=>row.text==='前光');
assert(entry, 'supported board must expose frontlight settings');
state.brightness=37;state.warmth=64;
entry.onTap(); assert.equal(screen.title,'前光');
const offGrid=screen.body.filter(row=>row.type==='tabs');
assert.equal(offGrid[0].value,2);assert.equal(offGrid[1].value,3);
assert.equal(state.brightness,37);assert.equal(state.warmth,64);
const toggle=screen.body.find(row=>row.text==='开启前光'); assert.equal(toggle.type,'toggle'); toggle.onChange(); assert(state.enabled);
screen.body.filter(row=>row.type==='tabs')[0].onChange(2); assert.equal(state.brightness,25);
screen.body.filter(row=>row.type==='tabs')[1].onChange(3); assert.equal(state.warmth,75);
console.log('Launcher capability and frontlight controls passed');
info.firmwareUpdates=false;
vm.runInContext("go('update')",context);
assert(!screen.body.some(row=>row.text==='检查更新'));
assert(screen.body.some(row=>String(row.text).includes('测试固件')));
console.log('Experimental board does not offer the Pico firmware updater');
