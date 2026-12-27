/** What the line under the bar says, for each stage of the load. */
const STAGES = { files: 'DOWNLOADING THE LAB', graphics: 'PREPARING GRAPHICS' };

/** The boot screen's bar and status line. Its markup is in index.html, so that it shows before any script runs. */
export function loadingScreen(el) {
  const find = (selector) => el.querySelector(selector);
  const bar = find('[role="progressbar"]');
  const fill = find('.loading-fill');
  const percent = find('.loading-percent');
  const status = find('.loading-status');
  return {
    /** `value` 0..1 and the stage it is in. */
    update(value, stage) {
      // Rounded down: 100 only once it is all done.
      const shown = Math.floor(value * 100 + 1e-6);
      fill.style.transform = `scaleX(${value})`;
      bar.setAttribute('aria-valuenow', String(shown));
      percent.textContent = `${shown}%`;
      const text = STAGES[stage] ?? STAGES.files;
      if (status.textContent !== text) status.textContent = text;
    },
    /** The game cannot start: say why, and take the bar away. */
    fail(message) {
      find('.loading-text').textContent = message;
      for (const part of [find('.loading-progress'), status, find('.loading-note')]) part.classList.add('hidden');
    },
    hide() {
      el.classList.add('hidden');
    },
  };
}
