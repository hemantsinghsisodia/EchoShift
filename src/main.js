import './styles/main.css';
import { markTouchDevice } from './core/device.js';
import { Game } from './core/Game.js';
import { nextPaint } from './core/loadSequence.js';
import { attachDebugHooks } from './debug/DebugHooks.js';
import { loadingScreen } from './ui/LoadingScreen.js';

async function boot() {
  markTouchDevice();
  const loading = loadingScreen(document.getElementById('loading'));
  // Building the lab holds the thread: the loading screen goes up first.
  await nextPaint();
  let game = null;
  try {
    game = new Game(document.getElementById('app'));
    await game.load((value, stage) => loading.update(value, stage));
    if (import.meta.env.DEV || new URLSearchParams(location.search).has('debug')) attachDebugHooks(game);
    loading.hide();
  } catch (err) {
    console.error(err);
    loading.fail(`${game ? 'LOAD FAILED' : 'WEBGL UNAVAILABLE'} // ${err?.message ?? 'UNKNOWN ERROR'}`);
  }
}

boot();
