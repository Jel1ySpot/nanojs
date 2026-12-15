document.querySelectorAll<HTMLElement>('.chart').forEach(chart => {
  const buttons = chart.querySelectorAll<HTMLButtonElement>('.toggle button');
  buttons.forEach(button => {
    button.onclick = () => {
      buttons.forEach(item => {
        const key = item.dataset.test;
        if (!key) return;
        const editor = document.querySelector<HTMLElement>(`[data-example="${key}"]`);
        if (editor) editor.hidden = button !== item;
        item.setAttribute('aria-pressed', String(button === item));
        const panel = chart.querySelector<HTMLElement>(`[data-panel="${key}"]`);
        if (panel) panel.hidden = button !== item;
      });
    };
  });
});
