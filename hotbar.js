(() => {
  const bar = document.querySelector('.hotbar');
  const internalLinks = document.getElementById('hotbar-internal');
  const externalLinks = document.getElementById('hotbar-external');
  const customize = document.getElementById('hotbar-customize');
  const dialog = document.getElementById('hotbar-settings');
  const internalOptions = document.getElementById('hotbar-internal-options');
  const externalOptions = document.getElementById('hotbar-external-options');
  const save = document.getElementById('hotbar-save');
  const status = document.getElementById('hotbar-status');
  const key = 'metacargo.hotbar.' + bar.dataset.preferenceScope;
  const available = new Map(Array.from(bar.querySelectorAll('.hotbar-links a'), link => [
    link.target === '_blank' ? link.href : link.pathname, link
  ]));
  const defaults = () => Array.from(available.keys(), path => ({ path, visible: true }));
  let settings = defaults();
  let draft;

  try {
    const saved = JSON.parse(localStorage.getItem(key));
    if (Array.isArray(saved)) {
      const seen = new Set();
      const choices = saved.filter(item => {
        if (!available.has(item?.path) || typeof item.visible !== 'boolean' || seen.has(item.path)) return false;
        seen.add(item.path);
        return true;
      });
      const merged = choices.concat(defaults().filter(item => !seen.has(item.path)));
      if (merged.some(item => item.visible)) settings = merged;
    }
  } catch {}

  function renderBar() {
    internalLinks.replaceChildren();
    externalLinks.replaceChildren();
    const current = location.pathname;
    for (const { path, visible } of settings) {
      if (!visible) continue;
      const link = available.get(path);
      if (link.target !== '_blank') {
        if (current === path) link.setAttribute('aria-current', 'page');
        else if (current.startsWith(path + '/')) link.setAttribute('aria-current', 'location');
        internalLinks.append(link);
      } else {
        externalLinks.append(link);
      }
    }
  }

  function updateSave() {
    save.disabled = !draft.some(item => item.visible);
    status.textContent = save.disabled ? 'Keep at least one shortcut.' : '';
  }

  function renderOptions(options, items) {
    options.replaceChildren();
    items.forEach((item, index) => {
      const row = document.createElement('li');
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = item.visible;
      input.onchange = () => { item.visible = input.checked; updateSave(); };
      const title = available.get(item.path).textContent;
      label.append(input, title);
      row.append(label);
      for (const direction of [-1, 1]) {
        const next = index + direction;
        const move = document.createElement('button');
        move.type = 'button';
        move.textContent = direction < 0 ? '\u2191' : '\u2193';
        move.setAttribute('aria-label', 'Move ' + title + (direction < 0 ? ' up' : ' down'));
        move.disabled = next < 0 || next >= items.length;
        move.onclick = () => {
          const fromIndex = draft.indexOf(item);
          const toIndex = draft.indexOf(items[next]);
          [draft[fromIndex], draft[toIndex]] = [draft[toIndex], draft[fromIndex]];
          renderEditor();
          const moved = options.children[next];
          const sameDirection = moved.querySelectorAll('button')[direction < 0 ? 0 : 1];
          (sameDirection.disabled ? moved.querySelector('input') : sameDirection).focus();
        };
        row.append(move);
      }
      options.append(row);
    });
  }

  function renderEditor() {
    const external = item => available.get(item.path).target === '_blank';
    renderOptions(internalOptions, draft.filter(item => !external(item)));
    renderOptions(externalOptions, draft.filter(external));
    externalOptions.parentElement.hidden = !externalOptions.childElementCount;
    updateSave();
  }

  document.body.classList.add('has-hotbar');
  renderBar();
  customize.hidden = available.size < 2;
  customize.onclick = () => {
    draft = settings.map(item => ({ ...item }));
    renderEditor();
    dialog.showModal();
  };
  document.getElementById('hotbar-reset').onclick = () => { draft = defaults(); renderEditor(); };
  save.onclick = () => {
    settings = draft;
    renderBar();
    try { localStorage.setItem(key, JSON.stringify(settings)); } catch {}
    dialog.close();
  };
})();
