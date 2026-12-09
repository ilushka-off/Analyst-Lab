// This module never executes user JavaScript. PlantUML runs in a disposable worker;
// its SVG DOM is an inert XML tree, and its only canvas is used for text metrics.
import xml from './vendor/plantuml/xmldom.js';
import { validatePlantUmlSource, PLANTUML_LIMITS } from './plantuml-renderer.js';

// PlantUML's built-in sprites call canvas.toDataURL synchronously. OffscreenCanvas
// exposes only an async encoder, so encode their small RGBA bitmaps as PNG here.
// Stored (uncompressed) DEFLATE blocks keep this adapter deterministic and tiny.
const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = value & 1 ? 0xedb88320 ^ value >>> 1 : value >>> 1;
  return value >>> 0;
});
const uint32 = value => new Uint8Array([value >>> 24, value >>> 16 & 255, value >>> 8 & 255, value & 255]);
function joinBytes(parts) {
  const result = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0; for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}
function pngChunk(type, data) {
  const body = joinBytes([new TextEncoder().encode(type), data]);
  let crc = 0xffffffff;
  for (const byte of body) crc = crcTable[(crc ^ byte) & 255] ^ crc >>> 8;
  return joinBytes([uint32(data.length), body, uint32((crc ^ 0xffffffff) >>> 0)]);
}
function canvasPng(canvas) {
  const { width, height } = canvas;
  if (!width || !height || width * height > 1048576) throw new Error('Встроенное изображение слишком большое.');
  const pixels = canvas.getContext('2d').getImageData(0, 0, width, height).data;
  const scanlines = new Uint8Array(height * (width * 4 + 1));
  for (let row = 0; row < height; row++) scanlines.set(pixels.subarray(row * width * 4, (row + 1) * width * 4), row * (width * 4 + 1) + 1);
  const deflate = [new Uint8Array([0x78, 0x01])];
  for (let start = 0; start < scanlines.length; start += 65535) {
    const block = scanlines.subarray(start, start + 65535), length = block.length;
    deflate.push(new Uint8Array([start + length === scanlines.length ? 1 : 0, length & 255, length >>> 8, ~length & 255, ~length >>> 8 & 255]), block);
  }
  let a = 1, b = 0;
  for (const byte of scanlines) { a = (a + byte) % 65521; b = (b + a) % 65521; }
  deflate.push(uint32((b << 16 | a) >>> 0));
  const bytes = joinBytes([
    new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', joinBytes([uint32(width), uint32(height), new Uint8Array([8, 6, 0, 0, 0])])),
    pngChunk('IDAT', joinBytes(deflate)), pngChunk('IEND', new Uint8Array())
  ]);
  let binary = ''; for (let start = 0; start < bytes.length; start += 16384) binary += String.fromCharCode(...bytes.subarray(start, start + 16384));
  return `data:image/png;base64,${btoa(binary)}`;
}
class WorkerCanvas {
  constructor() { this.canvas = new OffscreenCanvas(1, 1); }
  get width() { return this.canvas.width; }
  set width(value) { this.checkSize(value, this.height); this.canvas.width = value; }
  get height() { return this.canvas.height; }
  set height(value) { this.checkSize(this.width, value); this.canvas.height = value; }
  checkSize(width, height) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width < 0 || height < 0 || width > 4096 || height > 4096 || width * height > 1048576) throw new Error('Встроенное изображение слишком большое.');
  }
  getContext(type) { return this.canvas.getContext(type); }
  toDataURL() { return canvasPng(this.canvas); }
}

function installSvgDom() {
  if (typeof OffscreenCanvas === 'undefined' || !new OffscreenCanvas(1, 1).getContext('2d')) {
    throw new Error('Этот браузер не поддерживает построение PlantUML в фоновом потоке. Обновите браузер; исходный код сохранён.');
  }
  const document = new xml.DOMImplementation().createDocument(null, 'root', null);
  Object.defineProperty(document, 'baseURI', { value: new URL('./vendor/plantuml/', import.meta.url).href });
  const originalCreateElement = document.createElement.bind(document);
  document.createElement = name => {
    if (name.toLowerCase() === 'canvas') return new WorkerCanvas();
    if (name.toLowerCase() === 'script') throw new Error('Загрузка внешних скриптов отключена.');
    return originalCreateElement(name);
  };
  document.body = originalCreateElement('body');
  document.head = originalCreateElement('head');
  document.documentElement.appendChild(document.body);
  document.documentElement.appendChild(document.head);
  Object.defineProperty(xml.Element.prototype, 'style', { configurable: true, get() { return this._style || (this._style = {}); } });
  const measure = new OffscreenCanvas(1, 1).getContext('2d');
  xml.Element.prototype.getBBox = function () {
    const size = Number(this.getAttribute('font-size')) || 14;
    measure.font = `${size}px ${this.getAttribute('font-family') || 'sans-serif'}`;
    const metrics = measure.measureText(this.textContent || '');
    const ascent = metrics.actualBoundingBoxAscent || size * 0.8;
    const descent = metrics.actualBoundingBoxDescent || size * 0.2;
    return { width: metrics.width, height: ascent + descent, x: -metrics.actualBoundingBoxLeft || 0, y: -ascent };
  };
  globalThis.window = globalThis;
  globalThis.document = document;
  globalThis.DOMParser = xml.DOMParser;
  globalThis.XMLSerializer = xml.XMLSerializer;
}

