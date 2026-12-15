// Present each existing video select as a table while retaining its change handlers.
function videoFilenameFields(name) {
  // Older recordings may have no number and may put the comment after the dimensions.
  const match = name.match(/^(?:(\d+)_)?(.*?)?(\d{4}-\d{2}-\d{2})_(\d{2}-\d{2}-\d{2})_to_(\d{4}-\d{2}-\d{2})_(\d{2}-\d{2}-\d{2})_(\d+h\d+m\d+s)_(\d+x\d+)(?:_(.*?))?\.[^.]+$/i);
  if (!match) return ['—', name, '—', '—', '—', '—', '—'];
  const time = value => value.replace(/-/g, ':');
  const prefix = (match[2] || '').replace(/_$/, '');
  const suffix = match[9] && !/^\d+$/.test(match[9]) ? match[9] : '';
  return [match[1] || '—', [prefix, suffix].filter(Boolean).join(' ') || '—', match[3], time(match[4]), (match[5] === match[3] ? '' : match[5] + ' ') + time(match[6]), match[7], match[8].replace(/x/i, ' × ')];
}
for (const id of ['libraryFile', 'extractFile', 'editFile', 'videoTrackFile', 'segmentFile', 'processFile', 'zstackFile']) {
  const select = document.getElementById(id);
  const picker = document.createElement('div'); picker.className = 'video-picker';
  const toggle = document.createElement('button'); toggle.type = 'button'; toggle.className = 'input video-picker-toggle'; toggle.setAttribute('aria-expanded', 'false');
  const panel = document.createElement('div'); panel.className = 'video-picker-panel'; panel.hidden = true;
  const table = document.createElement('table');
  const columns = document.createElement('colgroup');
  for (const width of ['8%', '23%', '15%', '13%', '13%', '14%', '14%']) { const col = document.createElement('col'); col.style.width = width; columns.append(col); }
  table.append(columns);
  const head = table.createTHead().insertRow();
  for (const title of ['Number', 'Comment', 'Date', 'Start time', 'End time', 'Duration', 'Resolution']) { const th = document.createElement('th'); th.scope = 'col'; th.textContent = title; head.append(th); }
  const body = table.createTBody(); panel.append(table); select.before(picker); picker.append(toggle, panel, select);
  select.classList.add('video-picker-native'); select.tabIndex = -1; select.setAttribute('aria-hidden', 'true');
  function close() { panel.hidden = true; toggle.setAttribute('aria-expanded', 'false'); }
  function render() {
    toggle.disabled = select.disabled;
    toggle.replaceChildren();
    if (select.value) {
      const fields = document.createElement('span'); fields.className = 'video-picker-selected-fields';
      for (const value of videoFilenameFields(select.value)) { const cell = document.createElement('span'); cell.textContent = value; fields.append(cell); }
      toggle.append(fields);
      toggle.setAttribute('aria-label', 'Selected video: ' + select.value);
    } else {
      toggle.textContent = select.selectedOptions[0]?.textContent || 'Select a video';
      toggle.removeAttribute('aria-label');
    }
    toggle.title = select.value;
    body.replaceChildren();
    const options = Array.from(select.options).filter(option => option.value);
    options.sort((a, b) => {
      const aNumber = videoFilenameFields(a.value)[0], bNumber = videoFilenameFields(b.value)[0];
      if (aNumber === '—' || bNumber === '—') {
        if (aNumber !== bNumber) return aNumber === '—' ? 1 : -1;
      } else {
        const comparison = aNumber.replace(/^0+/, '').length - bNumber.replace(/^0+/, '').length || aNumber.replace(/^0+/, '').localeCompare(bNumber.replace(/^0+/, ''));
        if (comparison) return comparison;
      }
      return a.value.localeCompare(b.value, undefined, {numeric:true, sensitivity:'base'});
    });
    for (const option of options) {
      const row = body.insertRow(); row.className = 'video-picker-row';
      const fields = videoFilenameFields(option.value);
      fields.forEach((field, index) => {
        const cell = row.insertCell();
        if (index === 0) {
          const button = document.createElement('button'); button.type = 'button'; button.className = 'video-picker-row-button';
          button.setAttribute('aria-label', option.value); button.setAttribute('aria-pressed', String(option.value === select.value));
          button.onclick = () => { select.value = option.value; select.dispatchEvent(new Event('change', {bubbles:true})); render(); close(); toggle.focus(); };
          cell.append(button);
        }
        const text = document.createElement('span'); text.textContent = field; cell.append(text);
      });
      row.title = option.value;
      if (option.value === select.value) row.classList.add('selected');
    }
    if (select.disabled) close();
  }
  toggle.onclick = () => { panel.hidden = !panel.hidden; toggle.setAttribute('aria-expanded', String(!panel.hidden)); };
  picker.addEventListener('keydown', event => { if (event.key === 'Escape' && !panel.hidden) { close(); toggle.focus(); } });
  document.addEventListener('click', event => { if (!picker.contains(event.target)) close(); });
  select.addEventListener('change', render);
  new MutationObserver(render).observe(select, {childList:true, subtree:true, attributes:true});
  render();
}
