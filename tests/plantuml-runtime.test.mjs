import assert from 'node:assert/strict';
import { afterEach, test } from 'node:test';
import { Worker as NodeWorker } from 'node:worker_threads';
import { renderPlantUml, warmPlantUml, disposePlantUml, validatePlantUmlSource } from '../frontend/src/plantuml-renderer.js';
import { SEQUENCE_HELP } from '../frontend/src/sequence-lab.js';
import { formatPlantUml } from '../frontend/src/diagram-formats.js';
import { inspectState, statePlantUml } from '../frontend/src/lab-engines.js';
import { ARCHITECTURE_PLANTUML_EXAMPLE, ARCHITECTURE_C4_EXAMPLE } from '../frontend/src/architecture-syntax.js';

const diagram = '@startuml\ncomponent "Сервис" as service\ndatabase "База" as db\nservice --> db : SQL\n@enduml';
const nextDiagram = '@startuml\ncomponent "Доставка" as delivery\n@enduml';
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>Сервис</text></svg>';
const originalWorker = globalThis.Worker;
const flush = () => new Promise(resolve => setImmediate(resolve));

class MockWorker {
  static instances = [];
  constructor() {
    this.requests = []; this.terminated = false;
    MockWorker.instances.push(this);
    queueMicrotask(() => this.receive({ type: 'ready' }));
  }
  postMessage(data) { this.requests.push(data); }
  terminate() { this.terminated = true; }
  receive(data) { this.onmessage?.({ data }); }
  succeed() { this.receive({ type: 'result', id: this.requests.at(-1).id, svg }); }
}
function mockWorkers() { MockWorker.instances = []; globalThis.Worker = MockWorker; }
afterEach(() => { disposePlantUml(); globalThis.Worker = originalWorker; });

test('PlantUML runtime rejects unsupported resources before creating a worker', async () => {
  mockWorkers();
  for (const directive of ['!includeurl https://example.com/puml', '!include ../secret.puml', '!include <aws/common>', '!theme x from https://example.com/', '%load_json("https://example.com")', 'note "<img:https://example.com/a.png>" as x']) {
    await assert.rejects(renderPlantUml(`@startuml\n${directive}\n@enduml`), /ресурс|файл|библиотек|изображени/i);
  }
  assert.equal(MockWorker.instances.length, 0);
  assert.equal(validatePlantUmlSource('@startuml\n!include <C4/C4_Container>\n@enduml').includes('C4_Container'), true);
  assert.throws(() => validatePlantUmlSource('x'.repeat(50001)), /50 000/);
  assert.throws(() => validatePlantUmlSource('@startuml\n'.repeat(1201)), /1 200/);
  assert.throws(() => validatePlantUmlSource('@startuml\n@enduml\n@startuml\n@enduml'), /одна диаграмма/);
});

test('empty PlantUML never downloads or starts the engine', async () => {
  mockWorkers();
  assert.deepEqual(await renderPlantUml(' \n'), { svg: '', diagnostics: [] });
  assert.equal(MockWorker.instances.length, 0);
});

test('preview and formatter share work; cancelling preview leaves formatter running', async () => {
  mockWorkers();
  const controller = new AbortController();
  const preview = renderPlantUml(diagram, { signal: controller.signal });
  const formatting = renderPlantUml(diagram);
  const rejected = assert.rejects(preview, { name: 'AbortError' });
  await flush();
  assert.equal(MockWorker.instances.length, 1);
  const worker = MockWorker.instances[0];
  assert.equal(worker.requests.length, 1);
  controller.abort();
  await rejected;
  assert.equal(worker.terminated, false);
  worker.succeed();
  assert.equal((await formatting).svg, svg);
  assert.equal((await renderPlantUml(diagram)).svg, svg);
  assert.equal(worker.requests.length, 1, 'subsequent preview uses the bounded cache');
});

test('different diagrams are serialized and a failed diagram does not poison the queue', async () => {
  mockWorkers();
  const first = renderPlantUml(diagram);
  const rejected = assert.rejects(first, /Строка 2/);
  const second = renderPlantUml(nextDiagram);
  await flush();
  const worker = MockWorker.instances[0];
  assert.equal(worker.requests.length, 1);
  worker.receive({ type: 'error', id: worker.requests[0].id, message: 'Строка 2: Syntax Error' });
  await rejected; await flush();
  assert.equal(worker.requests.length, 2);
  worker.succeed();
  assert.equal((await second).svg, svg);
});

test('cancelling active work terminates the worker and ignores its stale response', async () => {
  mockWorkers();
  const controller = new AbortController();
  const first = renderPlantUml(diagram, { signal: controller.signal });
  const rejected = assert.rejects(first, { name: 'AbortError' });
  const second = renderPlantUml(nextDiagram);
  await flush();
  const oldWorker = MockWorker.instances[0];
  controller.abort(); await rejected; await flush();
  assert.equal(oldWorker.terminated, true);
  assert.equal(MockWorker.instances.length, 2);
  oldWorker.succeed();
  MockWorker.instances[1].succeed();
  assert.equal((await second).svg, svg);
});

