const NS = 'http://www.w3.org/2000/svg';
const HEADER = 46;
const ROW = 32;
const FOOTER = 18;
const COLORS = ['#7c3aed', '#6554c0', '#0d9488', '#8b5cf6', '#2563eb', '#9333ea'];

const finite = value => typeof value === 'number' && Number.isFinite(value);
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));

function svgElement(tag, attributes = {}, text) {
  const element = document.createElementNS(NS, tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, String(value));
  if (text !== undefined) element.textContent = text;
  return element;
}

function shortened(value, maxLength) {
  const text = String(value ?? '');
  return text.length > maxLength ? `${text.slice(0, Math.max(1, maxLength - 1))}…` : text;
}

/** A self-contained, interactive and exportable SVG ER diagram. */
export class Diagram {
  constructor(container, options = {}) {
    if (!container) throw new Error('Для диаграммы нужен контейнер.');
    this.container = container;
    this.options = options;
    this.model = { tables: [], refs: [] };
    this.positions = Object.create(null);
    this.sizes = Object.create(null);
    this.scale = 1;
    this.offset = { x: 40, y: 40 };
    this.drag = null;
    this.autoFit = true;
    this.destroyed = false;
    this.uid = `erl-${Math.random().toString(36).slice(2, 9)}`;

    this.svg = svgElement('svg', {
      width: '100%', height: '100%', role: 'img',
      'aria-label': 'ER-диаграмма. Перетаскивайте заголовки таблиц. Прокрутка меняет масштаб.',
      tabindex: '0'
    });
    this.svg.style.cssText = 'display:block;width:100%;height:100%;min-height:180px;touch-action:none;user-select:none;outline:none;cursor:grab;';
    this.defs = svgElement('defs');
    const style = svgElement('style');
    style.textContent = `
      .er-text{font-family:ui-monospace,SFMono-Regular,Consolas,"Liberation Mono",monospace}
      .er-ui{font-family:Inter,ui-sans-serif,system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif}
      .er-header{cursor:grab;outline:none}
      .er-header:focus .er-focus-ring{stroke:#7c3aed;stroke-width:3}
      .er-relation{cursor:default}
      .er-relation:hover .er-line{stroke:#7c3aed;stroke-width:3}
      .er-line{fill:none;stroke:#a8a0bd;stroke-width:1.75;stroke-linecap:round;stroke-linejoin:round}
      .er-cardinality{font-size:12px;font-weight:600;fill:#645b76}
    `;
    this.defs.append(style);
    this.stage = svgElement('g');
    this.connections = svgElement('g', { 'aria-label': 'Связи' });
    this.nodes = svgElement('g', { 'aria-label': 'Таблицы' });
    this.stage.append(this.connections, this.nodes);
    this.svg.append(this.defs, this.stage);
    container.append(this.svg);

    this.events = {
      pointerdown: event => this._pointerDown(event),
      pointermove: event => this._pointerMove(event),
      pointerup: event => this._pointerUp(event),
      pointercancel: event => this._pointerUp(event),
      wheel: event => this._wheel(event),
      keydown: event => this._keyDown(event)
    };
    for (const [name, handler] of Object.entries(this.events)) {
      this.svg.addEventListener(name, handler, name === 'wheel' ? { passive: false } : undefined);
    }
    if (typeof ResizeObserver !== 'undefined') {
      this.observer = new ResizeObserver(() => {
        if (this.autoFit && this.model.tables.length) this.fit();
      });
      this.observer.observe(container);
    }
    this._transform();
  }

  setModel(model, { positions, preservePositions = true } = {}) {
    const wasEmpty = !this.model.tables.length;
    this.model = {
      tables: Array.isArray(model?.tables) ? model.tables : [],
      refs: Array.isArray(model?.refs) ? model.refs : []
    };
    this.sizes = Object.create(null);
    for (const table of this.model.tables) {
      const longestName = Math.max(table.name.length + 5, ...table.fields.map(field => field.name.length + String(field.type).length + 8));
      this.sizes[table.name] = {
        w: clamp(longestName * 7.7 + 34, 300, 408),
        h: HEADER + Math.max(1, table.fields.length) * ROW + FOOTER
      };
    }
    const defaults = this._layout();
    const previous = preservePositions ? this.positions : Object.create(null);
    const next = Object.create(null);
    for (const table of this.model.tables) {
      const supplied = positions?.[table.name];
      const prior = previous[table.name];
      const point = supplied && finite(supplied.x) && finite(supplied.y) ? supplied : prior;
      next[table.name] = point && finite(point.x) && finite(point.y)
        ? { x: clamp(point.x, -10000, 10000), y: clamp(point.y, -10000, 10000) }
        : { ...defaults[table.name] };
      if (!point) {
        let attempts = 0;
        while (Object.entries(next).some(([name, p]) => name !== table.name && this._overlap(table.name, next[table.name], name, p)) && attempts++ < 120) {
          next[table.name].y += this.sizes[table.name].h + 64;
        }
      }
    }
    this.positions = next;
    this._render();
    if (wasEmpty || !preservePositions || this.autoFit) this.fit();
  }

