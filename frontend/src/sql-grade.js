const RELATIVE_TOLERANCE = 1e-8;
const fail = message => ({ passed: false, message });
const columnKey = value => value.trim().toLowerCase();
const DISPLAY_COLUMN_LIMIT = 140;
function displayColumn(value) {
  if (value.length <= DISPLAY_COLUMN_LIMIT) return value;
  let end = DISPLAY_COLUMN_LIMIT - 1;
  const unit = value.charCodeAt(end - 1);
  if (unit >= 0xD800 && unit <= 0xDBFF) end--;
  return value.slice(0, end) + '…';
}

function cellEqual(a, b) {
  if (typeof a !== typeof b) return false;
  if (a === null || b === null) return a === b;
  if (typeof a === 'number') {
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    return a === b || Math.abs(a - b) <= RELATIVE_TOLERANCE * Math.max(Math.abs(a), Math.abs(b));
  }
  if (typeof a === 'string' || typeof a === 'boolean') return a === b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    return a.length === b.length && a.every((byte, index) => byte === b[index]);
  }
  return false;
}

function rowEqual(a, b) {
  return a.length === b.length && a.every((cell, index) => cellEqual(cell, b[index]));
}

function resultShape(value) {
  return value && typeof value === 'object'
    && Array.isArray(value.columns) && value.columns.every(column => typeof column === 'string')
    && Array.isArray(value.values) && value.values.every(row => Array.isArray(row));
}

/**
 * Compare one SQL result set on the supplied data; this does not prove general query correctness.
 * Names and column order must match, even when row order is ignored.
 */
export function compareResults(actual, expected, { ordered = true, expectedColumns } = {}) {
  if (!resultShape(actual)) return fail('Не удалось сравнить результат: некорректный формат ответа SQL.');
  if (!resultShape(expected)) return fail('Не удалось сравнить результат: некорректный формат проверочных данных.');
  if (actual.truncated) return fail('Результат запроса обрезан по лимиту строк. Полное сравнение невозможно.');
  if (expected.truncated) return fail('Проверочный результат обрезан. Полное сравнение невозможно.');
  const columns = expectedColumns === undefined ? expected.columns : expectedColumns;
  if (!Array.isArray(columns) || columns.some(column => typeof column !== 'string')
    || columns.length !== expected.columns.length) {
    return fail('Не удалось сравнить результат: неверно настроены ожидаемые столбцы.');
  }
  if (actual.columns.length !== columns.length) {
    return fail(`Не совпадает количество столбцов: ожидается ${columns.length}, получено ${actual.columns.length}.`);
  }
  for (let i = 0; i < columns.length; i++) {
    if (columnKey(actual.columns[i]) !== columnKey(columns[i])) {
      return fail(`Столбец ${i + 1}: получено имя «${displayColumn(actual.columns[i])}», ожидается «${displayColumn(columns[i])}». Проверьте псевдоним AS и порядок столбцов в SELECT.`);
    }
  }
  if (actual.values.some(row => row.length !== columns.length)
    || expected.values.some(row => row.length !== columns.length)) {
    return fail('Не удалось сравнить результат: число ячеек в строке не совпадает с числом столбцов.');
  }
  if (actual.values.length !== expected.values.length) {
    return fail(`Не совпадает количество строк: ожидается ${expected.values.length}, получено ${actual.values.length}. Повторяющиеся строки тоже учитываются.`);
  }
  if (ordered) {
    for (let row = 0; row < actual.values.length; row++) {
      for (let column = 0; column < columns.length; column++) {
        if (!cellEqual(actual.values[row][column], expected.values[row][column])) {
          return fail(`Имена и порядок столбцов верны. Первое несовпадение значений: строка ${row + 1}, столбец ${column + 1} («${displayColumn(columns[column])}»). Проверьте фильтры WHERE, вычисления и порядок строк ORDER BY.`);
        }
      }
    }
  } else {
    // Tolerant numeric equality is not transitive. A greedy match can reject an
    // otherwise valid multiset, so find an augmenting path when matches overlap.
    const count = actual.values.length;
    const candidateLists = new Array(count);
    const matchedActual = new Int32Array(count).fill(-1);
    const matchedExpected = new Int32Array(count).fill(-1);
    const candidatesFor = index => {
      if (!candidateLists[index]) {
        candidateLists[index] = [];
        for (let other = 0; other < count; other++) {
          if (rowEqual(actual.values[index], expected.values[other])) candidateLists[index].push(other);
        }
      }
      return candidateLists[index];
    };
    for (let root = 0; root < count; root++) {
      const parents = new Int32Array(count).fill(-1);
      const visitedActual = new Uint8Array(count);
      const queue = [root];
      visitedActual[root] = 1;
      let freeExpected = -1;
      for (let head = 0; head < queue.length && freeExpected < 0; head++) {
        const index = queue[head];
        for (const other of candidatesFor(index)) {
          if (parents[other] !== -1) continue;
          parents[other] = index;
          if (matchedExpected[other] === -1) { freeExpected = other; break; }
          const next = matchedExpected[other];
          if (!visitedActual[next]) { visitedActual[next] = 1; queue.push(next); }
        }
      }
      if (freeExpected < 0) {
        return fail(`Имена и порядок столбцов верны. Строке ${root + 1} результата не найдено соответствие с учётом количества повторов. Проверьте значения, фильтры WHERE и дубликаты.`);
      }
      while (freeExpected !== -1) {
        const index = parents[freeExpected];
        const previous = matchedActual[index];
        matchedActual[index] = freeExpected;
        matchedExpected[freeExpected] = index;
        freeExpected = previous;
      }
    }
  }
  return {
    passed: true,
    message: `Результат совпадает с ожидаемым на этих данных: строк — ${actual.values.length}, столбцов — ${columns.length}.`
  };
}