test('timeout stops CPU work and the next render starts with a fresh engine', async t => {
  mockWorkers();
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const rendering = renderPlantUml(diagram, { timeoutMs: 1000 });
  const rejected = assert.rejects(rendering, /слишком много времени/);
  await flush();
  t.mock.timers.tick(1001);
  await rejected;
  assert.equal(MockWorker.instances[0].terminated, true);
  const next = renderPlantUml(nextDiagram); await flush();
  MockWorker.instances[1].succeed();
  assert.equal((await next).svg, svg);
});

test('disposing during preload settles the waiting preload promise', async () => {
  class UnreadyWorker extends MockWorker { receive() {} }
  globalThis.Worker = UnreadyWorker;
  const preload = warmPlantUml();
  const rejected = assert.rejects(preload, { name: 'AbortError' });
  disposePlantUml();
  await rejected;
});

test('actual engine and inert worker DOM handle Sequence, C4, generated State and syntax errors', { timeout: 20000 }, async () => {
  // Node has no canvas. Deterministic text metrics exercise the XML/engine/PNG
  // adapter, while real browser QA verifies actual fonts and the Web Worker API.
  const workerUrl = new URL('../frontend/src/plantuml-worker.js', import.meta.url).href;
  const code = `
    const { parentPort } = require('node:worker_threads');
    class Canvas {
      constructor(width,height) {this.width=width;this.height=height;this.pixels=new Uint8ClampedArray(0)}
      getContext() { const self=this; return {
        font:'14px sans-serif', measureText(text){ return {width:String(text).length*8,actualBoundingBoxAscent:10,actualBoundingBoxDescent:3,fontBoundingBoxAscent:10,fontBoundingBoxDescent:3}; },
        createImageData(width,height){return {width,height,data:new Uint8ClampedArray(width*height*4)}},
        putImageData(image){self.pixels=image.data},getImageData(){return {data:self.pixels}}
      }; }
    }
    globalThis.OffscreenCanvas=Canvas;
    globalThis.exports=undefined; globalThis.module=undefined;
    globalThis.postMessage=data=>parentPort.postMessage(data);
    import(${JSON.stringify(workerUrl)}).then(()=>parentPort.on('message', data=>globalThis.onmessage({data})));
  `;
  const worker = new NodeWorker(code, { eval: true, execArgv: [] });
  const nextMessage = () => new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
  try {
    assert.equal((await nextMessage()).type, 'ready');
    let id = 0;
    const render = async source => { const result = nextMessage(); worker.postMessage({ type: 'render', id: ++id, source }); return result; };
    const component = await render(diagram);
    assert.equal(component.type, 'result'); assert.match(component.svg, /Сервис/);
    for (const source of [SEQUENCE_HELP[1], formatPlantUml(SEQUENCE_HELP[1])]) {
      const sequence = await render(source);
      assert.equal(sequence.type, 'result', sequence.message);
      for (const expected of ['Пользователь', 'Приложение', 'Хранилище', 'Получить заметку', '200 OK', '404 Not Found']) assert.ok(sequence.svg.includes(expected), expected);
    }
    for (const source of [ARCHITECTURE_PLANTUML_EXAMPLE, ARCHITECTURE_C4_EXAMPLE]) {
      const architecture = await render(source);
      assert.equal(architecture.type, 'result', architecture.message);
      assert.match(architecture.svg, /Пользователь/);
      assert.match(architecture.svg, /заметок/);
    }
    const invalid = await render('@startuml\nthis is totally invalid @@@\n@enduml');
    assert.equal(invalid.type, 'error'); assert.match(invalid.message, /Строка 2/);
    const c4 = await render('@startuml\n!include <C4/C4_Container>\nPerson(user,"Покупатель")\nContainer(web,"Веб","JS","Каталог")\nRel(user,web,"Просмотр")\n@enduml');
    assert.equal(c4.type, 'result', c4.message);
    assert.match(c4.svg, /data:image\/png;base64,iVBORw0KGgo/);
    const stateModel = inspectState(JSON.stringify({ initial: 'draft', states: [{ id: 'draft', label: 'Новый "заказ"' }, { id: 'issued', label: 'Выдан', final: true }], transitions: [{ from: 'draft', to: 'issued', event: 'Выдать', guard: 'Код проверен', action: 'Сохранить время' }] })).model;
    const state = await render(statePlantUml(stateModel, 'issued'));
    assert.equal(state.type, 'result', state.message); assert.match(state.svg, /Новый/);
    assert.match(state.svg, /Выдан · сейчас/); assert.match(state.svg, /Код проверен/);
    const external = await render('@startuml\n!includeurl https://example.com\n@enduml');
    assert.equal(external.type, 'error');
  } finally { await worker.terminate(); }
});