  _overlap(a, pa, b, pb) {
    const sa = this.sizes[a], sb = this.sizes[b];
    return pa.x < pb.x + sb.w + 25 && pa.x + sa.w + 25 > pb.x && pa.y < pb.y + sb.h + 25 && pa.y + sa.h + 25 > pb.y;
  }

  _layout() {
    const positions = Object.create(null);
    const tables = this.model.tables;
    if (!tables.length) return positions;
    const depth = Object.fromEntries(tables.map(table => [table.name, 0]));
    const parents = Object.create(null);
    for (const table of tables) parents[table.name] = [];
    for (const ref of this.model.refs) {
      if (ref.kind !== 'many-to-many' && ref.from.table !== ref.to.table && parents[ref.from.table] && parents[ref.to.table]) {
        parents[ref.from.table].push(ref.to.table);
      }
    }
    const visited = new Set();
    const visit = (name, path = new Set()) => {
      if (path.has(name)) return 0;
      if (visited.has(name)) return depth[name];
      const next = new Set(path); next.add(name);
      depth[name] = Math.min(2, parents[name].reduce((highest, parent) => Math.max(highest, visit(parent, next) + 1), 0));
      visited.add(name);
      return depth[name];
    };
    for (const table of tables) visit(table.name);
    // Independent tables use a compact grid instead of a tall single column.
    const hasRelations = this.model.refs.some(ref => ref.from.table !== ref.to.table);
    if (!hasRelations) tables.forEach((table, i) => { depth[table.name] = i % (tables.length > 4 ? 3 : 2); });
    const widths = [0, 0, 0];
    const heights = [0, 0, 0];
    for (const table of tables) widths[depth[table.name]] = Math.max(widths[depth[table.name]], this.sizes[table.name].w);
    const xs = [56, 56 + widths[0] + 124, 56 + widths[0] + widths[1] + 248];
    for (const table of tables) {
      const column = depth[table.name];
      positions[table.name] = { x: xs[column], y: 52 + heights[column] };
      heights[column] += this.sizes[table.name].h + 72;
    }
    // Vertically centre shorter columns to keep connected entities close.
    const tallest = Math.max(...heights);
    for (const table of tables) positions[table.name].y += (tallest - heights[depth[table.name]]) / 2;
    return positions;
  }

