const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

// Kleiner DOM-Ersatz: genug für die Passwortseite von aven.js, nicht mehr.
class FakeText {
  constructor(text) { this.nodeType = 3; this.data = String(text); }
  get textContent() { return this.data; }
}

class FakeElement {
  constructor(tag) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.attributes = {};
    this.listeners = {};
    this.className = '';
    this.style = {};
    this.dataset = {};
    this.value = '';
    const classes = new Set();
    this.classList = {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, on = !classes.has(c)) => (on ? classes.add(c) : classes.delete(c)),
      contains: (c) => classes.has(c),
    };
  }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  dispatchEvent(event) { for (const fn of this.listeners[event.type] || []) fn(event); }
  click() { this.dispatchEvent({ type: 'click' }); }
  append(...nodes) { for (const n of nodes) if (n != null) this.children.push(n.nodeType ? n : new FakeText(n)); }
  replaceChildren(...nodes) { this.children = []; this.append(...nodes); }
  remove() {}
  querySelectorAll() { return []; }
  get textContent() { return this.children.map((c) => c.textContent).join(''); }
  set textContent(value) { this.children = [new FakeText(value)]; }
}

const all = (el) => [el, ...(el.children || []).flatMap(all)];

// Lädt aven.js wie im Fenster, mit einer Tresor-Attrappe und Timern, die der Test selbst auslöst.
function loadPasswordsPage(items, passwords) {
  const main = new FakeElement('main');
  const timers = new Map();
  let nextTimer = 1;
  const api = {
    invoke: async (name, payload) => {
      if (name === 'vault:status') return { exists: true, unlocked: true, autoLockMinutes: 5 };
      if (name === 'vault:list') return items;
      if (name === 'vault:get') return { ...items.find((i) => i.id === payload), password: passwords[payload], history: [] };
      return {};
    },
  };
  const context = vm.createContext({
    window: { avenPages: api, addEventListener() {} },
    document: {
      getElementById: () => main,
      createElement: (tag) => new FakeElement(tag),
      createTextNode: (text) => new FakeText(text),
      querySelectorAll: () => [],
      body: new FakeElement('body'),
    },
    location: { hash: '#passwords' },
    setTimeout: (fn) => { const id = nextTimer++; timers.set(id, fn); return id; },
    clearTimeout: (id) => { timers.delete(id); },
    setInterval: () => 0,
    clearInterval: () => {},
    URL,
  });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', 'src', 'pages', 'aven.js'), 'utf8'), context);
  const runAllTimers = () => { for (const [id, fn] of [...timers]) { timers.delete(id); fn(); } };
  return { main, runAllTimers };
}

const settle = async () => { for (let i = 0; i < 20; i += 1) await new Promise((r) => setImmediate(r)); };

test('Tresor: zwei Passwörter kurz nacheinander angezeigt, beide werden wieder verborgen', async () => {
  const items = [
    { id: 'a', title: 'Konto A', username: 'alice', url: 'https://a.example' },
    { id: 'b', title: 'Konto B', username: 'bob', url: 'https://b.example' },
  ];
  const { main, runAllTimers } = loadPasswordsPage(items, { a: 'geheim-A', b: 'geheim-B' });
  await settle();

  const metas = () => all(main).filter((el) => el.className === 'meta').map((el) => el.textContent);
  const show = all(main).filter((el) => el.tagName === 'BUTTON' && el.textContent === 'Anzeigen');
  assert.strictEqual(show.length, 2, 'beide Einträge sind sichtbar');
  assert.deepStrictEqual(metas(), ['alice · https://a.example', 'bob · https://b.example']);

  show[0].click();
  await settle();
  show[1].click(); // innerhalb von 10 Sekunden
  await settle();
  assert.deepStrictEqual(metas(), ['geheim-A', 'geheim-B']);

  runAllTimers(); // die 10 Sekunden sind um
  assert.deepStrictEqual(metas(), ['alice · https://a.example', 'bob · https://b.example'], 'kein Passwort bleibt stehen');
});

test('Tresor: zweimal „Anzeigen“ beim selben Eintrag, danach wieder verborgen', async () => {
  const items = [{ id: 'a', title: 'Konto A', username: 'alice', url: '' }];
  const { main, runAllTimers } = loadPasswordsPage(items, { a: 'geheim-A' });
  await settle();
  const show = all(main).find((el) => el.tagName === 'BUTTON' && el.textContent === 'Anzeigen');
  const meta = all(main).find((el) => el.className === 'meta');

  show.click();
  await settle();
  show.click();
  await settle();
  assert.strictEqual(meta.textContent, 'geheim-A');
  runAllTimers();
  assert.strictEqual(meta.textContent, 'alice');
});
