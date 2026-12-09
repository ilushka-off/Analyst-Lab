// Documentation-only renderer using the application's pinned local PlantUML engine.
import { Worker } from 'node:worker_threads';
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const directory = new URL('./c4/', import.meta.url);
const workerUrl = new URL('../../frontend/src/plantuml-worker.js', import.meta.url).href;
// Node does not provide OffscreenCanvas. Text metrics are conservatively
// estimated for documentation rendering; XML, C4 and layout use the real engine.
const setup = `
  const { parentPort } = require('node:worker_threads');
  class Canvas {
    constructor(width,height){this.width=width;this.height=height;this.pixels=new Uint8ClampedArray(0)}
    getContext(){const self=this; return {
      font:'14px Arial',
      measureText(text){
        const size=Number(/([\\d.]+)px/.exec(this.font)?.[1])||14;
        let width=0;
        for(const c of String(text)) width+=/[ilI1.,:;!'| ]/.test(c)?0.32:/[MW@ШЩЖЮФЫ]/.test(c)?0.86:0.62;
        return {width:width*size,actualBoundingBoxAscent:size*0.82,actualBoundingBoxDescent:size*0.22,fontBoundingBoxAscent:size*0.82,fontBoundingBoxDescent:size*0.22};
      },
      createImageData(width,height){return {width,height,data:new Uint8ClampedArray(width*height*4)}},
      putImageData(image){self.pixels=image.data},getImageData(){return {data:self.pixels}}
    }}
  }
  globalThis.OffscreenCanvas=Canvas;
  globalThis.exports=undefined;globalThis.module=undefined;
  globalThis.postMessage=data=>parentPort.postMessage(data);
  import(${JSON.stringify(workerUrl)}).then(()=>parentPort.on('message',data=>globalThis.onmessage({data})));
`;
const worker = new Worker(setup, { eval: true, execArgv: [] });
function receive() {
  return new Promise((resolve,reject) => {
    const timer=setTimeout(()=>{cleanup();reject(new Error('PlantUML render timed out'));},60000);
    const done=value=>{cleanup();resolve(value)};
    const fail=error=>{cleanup();reject(error)};
    function cleanup(){clearTimeout(timer);worker.off('message',done);worker.off('error',fail)}
    worker.once('message',done);worker.once('error',fail);
  });
}
try {
  const ready=await receive();
  if(ready.type!=='ready')throw new Error(ready.message||'PlantUML failed to initialize');
  let id=0;
  const selected = new Set(process.argv.slice(2));
  for(const name of (await readdir(directory)).filter(name=>name.endsWith('.puml') && (!selected.size || selected.has(name))).sort()) {
    const source=await readFile(new URL(name,directory),'utf8');
    const result=receive(); worker.postMessage({type:'render',id:++id,source});
    const rendered=await result;
    if(rendered.type!=='result')throw new Error(name+': '+rendered.message);
    if(/Syntax Error|From string \(line/.test(rendered.svg))throw new Error(name+': unexpected error image');
    const svg=new URL(name.replace('.puml','.svg'),directory);
    const png=new URL(name.replace('.puml','.png'),directory);
    // Give the SVG and raster export an explicit white canvas in dark viewers.
    const whiteSvg=rendered.svg.replace(/(<svg\b[^>]*>)/,'$1<rect width="100%" height="100%" fill="#ffffff"/>');
    await writeFile(svg,whiteSvg);
    // Export at a readable width; SVG remains the scalable source of the image.
    execFileSync('rsvg-convert',['--background-color','white','--width','1800','--output',fileURLToPath(png),fileURLToPath(svg)]);
    console.log(JSON.stringify({diagram:name,svgBytes:Buffer.byteLength(rendered.svg),png:fileURLToPath(png)}));
  }
} finally { await worker.terminate(); }