  _render() {
    this.nodes.replaceChildren();
    const fk = new Set(this.model.refs.filter(ref => ref.kind !== 'many-to-many').map(ref => `${ref.from.table}.${ref.from.field}`));
    this.nodeElements = new Map();
    this.model.tables.forEach((table, index) => {
      const position = this.positions[table.name], size = this.sizes[table.name];
      const color = COLORS[index % COLORS.length];
      const group = svgElement('g', { transform: `translate(${position.x} ${position.y})`, 'data-node': table.name });
      group.append(svgElement('rect', { x: 0, y: 4, width: size.w, height: size.h, rx: 12, fill: '#2c1b4e', opacity: .045 }));
      group.append(svgElement('rect', { width: size.w, height: size.h, rx: 12, fill: '#fff', stroke: '#ddd7e8', 'stroke-width': 1.3 }));

      const header = svgElement('g', { class: 'er-header', 'data-table': table.name, tabindex: '0', role: 'button', 'aria-label': `${table.name}. Перетащить или открыть в коде.` });
      header.append(svgElement('path', { d: `M12 0H${size.w - 12}Q${size.w} 0 ${size.w} 12V${HEADER}H0V12Q0 0 12 0Z`, fill: color, opacity: .085 }));
      header.append(svgElement('rect', { x: .6, y: .6, width: size.w - 1.2, height: HEADER - .6, rx: 11, class: 'er-focus-ring', fill: 'transparent', stroke: 'transparent' }));
      // Small database/table icon.
      header.append(svgElement('rect', { x: 17, y: 15, width: 16, height: 15, rx: 3, fill: 'none', stroke: color, 'stroke-width': 1.6 }));
      header.append(svgElement('path', { d: 'M17 20H33M22 20V30', stroke: color, 'stroke-width': 1.3, fill: 'none' }));
      header.append(svgElement('text', { x: 44, y: 29, fill: '#34234e', 'font-size': 15, 'font-weight': 700, class: 'er-text' }, shortened(table.name, Math.floor((size.w - 96) / 8.6))));
      header.append(svgElement('text', { x: size.w - 16, y: 28, fill: color, 'font-size': 12, 'text-anchor': 'end', class: 'er-ui' }, String(table.fields.length)));
      header.append(svgElement('title', {}, `${table.name} · ${table.fields.length} полей`));
      group.append(header, svgElement('line', { x1: 0, x2: size.w, y1: HEADER, y2: HEADER, stroke: '#e8e2ef' }));

      table.fields.forEach((field, row) => {
        const top = HEADER + row * ROW;
        const isFK = fk.has(`${table.name}.${field.name}`);
        const rowGroup = svgElement('g');
        if (row % 2 === 1) rowGroup.append(svgElement('rect', { x: 1, y: top, width: size.w - 2, height: ROW, fill: '#fcfbfe' }));
        let badgeX = 12;
        for (const [show, label, fill, ink] of [[field.pk, 'PK', '#ede4ff', '#7c3aed'], [isFK, 'FK', '#dff4ef', '#0f8175']]) {
          if (!show) continue;
          rowGroup.append(svgElement('rect', { x: badgeX, y: top + 8, width: 21, height: 17, rx: 4, fill }));
          rowGroup.append(svgElement('text', { x: badgeX + 10.5, y: top + 20, 'text-anchor': 'middle', 'font-size': 9, 'font-weight': 750, fill: ink, class: 'er-ui' }, label));
          badgeX += 23;
        }
        if (!field.pk && !isFK) rowGroup.append(svgElement('circle', { cx: 22, cy: top + 16, r: 2.3, fill: field.nullable ? '#c8c0d3' : '#9a8dab' }));
        const type = shortened(field.type, 20);
        const typeWidth = Math.max(42, type.length * 7.2);
        const nameX = 61;
        const maxName = Math.max(8, Math.floor((size.w - nameX - typeWidth - 28) / 7.8));
        rowGroup.append(svgElement('text', { x: nameX, y: top + 21, fill: '#473953', 'font-size': 13, class: 'er-text' }, shortened(field.name, maxName)));
        rowGroup.append(svgElement('text', { x: size.w - 15, y: top + 21, fill: '#8b819b', 'font-size': 12, 'text-anchor': 'end', class: 'er-text' }, type));
        rowGroup.append(svgElement('title', {}, `${field.name}: ${field.type}${field.pk ? ' · первичный ключ' : ''}${isFK ? ' · внешний ключ' : ''}${field.unique ? ' · уникальное' : ''}${field.nullable ? ' · NULL допустим' : ' · обязательное'}`));
        group.append(rowGroup);
      });
      if (!table.fields.length) group.append(svgElement('text', { x: 17, y: HEADER + 21, fill: '#a197ae', 'font-size': 12, class: 'er-ui' }, 'Нет полей'));
      this.nodes.append(group);
      this.nodeElements.set(table.name, group);
    });
    this._renderConnections();
  }

  _fieldAnchor(tableName, fieldName, side) {
    const table = this.model.tables.find(item => item.name === tableName);
    const pos = this.positions[tableName], size = this.sizes[tableName];
    if (!table || !pos || !size) return null;
    const row = Math.max(0, table.fields.findIndex(field => field.name === fieldName));
    return { x: pos.x + (side === 'right' ? size.w : 0), y: pos.y + HEADER + row * ROW + ROW / 2, side };
  }

