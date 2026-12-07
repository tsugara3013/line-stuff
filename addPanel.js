module.exports = function renderAddPanel(label, content) {
  const escapedLabel = label.replaceAll('&', '&amp;').replaceAll('<', '&lt;');
  return '<details class="add-panel"><summary><span class="add-panel-icon" aria-hidden="true"></span>' +
    escapedLabel + '</summary>' + content + '</details>';
};
