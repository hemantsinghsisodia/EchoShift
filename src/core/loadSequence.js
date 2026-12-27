/**
 * The order of the load: the files, then the shader programs, then one drawn frame, and only then the game. Everything
 * it works on is handed in, so the order can be tested without a GPU.
 */

/** The bar's share for each job: the files by their rough size in kB (half of it together), the shaders, the first frame. */
export const LOAD_WEIGHTS = { kit: 1470, echo: 390, hunter: 290, surfaces: 350, light: 130, shaders: 2370, frame: 260 };
/** The jobs of LOAD_WEIGHTS that are files. */
export const FILE_JOBS = ['kit', 'echo', 'hunter', 'surfaces', 'light'];
/** With nothing heard from any file for this long, the game starts without the missing ones (ms). */
export const STALL_MS = 20000;
const POLL_MS = 500;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Resolves once the page has had the chance to paint what was just changed, so that the bar is up to date before a step
 * that holds the thread. Raced with a timer: a background tab gets no animation frames.
 */
export function nextPaint() {
  return new Promise((resolve) => {
    let waiting = true;
    const go = () => {
      if (!waiting) return;
      waiting = false;
      resolve();
    };
    globalThis.requestAnimationFrame?.(() => setTimeout(go, 0));
    setTimeout(go, 100);
  });
}

/** Waits for `all` to settle. Gives up, returning false, once `progress` has had no report for `stallMs`. */
export async function untilStalled(all, progress, { stallMs = STALL_MS, now = () => performance.now(), wait = sleep } = {}) {
  let settled = false;
  const finished = Promise.resolve(all).then(
    () => (settled = true),
    (error) => {
      console.error(error);
      settled = true;
    },
  );
  let heard = progress.beats;
  let since = now();
  while (!settled) {
    await Promise.race([finished, wait(POLL_MS)]);
    if (progress.beats !== heard) {
      heard = progress.beats;
      since = now();
    } else if (!settled && now() - since >= stallMs) {
      return false;
    }
  }
  return true;
}

/**
 * Runs the load. `files` settles when every file has arrived and been applied; `compile(report)` builds the shader
 * programs, reporting 0..1; `draw` draws the first frame; `start` starts the game. `stage` is told when the files are
 * over and the graphics begin. Nothing here may stop the game from starting: a failed step is logged and the next runs.
 */
export async function loadSequence({ files, progress, compile, draw, start, stage, paint = nextPaint, ...timing }) {
  if (!(await untilStalled(files, progress, timing))) {
    console.warn('[load] no more data is arriving: starting without the missing files');
  }
  for (const name of FILE_JOBS) progress.done(name);
  stage?.('graphics');
  await paint();
  try {
    await compile((fraction) => progress.set('shaders', fraction));
  } catch (error) {
    console.error(error);
  }
  progress.done('shaders');
  await paint();
  try {
    draw();
  } catch (error) {
    console.error(error);
  }
  progress.done('frame');
  await paint();
  start();
}