  _route(a, b) {
    const ao = { x: a.x + (a.side === 'right' ? 32 : -32), y: a.y };
    const bo = { x: b.x + (b.side === 'right' ? 32 : -32), y: b.y };
    const obstacles = this.model.tables.map(table => {
      const position = this.positions[table.name], size = this.sizes[table.name];
      return { left: position.x - 10, right: position.x + size.w + 10, top: position.y - 10, bottom: position.y + size.h + 10 };
    });
    const compact = points => points.filter((point, index) => !index || point.x !== points[index - 1].x || point.y !== points[index - 1].y);
    const isClear = points => points.every((point, index) => {
      if (!index) return true;
      const previous = points[index - 1];
      return !obstacles.some(rectangle => point.x === previous.x
        ? point.x > rectangle.left && point.x < rectangle.right && Math.max(point.y, previous.y) > rectangle.top && Math.min(point.y, previous.y) < rectangle.bottom
        : point.y > rectangle.top && point.y < rectangle.bottom && Math.max(point.x, previous.x) > rectangle.left && Math.min(point.x, previous.x) < rectangle.right);
    });
    const score = points => points.reduce((cost, point, index) => index ? cost + Math.abs(point.x - points[index - 1].x) + Math.abs(point.y - points[index - 1].y) + 10 : cost, 0);
    const candidates = [
      [ao, { x: bo.x, y: ao.y }, bo],
      [ao, { x: ao.x, y: bo.y }, bo]
    ];
    const xLanes = new Set([(ao.x + bo.x) / 2]);
    const yLanes = new Set([(ao.y + bo.y) / 2]);
    for (const rectangle of obstacles) {
      xLanes.add(rectangle.left - 20); xLanes.add(rectangle.right + 20);
      yLanes.add(rectangle.top - 20); yLanes.add(rectangle.bottom + 20);
    }
    for (const x of xLanes) candidates.push([ao, { x, y: ao.y }, { x, y: bo.y }, bo]);
    for (const y of yLanes) candidates.push([ao, { x: ao.x, y }, { x: bo.x, y }, bo]);
    let best = null, bestScore = Infinity;
    for (const candidate of candidates) {
      const points = compact(candidate), cost = score(points);
      if (cost < bestScore && isClear(points)) { best = points; bestScore = cost; }
    }
    // Overlapping manually placed tables may leave no free orthogonal route.
    if (!best) best = [ao, { x: (ao.x + bo.x) / 2, y: ao.y }, { x: (ao.x + bo.x) / 2, y: bo.y }, bo];
    const points = compact([a, ...best, b]);
    let path = `M${points[0].x} ${points[0].y}`;
    for (let i = 1; i < points.length - 1; i++) {
      const previous = points[i - 1], point = points[i], next = points[i + 1];
      const before = Math.hypot(previous.x - point.x, previous.y - point.y);
      const after = Math.hypot(next.x - point.x, next.y - point.y);
      const radius = Math.min(9, before / 2, after / 2);
      path += `L${point.x + (previous.x - point.x) * radius / before} ${point.y + (previous.y - point.y) * radius / before}`;
      path += `Q${point.x} ${point.y} ${point.x + (next.x - point.x) * radius / after} ${point.y + (next.y - point.y) * radius / after}`;
    }
    return `${path}L${points.at(-1).x} ${points.at(-1).y}`;
  }

