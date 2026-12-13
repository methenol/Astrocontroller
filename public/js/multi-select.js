/**
 * <multi-select>: a dropdown of checkboxes standing in for a <select> where several options can be
 * chosen (the catalog filters). Its value is the chosen keys, comma-separated ('' = none chosen,
 * which the filters read as "all"). Checking a box fires the usual bubbling input/change events,
 * so a form's listeners treat it like any other field.
 *
 *   <multi-select id="db-catalog" placeholder="all catalogs" noun="catalogs" aria-label="Catalog"></multi-select>
 *   el.setOptions([[key, label, note], …]); el.value = 'messier,caldwell';
 */
import { esc } from './dom.js';

class MultiSelect extends HTMLElement {
  #options = []; // [key, label, note]
  #chosen = new Set();
  #built = false;

  connectedCallback() {
    if (this.#built) return;
    this.#built = true;
    this.innerHTML = `<details><summary><span class="ms-text"></span></summary><div class="ms-menu" role="group"></div></details>`;
    this.details = this.querySelector('details');
    this.menu = this.querySelector('.ms-menu');
    this.details.querySelector('summary').setAttribute('aria-label', this.getAttribute('aria-label') ?? '');
    // on input (it comes before change): the form's listeners read the new value
    this.menu.addEventListener('input', (e) => {
      const box = e.target.closest('input[type=checkbox]');
      if (!box) return;
      if (box.dataset.all !== undefined) this.#chosen.clear();
      else if (box.checked) this.#chosen.add(box.value);
      else this.#chosen.delete(box.value);
      this.#sync();
    });
    // the menu opens to the left when it would run off the right edge (a phone's right-hand column)
    this.details.addEventListener('toggle', () => {
      if (!this.details.open) return;
      this.menu.classList.remove('ms-left');
      if (this.menu.getBoundingClientRect().right > document.documentElement.clientWidth - 4) this.menu.classList.add('ms-left');
    });
    // a click elsewhere, or Escape, closes the menu
    document.addEventListener('click', (e) => {
      if (this.details.open && !this.contains(e.target)) this.details.open = false;
    });
    this.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this.details.open) {
        this.details.open = false;
        this.details.querySelector('summary').focus();
      }
    });
    this.#render();
  }

  /** The choices: [key, label, note?]; what was chosen and is still offered stays chosen. */
  setOptions(options) {
    this.#options = options.map(([k, label, note]) => [String(k), String(label), note == null ? '' : String(note)]);
    this.#render();
  }

  /** Comma-separated keys; before the options are known, what was set is kept as it is. */
  get value() {
    const keys = [...this.#chosen];
    return (this.#options.length ? keys.filter((k) => this.#options.some(([o]) => o === k)) : keys).join(',');
  }
  set value(v) {
    const list = Array.isArray(v) ? v : String(v ?? '').split(',');
    this.#chosen = new Set(list.map((k) => String(k).trim()).filter(Boolean));
    this.#render();
  }

  get type() {
    return 'multi-select';
  }

  #summary() {
    const picked = this.#options.filter(([k]) => this.#chosen.has(k));
    if (!picked.length) return this.getAttribute('placeholder') ?? 'all';
    if (picked.length <= 2) return picked.map(([, l]) => l).join(', ');
    return `${picked.length} ${this.getAttribute('noun') ?? 'chosen'}`;
  }

  #render() {
    if (!this.#built) return;
    const all = this.getAttribute('placeholder') ?? 'all';
    this.menu.innerHTML =
      `<label class="ms-all"><input type="checkbox" data-all ${this.#chosen.size ? '' : 'checked'}> ${esc(all)}</label>` +
      this.#options.map(([k, l, n]) => `<label><input type="checkbox" value="${esc(k)}" ${this.#chosen.has(k) ? 'checked' : ''}> <span>${esc(l)}</span>${n ? ` <small class="muted">${esc(n)}</small>` : ''}</label>`).join('');
    this.#label();
  }

  #label() {
    const s = this.details.querySelector('summary');
    s.querySelector('.ms-text').textContent = this.#summary();
    s.title = this.#options.filter(([k]) => this.#chosen.has(k)).map(([, l]) => l).join(', ');
  }

  /** After a click: the "all" box follows the rest, and the form hears of it. */
  #sync() {
    this.menu.querySelector('[data-all]').checked = !this.#chosen.size;
    for (const b of this.menu.querySelectorAll('input[value]')) b.checked = this.#chosen.has(b.value);
    this.#label();
  }
}

if (!customElements.get('multi-select')) customElements.define('multi-select', MultiSelect);