let renderToString;
const initialized = (async () => {
  installSvgDom();
  // Module loading uses the browser's module loader, not this fetch function.
  // The graph layout engine embeds its Wasm bytes; no runtime network API is needed.
  const denyNetwork = () => { throw new Error('Загрузка внешних ресурсов отключена.'); };
  globalThis.fetch = () => Promise.reject(new Error('Загрузка внешних ресурсов отключена.'));
  globalThis.XMLHttpRequest = class { constructor() { denyNetwork(); } };
  globalThis.WebSocket = class { constructor() { denyNetwork(); } };
  globalThis.PLANTUML_DEBUG = false;
  globalThis.PLANTUML_FILE_LOADER = (_path, _from, _ok, error) => error('Внешние и локальные файлы отключены.');
  const libraries = {
    'c4.min.js': () => import('./vendor/plantuml/c4.min.js'),
    'themes.js': () => import('./vendor/plantuml/themes.js'),
    'openiconic.js': () => import('./vendor/plantuml/openiconic.js')
  };
  globalThis.PLANTUML_STDLIB_LOADER = (file, ok, error) => {
    const load = Object.hasOwn(libraries, file) ? libraries[file] : null;
    if (!load) { error('Эта библиотека не включена в Analyst Lab. Доступны C4, встроенные темы и OpenIconic.'); return true; }
    load().then(ok, () => error('Не удалось загрузить встроенную библиотеку PlantUML.'));
    return true;
  };
  await import('./vendor/plantuml/viz-global.js');
  ({ renderToString } = await import('./vendor/plantuml/plantuml.js'));
  globalThis.postMessage({ type: 'ready' });
})();
initialized.catch(error => globalThis.postMessage({ type: 'init-error', message: error.message }));

let busy = false;
globalThis.onmessage = async ({ data }) => {
  if (data?.type !== 'render' || !Number.isSafeInteger(data.id)) return;
  if (busy) { globalThis.postMessage({ type: 'error', id: data.id, message: 'PlantUML ещё строит предыдущую диаграмму.' }); return; }
  busy = true;
  try {
    validatePlantUmlSource(data.source);
    await initialized;
    const svg = await new Promise((resolve, reject) => {
      renderToString(data.source.split(/\r\n|\r|\n/), resolve, message => reject(new Error(String(message))), { dark: !!data.dark, maxSvgSize: PLANTUML_LIMITS.svgSize });
    });
    if (typeof svg !== 'string' || !svg.includes('<svg') || svg.length > PLANTUML_LIMITS.svgChars) throw new Error('Размер изображения превышает допустимый. Упростите диаграмму.');
    // PlantUML returns some parser errors as successful SVG error pictures.
    // Match that error layout, not arbitrary labels that happen to say "error".
    const parsed = new xml.DOMParser().parseFromString(svg, 'image/svg+xml');
    const labels = Array.from(parsed.getElementsByTagName('text')).map(node => node.textContent.trim());
    if (labels.some(text => /^PlantUML version /.test(text)) && labels.some(text => /^\[From .+\(line \d+\)/.test(text))) {
      const location = labels.find(text => /^\[From .+\(line \d+\)/.test(text));
      const line = /\(line (\d+)\)/.exec(location)?.[1];
      const message = labels.at(-1) || 'Синтаксическая ошибка PlantUML.';
      throw new Error(`${line ? `Строка ${line}: ` : ''}${message}`);
    }
    globalThis.postMessage({ type: 'result', id: data.id, svg });
  } catch (error) {
    globalThis.postMessage({ type: 'error', id: data.id, message: String(error.message || error).slice(0, 1200) });
  } finally { busy = false; }
};