  _renderConnections() {
    this.connections.replaceChildren();
    this.model.refs.forEach((ref, index) => {
      const fromPosition = this.positions[ref.from.table], toPosition = this.positions[ref.to.table];
      if (!fromPosition || !toPosition) return;
      const fromSize = this.sizes[ref.from.table], toSize = this.sizes[ref.to.table];
      const self = ref.from.table === ref.to.table;
      const sameColumn = Math.abs((fromPosition.x + fromSize.w / 2) - (toPosition.x + toSize.w / 2)) < Math.min(fromSize.w, toSize.w) * .8;
      let fromSide, toSide;
      if (self || sameColumn) { fromSide = 'right'; toSide = 'right'; }
      else if (fromPosition.x + fromSize.w / 2 < toPosition.x + toSize.w / 2) { fromSide = 'right'; toSide = 'left'; }
      else { fromSide = 'left'; toSide = 'right'; }
      const a = this._fieldAnchor(ref.from.table, ref.from.field, fromSide);
      const b = this._fieldAnchor(ref.to.table, ref.to.field, toSide);
      if (!a || !b) return;
      let path;
      if (self) {
        const corridor = Math.max(a.x, b.x) + 64 + (index % 3) * 15;
        const loopY = self && Math.abs(a.y - b.y) < 10 ? a.y - 38 : b.y;
        path = `M${a.x} ${a.y}H${corridor - 12}Q${corridor} ${a.y} ${corridor} ${a.y + (loopY > a.y ? 12 : -12)}V${loopY + (loopY > a.y ? -12 : 12)}Q${corridor} ${loopY} ${corridor - 12} ${loopY}H${b.x + 18}${loopY !== b.y ? `Q${b.x} ${loopY} ${b.x} ${b.y}` : `H${b.x}`}`;
      } else {
        path = this._route(a, b);
      }
      const group = svgElement('g', { class: 'er-relation' });
      group.append(svgElement('path', { d: path, fill: 'none', stroke: 'transparent', 'stroke-width': 15 }));
      group.append(svgElement('path', { d: path, class: 'er-line' }));
      const field = this.model.tables.find(table => table.name === ref.from.table)?.fields.find(item => item.name === ref.from.field);
      const childCardinality = ref.kind === 'one-to-one' ? '0..1' : '0..N';
      const parentCardinality = ref.kind === 'many-to-many' ? '0..N' : (field?.nullable ? '0..1' : '1');
      this._cardinality(group, a, childCardinality);
      this._cardinality(group, b, parentCardinality);
      group.append(svgElement('title', {}, `${ref.from.table}.${ref.from.field} (${childCardinality}) — ${ref.to.table}.${ref.to.field} (${parentCardinality})`));
      this.connections.append(group);
    });
  }

  _cardinality(group, anchor, text) {
    const direction = anchor.side === 'right' ? 1 : -1;
    group.append(svgElement('circle', { cx: anchor.x, cy: anchor.y, r: 3, fill: '#fff', stroke: '#9b8cb5', 'stroke-width': 1.5 }));
    const width = text.length * 7 + 10;
    const cx = anchor.x + direction * (width / 2 + 8);
    group.append(svgElement('rect', { x: cx - width / 2, y: anchor.y - 25, width, height: 18, rx: 4, fill: '#fcfaff', opacity: .97 }));
    group.append(svgElement('text', { x: cx, y: anchor.y - 12, 'text-anchor': 'middle', class: 'er-cardinality er-ui' }, text));
  }

  _transform() {
    this.stage.setAttribute('transform', `translate(${this.offset.x} ${this.offset.y}) scale(${this.scale})`);
    this.options.onZoomChange?.(this.scale);
  }

  _bounds() {
    if (!this.model.tables.length) return { x: 0, y: 0, width: 600, height: 400 };
    const values = this.model.tables.map(table => ({ ...this.positions[table.name], ...this.sizes[table.name] }));
    const minX = Math.min(...values.map(item => item.x)) - 55;
    const minY = Math.min(...values.map(item => item.y)) - 50;
    const maxX = Math.max(...values.map(item => item.x + item.w)) + 115;
    const maxY = Math.max(...values.map(item => item.y + item.h)) + 50;
    return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
  }

  fit() {
    if (this.destroyed) return;
    const rect = this.container.getBoundingClientRect();
    if (rect.width < 1 || rect.height < 1) return;
    const bounds = this._bounds();
    this.scale = clamp(Math.min(rect.width / bounds.width, rect.height / bounds.height, 1.1), .25, 2.5);
    this.offset = { x: (rect.width - bounds.width * this.scale) / 2 - bounds.x * this.scale, y: (rect.height - bounds.height * this.scale) / 2 - bounds.y * this.scale };
    this.autoFit = true;
    this._transform();
  }

  zoomBy(factor) {
    if (!finite(factor) || factor <= 0) return;
    const rect = this.container.getBoundingClientRect();
    this._zoom(factor, rect.width / 2, rect.height / 2);
  }

  _zoom(factor, x, y) {
    const next = clamp(this.scale * factor, .25, 2.5);
    const ratio = next / this.scale;
    this.offset = { x: x - (x - this.offset.x) * ratio, y: y - (y - this.offset.y) * ratio };
    this.scale = next;
    this.autoFit = false;
    this._transform();
  }

  getPositions() {
    return Object.fromEntries(Object.entries(this.positions).map(([name, point]) => [name, { ...point }]));
  }

