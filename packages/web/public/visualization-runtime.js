// Собственная реализация помощников визуализации по публичному контракту.
// Выполняется до скриптов документа в opaque iframe с allow-scripts.
(() => {
  'use strict';
  const config = window.__termhubVisualizationConfig || {};
  delete window.__termhubVisualizationConfig;
  const parentWindow = window.parent;
  const parentOrigin = config.parentOrigin;
  const generation = Number.isSafeInteger(config.generation) ? config.generation : 0;
  const post = parentWindow.postMessage.bind(parentWindow);
  const utf8 = new TextEncoder();
  const pending = new Map();
  let requestNumber = 0;
  let followUpPending = false;
  let stopped = false;
  const ru = config.language === 'ru';
  const labels = ru ? {
    customize: 'Настройки', reset: 'Сбросить', original: 'Показать оригинал', edited: 'Вернуть изменения',
    previous: 'Предыдущий вариант', next: 'Следующий вариант', variant: 'Вариант', component: 'Компонент',
  } : {
    customize: 'Customize', reset: 'Reset', original: 'Show original', edited: 'Restore changes',
    previous: 'Previous variant', next: 'Next variant', variant: 'Variant', component: 'Component',
  };
  function failure(code, message) { return Object.assign(new Error(message || code), { code }); }
  function send(type, data) {
    if (!stopped) post({ type: 'termhub:visualization:' + type, generation, ...data }, parentOrigin);
  }
  function globals(values) {
    Object.assign(api, values);
    window.dispatchEvent(new CustomEvent('openai:set_globals', { detail: { globals: values } }));
  }
  function snapshot(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw failure('invalid_state', 'Widget state must be a JSON object');
    const path = new Set();
    let nodes = 0;
    function validate(item, depth) {
      if (++nodes > 8192 || depth > 32) throw failure('invalid_state', 'Widget state is too complex');
      if (item === null || typeof item === 'string' || typeof item === 'boolean') return;
      if (typeof item === 'number' && Number.isFinite(item)) return;
      if (!item || typeof item !== 'object') throw failure('invalid_state', 'Widget state must contain only JSON values');
      if (path.has(item)) throw failure('invalid_state', 'Widget state contains a cycle');
      const prototype = Object.getPrototypeOf(item);
      if (!Array.isArray(item) && prototype && Object.getPrototypeOf(prototype) !== null) {
        throw failure('invalid_state', 'Widget state must contain plain objects');
      }
      if (Object.getOwnPropertySymbols(item).length) throw failure('invalid_state', 'Widget state contains symbols');
      path.add(item);
      const keys = Array.isArray(item) ? Array.from({ length: item.length }, (_, index) => String(index)) : Object.keys(item);
      if (keys.length > 8192) throw failure('invalid_state', 'Widget state is too complex');
      for (const key of keys) {
        const descriptor = Object.getOwnPropertyDescriptor(item, key);
        if (!descriptor || !('value' in descriptor)) throw failure('invalid_state', 'Widget state contains an accessor or missing value');
        validate(descriptor.value, depth + 1);
      }
      path.delete(item);
    }
    validate(value, 0);
    const next = JSON.parse(JSON.stringify(value));
    if (Object.hasOwn(next, 'imageIds') && (!Array.isArray(next.imageIds) || next.imageIds.length)) {
      throw failure('images_unsupported', 'Widget state images are unsupported');
    }
    if (!Object.hasOwn(next, 'modelContent')) next.modelContent = null;
    if (!Object.hasOwn(next, 'privateContent')) next.privateContent = null;
    if (utf8.encode(JSON.stringify(next)).byteLength > 16384) throw failure('state_too_large', 'Widget state exceeds 16 KiB');
    return next;
  }
  function request(type, data) {
    if (stopped) return Promise.reject(failure('unavailable', 'Visualization is closed'));
    if (pending.size >= 16 || (type === 'followup' && followUpPending)) return Promise.reject(failure('busy', 'Another request is pending'));
    const id = 'v' + generation + '-' + (++requestNumber);
    if (type === 'followup') followUpPending = true;
    return new Promise((resolve, reject) => {
      const complete = (error, result) => {
        clearTimeout(timer);
        pending.delete(id);
        if (type === 'followup') followUpPending = false;
        if (error) reject(error); else resolve(result);
      };
      const timer = setTimeout(() => complete(failure('timeout', 'The host did not acknowledge the request')), type === 'followup' ? 120000 : 30000);
      pending.set(id, complete);
      try { send(type, { id, ...data }); } catch { complete(failure('unavailable', 'The host is unavailable')); }
    });
  }
  let initialState = null;
  try { if (config.state !== null && config.state !== undefined) initialState = snapshot(config.state); } catch { /* Invalid persisted snapshots are not restored. */ }
  const api = window.openai = {
    widgetState: initialState,
    statePersistence: config.statePersistence === 'none' ? 'none' : 'local',
    stateModelContext: 'user-turn',
    async setWidgetState(value) {
      const next = snapshot(typeof value === 'function' ? value(api.widgetState) : value);
      // Слушатели globals могут менять свой объект; сохраняем проверенную копию.
      const saved = JSON.parse(JSON.stringify(next));
      globals({ widgetState: next });
      return request('state', { state: saved });
    },
    async sendFollowUpMessage(value) {
      if (!value || typeof value !== 'object' || typeof value.prompt !== 'string' || !value.prompt.trim() || utf8.encode(value.prompt).byteLength > 16384) {
        throw failure('invalid_prompt', 'A follow-up needs a prompt of at most 16 KiB');
      }
      if (value.title !== undefined && (typeof value.title !== 'string' || value.title.length > 250 || utf8.encode(value.title).byteLength > 1000)) {
        throw failure('invalid_title', 'The title must be at most 250 characters');
      }
      return request('followup', { prompt: value.prompt, ...(value.title === undefined ? {} : { title: value.title }) });
    },
  };
  const variables = ['background', 'foreground', 'card', 'card-foreground', 'popover', 'popover-foreground', 'primary', 'primary-foreground',
    'secondary', 'secondary-foreground', 'muted', 'muted-foreground', 'accent', 'accent-foreground', 'destructive', 'border', 'input', 'ring',
    'blue', 'orange', 'green', 'red', 'purple', 'yellow', 'font-size-base', 'cursor-interaction', ...Array.from({ length: 6 }, (_, i) => 'viz-series-' + (i + 1))];
  function theme(value, notify = true) {
    const selected = value === 'light' ? 'light' : 'dark';
    document.documentElement.dataset.theme = selected;
    document.documentElement.style.colorScheme = selected;
    const style = getComputedStyle(document.documentElement);
    const values = { theme: selected, visualizationTheme: selected,
      visualizationStyleVariables: Object.fromEntries(variables.map((name) => ['--' + name, style.getPropertyValue('--' + name).trim()])) };
    if (notify) globals(values); else Object.assign(api, values);
  }
  theme(config.theme ?? config.colorScheme, false);
  function hostMessage(event) {
    if (event.source !== parentWindow || event.origin !== parentOrigin || !event.data || typeof event.data !== 'object') return;
    const data = event.data;
    if (data.generation !== undefined && data.generation !== generation) return;
    if (data.type === 'termhub:visualization:theme') theme(data.theme ?? data.colorScheme);
    else if (data.type === 'termhub:visualization:state' && !data.id) {
      try { globals({ widgetState: data.state === null ? null : snapshot(data.state) }); } catch { /* Host state still passes the JSON boundary. */ }
    } else if (data.type === 'termhub:visualization:result' && data.generation === generation && typeof data.id === 'string') {
      const complete = pending.get(data.id);
      if (!complete || typeof data.ok !== 'boolean') return;
      if (data.ok) complete(null, data.result);
      else complete(failure(typeof data.error?.code === 'string' ? data.error.code.slice(0, 64) : 'rejected',
        typeof data.error?.message === 'string' ? data.error.message.slice(0, 500) : 'The host rejected the request'));
    }
  }
  window.addEventListener('message', hostMessage);

  // Панель Tweak остаётся в sandbox и не имеет доступа к агенту и инструментам.
  const tweaks = new Set();
  let tweakRoot;
  let controlNumber = 0;
  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }
  function button(text, className = 'btn btn-ghost') {
    const node = element('button', className, text);
    node.type = 'button';
    return node;
  }
  function ensureTweakRoot() {
    if (!tweakRoot) {
      tweakRoot = element('details', 'th-tweak');
      tweakRoot.open = true;
      tweakRoot.append(element('summary', '', labels.customize));
    }
    if (document.body && !tweakRoot.isConnected) document.body.append(tweakRoot);
    return tweakRoot;
  }
  function updateTweakVisibility() {
    for (const tweak of tweaks) {
      const hidden = !tweak.container.isConnected || !!tweak.container.closest('[hidden]');
      if (tweak.group.hidden !== hidden) tweak.group.hidden = hidden;
    }
    if (tweakRoot) {
      const hidden = ![...tweaks].some((tweak) => !tweak.group.hidden && tweak.controls.length);
      if (tweakRoot.hidden !== hidden) tweakRoot.hidden = hidden;
    }
  }
  const hex = /^#(?:[\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/i;
  const text = (value, fallback) => typeof value === 'string' && value.trim() ? value.trim().slice(0, 120) : fallback;
  class Tweak {
    constructor(options = {}) {
      this.controls = [];
      this.container = options.container;
      this.onChange = typeof options.onChange === 'function' ? options.onChange : () => {};
      this.alive = this.container instanceof Element && this.container.ownerDocument === document && tweaks.size < 64;
      this.preview = false;
      if (!this.alive) return;
      this.group = element('fieldset', 'th-tweak-group');
      this.group.dataset.tweakGroup = '';
      this.group.append(element('legend', '', text(this.container.getAttribute('aria-label'), labels.component + ' ' + (tweaks.size + 1))));
      this.fields = element('div', 'th-tweak-fields');
      this.reset = button(labels.reset);
      this.reset.dataset.tweakReset = '';
      this.original = button(labels.original);
      this.original.dataset.tweakOriginal = '';
      this.original.setAttribute('aria-pressed', 'false');
      this.reset.addEventListener('click', () => {
        for (const control of this.controls) control.edited = control.original;
        this.preview = false; this.applyAll();
      });
      this.original.addEventListener('click', () => { this.preview = !this.preview; this.applyAll(); });
      const actions = element('div', 'th-tweak-actions'); actions.append(this.reset, this.original);
      this.group.append(this.fields, actions);
      tweaks.add(this); ensureTweakRoot().append(this.group); updateTweakVisibility();
    }
    get supported() { return this.alive; }
    addSlider(object, property, options = {}) { return this.add('range', object, property, options); }
    addColorPicker(object, property, options = {}) { return this.add('color', object, property, options); }
    addToggle(object, property, options = {}) { return this.add('toggle', object, property, options); }
    addSelect(object, property, options = {}) { return this.add('select', object, property, options); }
    add(type, object, property, options) {
      if (!this.alive || this.controls.length >= 12 || !object || typeof object !== 'object' || typeof property !== 'string' || property.length > 128 ||
          !Object.hasOwn(object, property) || this.controls.some((control) => control.object === object && control.property === property)) return this;
      const value = object[property];
      const definition = { type, label: text(options.label, property), reference: options.reference, original: value };
      if (definition.reference !== undefined && (typeof definition.reference !== 'string' || !/^[\w./:@$#-]{1,120}$/.test(definition.reference))) return this;
      if (type === 'range') {
        const { min, max, step = 1 } = options;
        if (![value, min, max, step].every(Number.isFinite) || max <= min || step <= 0 || value < min || value > max) return this;
        Object.assign(definition, { min, max, step, unit: text(options.unit, '') });
      } else if (type === 'color' && (typeof value !== 'string' || !hex.test(value))) return this;
      else if (type === 'toggle' && typeof value !== 'boolean') return this;
      else if (type === 'select') {
        if (!Array.isArray(options.options) || !options.options.length || options.options.length > 12) return this;
        const choices = options.options.map((choice) => typeof choice === 'string' ? { label: choice, value: choice } : choice);
        if (choices.some((choice) => !choice || typeof choice.label !== 'string' || choice.label.length > 256 || typeof choice.value !== 'string' || choice.value.length > 256) ||
            !choices.some((choice) => choice.value === value) || new Set(choices.map((choice) => choice.value)).size !== choices.length) return this;
        definition.options = choices.map((choice) => ({ label: choice.label, value: choice.value }));
      }
      if (JSON.stringify([...this.controls.map((control) => control.definition), definition]).length > 16384) return this;
      const control = { ...definition, definition, object, property, edited: value };
      const row = element('div', 'th-tweak-control'); row.dataset.tweakControl = type;
      const label = element('label', 'form-label', control.label + (control.unit ? ' (' + control.unit + ')' : ''));
      const input = element(type === 'select' ? 'select' : 'input', type === 'range' ? 'form-range' : type === 'select' ? 'form-select' : 'form-control');
      input.id = 'th-tweak-' + generation + '-' + (++controlNumber); label.htmlFor = input.id;
      if (type === 'select') {
        for (const option of control.options) { const item = element('option', '', option.label); item.value = option.value; input.append(item); }
      } else input.type = type === 'toggle' ? 'checkbox' : type;
      if (type === 'range') { input.min = String(control.min); input.max = String(control.max); input.step = String(control.step); }
      const output = element('output', 'th-tweak-value'); output.htmlFor = input.id;
      control.input = input; control.output = output;
      row.append(label, input);
      if (type === 'range') row.append(output);
      if (type === 'color') {
        const fullColor = element('input', 'form-control th-tweak-hex'); fullColor.type = 'text'; fullColor.maxLength = 9;
        fullColor.setAttribute('aria-label', control.label + ' (hex)');
        fullColor.addEventListener('change', () => this.change(control, fullColor.value));
        control.fullColor = fullColor; row.append(fullColor);
      }
      input.addEventListener(type === 'range' || type === 'color' ? 'input' : 'change', () => this.change(control,
        type === 'toggle' ? input.checked : type === 'range' ? Number(input.value) : input.value));
      this.controls.push(control); this.fields.append(row); this.renderControl(control, value); updateTweakVisibility();
      return this;
    }
    valid(control, value) {
      return control.type === 'range' ? Number.isFinite(value) && value >= control.min && value <= control.max :
        control.type === 'color' ? typeof value === 'string' && hex.test(value) :
        control.type === 'toggle' ? typeof value === 'boolean' : control.options.some((option) => option.value === value);
    }
    renderControl(control, value) {
      if (control.type === 'toggle') control.input.checked = value;
      else if (control.type === 'color') {
        const raw = value.slice(1);
        control.input.value = '#' + (raw.length <= 4 ? [...raw.slice(0, 3)].map((part) => part + part).join('') : raw.slice(0, 6));
        control.fullColor.value = value;
      } else control.input.value = String(value);
      control.input.disabled = this.preview;
      if (control.fullColor) control.fullColor.disabled = this.preview;
      control.output.textContent = String(value) + (control.unit || '');
    }
    change(control, value) {
      if (!this.alive || this.preview || !this.valid(control, value)) { this.renderControl(control, this.preview ? control.original : control.edited); return; }
      try { control.object[control.property] = value; } catch { this.renderControl(control, control.edited); return; }
      control.edited = value; this.renderControl(control, value); this.onChange();
    }
    applyAll() {
      for (const control of this.controls) {
        const value = this.preview ? control.original : control.edited;
        try { control.object[control.property] = value; } catch { continue; }
        this.renderControl(control, value);
      }
      this.original.textContent = this.preview ? labels.edited : labels.original;
      this.original.setAttribute('aria-pressed', String(this.preview));
      this.onChange();
    }
    dispose() {
      if (!this.alive) return;
      this.alive = false; tweaks.delete(this); this.group.remove(); this.controls.length = 0; updateTweakVisibility();
    }
  }
  window.Tweak = Tweak;

  const initializedTabs = new WeakSet();
  const initializedCarousels = new WeakSet();
  function tabs(root) { return [...root.querySelectorAll('[role="tab"]')].filter((tab) => tab.closest('.nav[role="tablist"]') === root); }
  function enabled(tab) { return !tab.disabled && tab.getAttribute('aria-disabled') !== 'true'; }
  function selectTab(root, selected, focus) {
    const all = tabs(root);
    for (const tab of all) {
      const active = tab === selected;
      tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      const panel = document.getElementById(tab.getAttribute('aria-controls'));
      if (panel) panel.hidden = true;
    }
    const panel = document.getElementById(selected.getAttribute('aria-controls'));
    if (panel) {
      panel.hidden = false;
      if (selected.id) panel.setAttribute('aria-labelledby', selected.id);
    }
    if (focus) selected.focus();
    updateTweakVisibility(); scheduleMeasure();
  }
  function tabInteraction(event) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    const tab = event.target.closest('.nav[role="tablist"] [role="tab"]');
    const root = tab?.closest('.nav[role="tablist"]');
    if (!root || !enabled(tab)) return;
    if (event.type === 'click') { selectTab(root, tab, false); return; }
    const available = tabs(root).filter(enabled);
    let index = available.indexOf(tab);
    if (event.key === 'Home') index = 0;
    else if (event.key === 'End') index = available.length - 1;
    else if (event.key === 'ArrowRight' || event.key === 'ArrowDown') index = (index + 1) % available.length;
    else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') index = (index + available.length - 1) % available.length;
    else return;
    event.preventDefault(); selectTab(root, available[index], true);
  }
  document.addEventListener('click', tabInteraction);
  document.addEventListener('keydown', tabInteraction);
  function carousel(root) {
    const variants = [...root.children].filter((child) => child.hasAttribute('data-variant')).slice(0, 64);
    if (!variants.length) return;
    initializedCarousels.add(root); root.setAttribute('role', 'group');
    for (const variant of variants) {
      variant.setAttribute('role', 'group');
      if (!variant.hasAttribute('aria-label')) variant.setAttribute('aria-label', variant.dataset.variant);
    }
    let index = 0;
    let picker, summary, count, status;
    const choices = [];
    function choose(next, announce = true) {
      index = (next + variants.length) % variants.length;
      variants.forEach((variant, position) => { variant.hidden = position !== index; });
      root.dataset.activeVariant = variants[index].dataset.variant;
      choices.forEach((choice, position) => choice.setAttribute('aria-current', String(position === index)));
      if (picker) {
        summary.textContent = variants[index].dataset.variant;
        count.textContent = (index + 1) + ' / ' + variants.length;
        if (announce) status.textContent = labels.variant + ': ' + variants[index].dataset.variant + ', ' + count.textContent;
        picker.open = false;
      }
      updateTweakVisibility(); scheduleMeasure();
    }
    if (variants.length > 1) {
      const controls = element('div', 'viz-carousel-controls');
      const previous = button('‹'); previous.dataset.carouselPrevious = ''; previous.setAttribute('aria-label', text(root.dataset.previousLabel, labels.previous));
      const next = button('›'); next.dataset.carouselNext = ''; next.setAttribute('aria-label', text(root.dataset.nextLabel, labels.next));
      picker = element('details', 'viz-carousel-picker');
      summary = element('summary'); summary.setAttribute('aria-label', labels.variant);
      const options = element('div', 'viz-carousel-options');
      variants.forEach((variant, position) => {
        const choice = button(variant.dataset.variant); choice.dataset.carouselChoice = String(position);
        choice.addEventListener('click', () => { choose(position); summary.focus(); });
        choice.addEventListener('keydown', (event) => {
          let target = position;
          if (event.key === 'ArrowDown') target = (position + 1) % variants.length;
          else if (event.key === 'ArrowUp') target = (position + variants.length - 1) % variants.length;
          else if (event.key === 'Home') target = 0;
          else if (event.key === 'End') target = variants.length - 1;
          else if (event.key === 'Escape') { event.preventDefault(); picker.open = false; summary.focus(); return; }
          else return;
          event.preventDefault(); choices[target].focus();
        });
        choice.addEventListener('pointerenter', (event) => { if (event.pointerType !== 'touch' && event.buttons === 1) choice.focus(); });
        choice.addEventListener('pointerup', (event) => { if (event.pointerType !== 'touch' && event.button === 0) { choose(position); summary.focus(); } });
        choices.push(choice); options.append(choice);
      });
      summary.addEventListener('keydown', (event) => {
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
          event.preventDefault(); picker.open = true; choices[event.key === 'End' || event.key === 'ArrowUp' ? choices.length - 1 : 0].focus();
        } else if (event.key === 'Escape') picker.open = false;
      });
      picker.addEventListener('focusout', (event) => { if (event.relatedTarget && !picker.contains(event.relatedTarget)) picker.open = false; });
      picker.append(summary, options);
      count = element('span', 'viz-carousel-count'); count.setAttribute('aria-hidden', 'true');
      status = element('span', 'sr-only'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
      previous.addEventListener('click', () => choose(index - 1)); next.addEventListener('click', () => choose(index + 1));
      controls.append(previous, picker, count, next, status); root.append(controls);
      root.style.setProperty('--viz-carousel-picker-height', Math.min(320, variants.length * 40 + 12) + 'px');
    }
    choose(0, false);
  }
  document.addEventListener('pointerdown', (event) => {
    for (const picker of document.querySelectorAll('.viz-carousel-picker[open]')) if (!picker.contains(event.target)) picker.open = false;
  });
  function scan() {
    for (const root of document.querySelectorAll('.nav[role="tablist"]')) {
      if (initializedTabs.has(root)) continue;
      initializedTabs.add(root);
      const all = tabs(root).filter(enabled);
      const selected = all.find((tab) => tab.getAttribute('aria-selected') === 'true') || all.find((tab) => tab.classList.contains('active')) || all[0];
      if (selected) selectTab(root, selected, false);
    }
    for (const root of document.querySelectorAll('.viz-carousel')) if (!initializedCarousels.has(root)) carousel(root);
    if (tweakRoot && !tweakRoot.isConnected) ensureTweakRoot();
    updateTweakVisibility();
  }

  let tooltip, tooltipTarget, tooltipTimer, tooltipObserver, lastClosed = 0, pointerType = 'keyboard', pinned = false;
  function tooltipTrigger(event) {
    return event.composedPath().find((node) => node instanceof Element && node.hasAttribute('data-tooltip'));
  }
  function hideTooltip() {
    clearTimeout(tooltipTimer);
    tooltipObserver?.disconnect();
    if (tooltipTarget && tooltip) {
      const descriptions = (tooltipTarget.getAttribute('aria-describedby') || '').split(/\s+/).filter((id) => id && id !== tooltip.id);
      if (descriptions.length) tooltipTarget.setAttribute('aria-describedby', descriptions.join(' '));
      else tooltipTarget.removeAttribute('aria-describedby');
    }
    if (tooltip) tooltip.hidden = true;
    tooltipTarget = null; pinned = false; lastClosed = Date.now();
  }
  function positionTooltip() {
    if (!tooltipTarget?.isConnected || !tooltip) { hideTooltip(); return; }
    const bounds = tooltipTarget.getBoundingClientRect();
    const box = tooltip.getBoundingClientRect();
    const width = document.documentElement.clientWidth || window.innerWidth;
    const height = window.innerHeight;
    let placement = tooltipTarget.dataset.tooltipPlacement;
    if (!['top', 'right', 'bottom', 'left'].includes(placement)) placement = 'top';
    if (placement === 'top' && bounds.top < box.height + 10) placement = 'bottom';
    else if (placement === 'bottom' && height - bounds.bottom < box.height + 10) placement = 'top';
    else if (placement === 'left' && bounds.left < box.width + 10) placement = 'right';
    else if (placement === 'right' && width - bounds.right < box.width + 10) placement = 'left';
    let x = bounds.left + (bounds.width - box.width) / 2;
    let y = placement === 'bottom' ? bounds.bottom + 5 : bounds.top - box.height - 5;
    if (placement === 'left' || placement === 'right') {
      x = placement === 'right' ? bounds.right + 5 : bounds.left - box.width - 5;
      y = bounds.top + (bounds.height - box.height) / 2;
    }
    tooltip.style.left = Math.max(5, Math.min(x, width - box.width - 5)) + 'px';
    tooltip.style.top = Math.max(5, Math.min(y, height - box.height - 5)) + 'px';
    tooltip.dataset.placement = placement;
  }
  function showTooltip(target, pin = false) {
    const content = target?.getAttribute('data-tooltip')?.trim().slice(0, 2048);
    if (!target?.isConnected || !content) return;
    hideTooltip();
    if (!tooltip) {
      tooltip = element('div', 'tooltip');
      tooltip.id = 'th-tooltip-' + generation;
      while (document.getElementById(tooltip.id)) tooltip.id += '-1';
      tooltip.setAttribute('role', 'tooltip');
    }
    // aria-describedby разрешается внутри дерева элемента. Подсказка и её стили
    // для открытого shadow root должны находиться в том же дереве.
    const root = target.getRootNode();
    const inShadow = root instanceof ShadowRoot;
    if (inShadow) {
      tooltip.style.cssText = 'position:fixed;z-index:2147483646;box-sizing:border-box;max-width:min(320px,calc(100vw - 10px));max-height:calc(100vh - 10px);overflow:hidden;padding:7px 10px;border:1px solid var(--border);border-radius:7px;background:var(--popover);color:var(--popover-foreground);font:12px/1.4 system-ui,sans-serif;box-shadow:0 4px 16px #0003;pointer-events:none;white-space:pre-wrap;overflow-wrap:anywhere';
      root.append(tooltip);
      tooltipObserver = new MutationObserver(() => { if (!tooltipTarget?.isConnected) hideTooltip(); });
      tooltipObserver.observe(root, { childList: true, subtree: true });
    } else { tooltip.style.cssText = ''; document.body.append(tooltip); }
    tooltipTarget = target; pinned = pin; tooltip.textContent = content; tooltip.hidden = false;
    const descriptions = (target.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean);
    descriptions.push(tooltip.id); target.setAttribute('aria-describedby', descriptions.join(' '));
    positionTooltip();
  }
  document.addEventListener('pointerover', (event) => {
    const target = tooltipTrigger(event);
    if (!target || event.pointerType === 'touch' || pinned || target === tooltipTarget || target.contains(event.relatedTarget)) return;
    clearTimeout(tooltipTimer);
    tooltipTimer = setTimeout(() => showTooltip(target), Date.now() - lastClosed < 300 ? 0 : 700);
  });
  document.addEventListener('pointerout', (event) => {
    const target = tooltipTrigger(event);
    if (target && !target.contains(event.relatedTarget) && !pinned && document.activeElement !== target) hideTooltip();
  });
  document.addEventListener('pointerdown', (event) => {
    pointerType = event.pointerType || 'mouse';
    if (pinned && tooltipTrigger(event) !== tooltipTarget) hideTooltip();
  });
  document.addEventListener('click', (event) => {
    if (pointerType !== 'touch') return;
    const target = tooltipTrigger(event);
    if (!target) return;
    if (tooltipTarget === target && pinned) hideTooltip(); else showTooltip(target, true);
  });
  document.addEventListener('focusin', (event) => {
    const target = tooltipTrigger(event);
    if (target && (pointerType === 'keyboard' || target.matches(':focus-visible'))) showTooltip(target);
  });
  document.addEventListener('focusout', (event) => { if (tooltipTarget && !tooltipTarget.contains(event.relatedTarget) && !pinned) hideTooltip(); });
  document.addEventListener('keydown', (event) => {
    pointerType = 'keyboard';
    if (event.key === 'Escape') hideTooltip();
  });
  document.addEventListener('contextmenu', hideTooltip);
  window.addEventListener('blur', hideTooltip);
  window.addEventListener('scroll', () => { if (tooltipTarget) positionTooltip(); }, true);
  window.addEventListener('resize', () => { if (tooltipTarget) positionTooltip(); scheduleMeasure(); });

  let measureTimer;
  let lastHeight = -1;
  let ready = false;
  let observer;
  let resizeObserver;
  function measure() {
    measureTimer = undefined;
    if (!document.body || stopped) return;
    const height = Math.max(1, Math.min(6000, Math.ceil(document.body.getBoundingClientRect().height)));
    if (height !== lastHeight) { lastHeight = height; send('size', { height }); }
  }
  function scheduleMeasure() {
    if (measureTimer === undefined) measureTimer = setTimeout(measure, 30);
  }
  function initialize() {
    if (ready) return;
    ready = true;
    scan();
    // Скрытый iframe может не получить rAF: первый замер выполняем синхронно.
    measure();
    observer = new MutationObserver(() => {
      scan();
      if (tooltipTarget && !tooltipTarget.isConnected) hideTooltip();
      scheduleMeasure();
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden', 'data-variant'] });
    if (typeof ResizeObserver === 'function') { resizeObserver = new ResizeObserver(scheduleMeasure); resizeObserver.observe(document.body); }
    if (window.lucide?.createIcons) window.lucide.createIcons({ attrs: { width: 16, height: 16 } });
    else {
      const icons = document.createElement('script'); icons.src = 'https://unpkg.com/lucide@1.17.0/dist/umd/lucide.js';
      icons.onload = () => { window.lucide?.createIcons({ attrs: { width: 16, height: 16 } }); scheduleMeasure(); };
      document.body.append(icons);
    }
    document.fonts?.ready.then(scheduleMeasure);
    scheduleMeasure();
  }
  document.addEventListener('DOMContentLoaded', initialize, { once: true });
  if (document.readyState !== 'loading') initialize();
  window.addEventListener('load', scheduleMeasure);
  window.addEventListener('pagehide', () => {
    stopped = true; observer?.disconnect(); resizeObserver?.disconnect(); clearTimeout(measureTimer); hideTooltip();
    window.removeEventListener('message', hostMessage);
    for (const complete of [...pending.values()]) complete(failure('unavailable', 'Visualization is closed'));
  }, { once: true });
})();
