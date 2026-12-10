import { createKafkaClusterDocument, configureKafkaCluster } from './broker-simulator.js';

/** A persistent form: replay/save notifications never discard an unapplied draft. */
export function mountKafkaClusterConfiguration(host, { getScenario, getSource, setSource, isLocked }) {
  const document = host.ownerDocument;
  const element = (tag, cls, value) => { const node = document.createElement(tag); if (cls) node.className = cls; if (value !== undefined) node.textContent = String(value); return node; };
  const fields = {}, inputs = [], buttons = [];
  let dirty = false, configKey = '', brokers = [], pendingSource = null, disposed = false;
  const section = element('details', 'kafka-configuration');
  section.dataset.kafkaConfiguration = '';
  section.append(element('summary', '', 'Конфигурация Kafka'));
  const mode = element('p', 'broker-muted');
  section.append(mode, element('p', 'broker-muted', 'Настройки создают новый учебный прогон. Изменение числа партиций здесь не переносит записи работающего топика.'));
  const form = element('form', 'kafka-configuration-form'), grid = element('div', 'broker-form-grid');
  function field(name, label, type, choices = []) {
    const wrap = element('label', 'broker-field', label), input = element(type === 'select' ? 'select' : type === 'textarea' ? 'textarea' : 'input');
    input.dataset.kafkaConfigField = name; input.setAttribute('aria-label', label);
    if (type === 'select') for (const [value, title] of choices) { const option = element('option', '', title); option.value = value; input.append(option); }
    else if (type === 'textarea') { input.rows = 4; input.maxLength = 1000; }
    else { input.type = type; if (type === 'number') { input.min = '1'; input.max = '8'; input.step = '1'; } else input.maxLength = 48; }
    input.addEventListener('input', () => { dirty = true; pendingSource = null; confirmation.hidden = true; validateDraft(); });
    input.addEventListener('change', () => { dirty = true; pendingSource = null; confirmation.hidden = true; validateDraft(); });
    fields[name] = input; inputs.push(input); wrap.append(input); return wrap;
  }
  grid.append(field('topic', 'Топик', 'text'), field('brokerCount', 'Брокеров в кластере', 'number'), field('partitions', 'Партиций', 'number'), field('replicationFactor', 'Реплик каждой партиции · RF', 'number'), field('minInSyncReplicas', 'Минимум ISR · minISR', 'number'), field('acks', 'Подтверждение producer · acks', 'select', [['0', '0 · без подтверждения'], ['1', '1 · запись на лидере'], ['all', 'all · все текущие ISR']]));
  const consumers = field('consumers', 'Потребители · id, группа — по одному в строке', 'textarea');
  const warning = element('p', 'kafka-configuration-warning'); warning.dataset.kafkaConfigWarning = ''; warning.hidden = true;
  const status = element('p', 'broker-muted'); status.dataset.kafkaConfigStatus = ''; status.setAttribute('role', 'status'); status.hidden = true;
  const apply = element('button', 'button primary', 'Применить конфигурацию'); apply.type = 'submit'; apply.dataset.kafkaAction = 'configure'; buttons.push(apply);
  const sync = element('button', 'button outline', 'Взять настройки из JSON'); sync.type = 'button'; sync.dataset.kafkaAction = 'refresh-config'; buttons.push(sync);
  const actions = element('div', 'broker-actions'); actions.append(apply, sync);
  form.append(grid, consumers, warning, actions, status);
  const confirmation = element('section', 'kafka-configuration-confirmation'); confirmation.hidden = true; confirmation.dataset.kafkaConfigConfirmation = '';
  confirmation.append(element('p', '', 'Текущий сценарий содержит шаги. Новый прогон заменит их в текущем решении. Сначала сохраните версию работы или скачайте JSON.'));
  const confirm = element('button', 'button outline', 'Заменить текущий сценарий'); confirm.type = 'button'; confirm.dataset.kafkaAction = 'confirm-configure'; buttons.push(confirm);
  const cancel = element('button', 'button outline', 'Отмена'); cancel.type = 'button'; cancel.dataset.kafkaAction = 'cancel-configure';
  const confirmationActions = element('div', 'broker-actions'); confirmationActions.append(confirm, cancel); confirmation.append(confirmationActions); form.append(confirmation);
  section.append(form); host.append(section);
  function message(text, error = false) { status.textContent = text; status.hidden = !text; status.className = error ? 'broker-error' : 'broker-muted'; status.setAttribute('role', error ? 'alert' : 'status'); }
  function options() {
    const count = Number(fields.brokerCount.value);
    if (!Number.isInteger(count) || count < 1 || count > 8) throw new Error('Число брокеров: целое от 1 до 8.');
    const ids = brokers.slice(0, count);
    let number = 1;
    while (ids.length < count) { const id = `broker-${number++}`; if (!ids.includes(id)) ids.push(id); }
    const rows = fields.consumers.value.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const selectedConsumers = rows.map((line, index) => {
      const pair = line.split(',').map(value => value.trim());
      if (pair.length !== 2 || !pair[0] || !pair[1]) throw new Error(`Потребитель ${index + 1}: введите id, группа.`);
      return { id: pair[0], group: pair[1] };
    });
    return { topic: fields.topic.value.trim(), brokers: ids, partitions: Number(fields.partitions.value), replicationFactor: Number(fields.replicationFactor.value), minInSyncReplicas: Number(fields.minInSyncReplicas.value), acks: fields.acks.value === 'all' ? 'all' : Number(fields.acks.value), consumers: selectedConsumers };
  }
  function validateDraft() {
    try {
      const candidate = createKafkaClusterDocument(options());
      const impossible = candidate.config.minInSyncReplicas > candidate.config.replicationFactor;
      warning.textContent = impossible ? 'minISR выше RF: такой кластер не соберёт нужный ISR. Запись с acks=all будет отклоняться, чтение новых записей останется недоступным.' : '';
      warning.hidden = !impossible;
      message(''); return candidate;
    } catch (error) { warning.hidden = true; message(error.message || 'Проверьте конфигурацию.', true); return null; }
  }
  function populate(scenario) {
    const candidate = scenario.version === 2 ? scenario : createKafkaClusterDocument({ topic: scenario.config.topic, partitions: scenario.config.partitions, consumers: scenario.config.consumers });
    const c = candidate.config;
    brokers = [...c.brokers];
    fields.topic.value = c.topic; fields.brokerCount.value = String(c.brokers.length); fields.partitions.value = String(c.partitions); fields.replicationFactor.value = String(c.replicationFactor); fields.minInSyncReplicas.value = String(c.minInSyncReplicas); fields.acks.value = String(c.acks); fields.consumers.value = c.consumers.map(consumer => `${consumer.id}, ${consumer.group}`).join('\n');
    dirty = false; configKey = JSON.stringify([scenario.version, scenario.config]); pendingSource = null; confirmation.hidden = true; validateDraft();
  }
  function applyDraft(confirmed = false) {
    if (disposed || isLocked()) return;
    const candidate = validateDraft(); if (!candidate) return;
    let source, scenario;
    try { source = getSource(); scenario = getScenario(); } catch (error) { message(error.message, true); return; }
    if (scenario.actions.length && !confirmed) { pendingSource = source; confirmation.hidden = false; return; }
    if (confirmed && source !== pendingSource) { pendingSource = null; confirmation.hidden = true; message('Сценарий изменился. Проверьте его и подтвердите новый прогон снова.', true); return; }
    try {
      const next = scenario.actions.length || scenario.version === 1 ? JSON.stringify(candidate, null, 2) : configureKafkaCluster(source, options());
      dirty = false; configKey = ''; pendingSource = null; confirmation.hidden = true;
      setSource(next);
      populate(candidate); section.open = true; message('Конфигурация применена. Репликация выполняется отдельными шагами «Синхронизировать».');
    } catch (error) { message(error.message || 'Не удалось применить конфигурацию.', true); }
  }
  form.addEventListener('submit', event => { event.preventDefault(); applyDraft(); });
  confirm.addEventListener('click', () => applyDraft(true));
  cancel.addEventListener('click', () => { pendingSource = null; confirmation.hidden = true; });
  sync.addEventListener('click', () => { if (disposed || isLocked()) return; try { populate(getScenario()); } catch (error) { message(error.message, true); } });
  let initialized = false;
  return {
    update(scenario) {
      if (disposed) return;
      if (!initialized) { populate(scenario); section.open = scenario.version === 2; initialized = true; }
      else if (configKey !== JSON.stringify([scenario.version, scenario.config])) {
        if (dirty) message('Настройки в JSON изменились. Черновик формы сохранён; можно взять настройки из JSON.');
        else populate(scenario);
      }
      mode.textContent = scenario.version === 2 ? 'Кластерный сценарий Kafka · версия 2' : 'Простой сценарий Kafka · версия 1. Кластерный режим включается кнопкой ниже.';
      apply.textContent = scenario.version === 1 ? 'Создать кластерный сценарий' : scenario.actions.length ? 'Применить к новому сценарию' : 'Применить конфигурацию';
      for (const input of inputs) input.disabled = isLocked();
      for (const button of buttons) button.disabled = isLocked();
      if (isLocked()) { pendingSource = null; confirmation.hidden = true; }
    },
    dispose() { disposed = true; host.replaceChildren(); },
  };
}