  setPositions(positions) {
    for (const table of this.model.tables) {
      const point = positions?.[table.name];
      if (point && finite(point.x) && finite(point.y)) this.positions[table.name] = { x: clamp(point.x, -10000, 10000), y: clamp(point.y, -10000, 10000) };
    }
    this._render();
    this.fit();
  }

  resetLayout() {
    this.positions = this._layout();
    this._render();
    this.fit();
    this.options.onPositionsChange?.(this.getPositions());
  }

  _pointerDown(event) {
    if (event.button !== 0 || this.drag) return;
    const header = event.target.closest?.('[data-table]');
    const name = header?.getAttribute('data-table');
    const rect = this.svg.getBoundingClientRect();
    const point = { x: event.clientX - rect.left, y: event.clientY - rect.top };
    this.drag = { pointerId: event.pointerId, name, start: point, origin: name ? { ...this.positions[name] } : { ...this.offset }, moved: false };
    this.svg.setPointerCapture?.(event.pointerId);
    this.svg.style.cursor = 'grabbing';
    if (name) {
      const group = this.nodeElements.get(name);
      if (group) this.nodes.append(group);
    }
    event.preventDefault();
  }

  _pointerMove(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    const rect = this.svg.getBoundingClientRect();
    const dx = event.clientX - rect.left - this.drag.start.x;
    const dy = event.clientY - rect.top - this.drag.start.y;
    if (Math.abs(dx) + Math.abs(dy) > 3) this.drag.moved = true;
    if (this.drag.name) {
      const point = { x: clamp(this.drag.origin.x + dx / this.scale, -10000, 10000), y: clamp(this.drag.origin.y + dy / this.scale, -10000, 10000) };
      this.positions[this.drag.name] = point;
      this.nodeElements.get(this.drag.name)?.setAttribute('transform', `translate(${point.x} ${point.y})`);
      this._renderConnections();
    } else {
      this.offset = { x: this.drag.origin.x + dx, y: this.drag.origin.y + dy };
      this._transform();
    }
    this.autoFit = false;
  }

  _pointerUp(event) {
    if (!this.drag || event.pointerId !== this.drag.pointerId) return;
    const drag = this.drag;
    this.drag = null;
    try { this.svg.releasePointerCapture?.(event.pointerId); } catch { /* Already released. */ }
    this.svg.style.cursor = 'grab';
    if (drag.name && drag.moved) this.options.onPositionsChange?.(this.getPositions());
    if (drag.name && !drag.moved && event.type !== 'pointercancel') this.options.onTableClick?.(drag.name);
  }

  _wheel(event) {
    event.preventDefault();
    const rect = this.svg.getBoundingClientRect();
    this._zoom(Math.exp(-clamp(event.deltaY, -150, 150) * .0017), event.clientX - rect.left, event.clientY - rect.top);
  }

  _keyDown(event) {
    const header = event.target.closest?.('[data-table]');
    if (header && (event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault();
      this.options.onTableClick?.(header.getAttribute('data-table'));
      return;
    }
    if (event.key === '+' || event.key === '=') { event.preventDefault(); this.zoomBy(1.2); }
    if (event.key === '-') { event.preventDefault(); this.zoomBy(1 / 1.2); }
    if (event.key === '0') { event.preventDefault(); this.fit(); }
  }

  exportSVG() {
    const bounds = this._bounds();
    const exported = svgElement('svg', {
      xmlns: NS, width: Math.ceil(bounds.width), height: Math.ceil(bounds.height),
      viewBox: `${bounds.x} ${bounds.y} ${bounds.width} ${bounds.height}`,
      role: 'img', 'aria-label': 'ER-диаграмма'
    });
    exported.append(svgElement('title', {}, 'ER-диаграмма'));
    exported.append(this.defs.cloneNode(true));
    exported.append(svgElement('rect', { x: bounds.x, y: bounds.y, width: bounds.width, height: bounds.height, fill: '#faf9fd' }));
    const content = this.stage.cloneNode(true);
    content.removeAttribute('transform');
    exported.append(content);
    return `<?xml version="1.0" encoding="UTF-8"?>\n${new XMLSerializer().serializeToString(exported)}`;
  }

  destroy() {
    this.destroyed = true;
    this.observer?.disconnect();
    for (const [name, handler] of Object.entries(this.events)) this.svg.removeEventListener(name, handler);
    this.svg.remove();
  }
}
