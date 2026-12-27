import { EventBus } from './EventBus.js';
import { FixedLoop } from './FixedLoop.js';
import { Input } from './Input.js';
import { Simulation } from './Simulation.js';
import { Renderer } from '../render/Renderer.js';
import { SceneView } from '../render/SceneView.js';
import { EscapeLookUp } from '../render/EscapeLook.js';
import { skylightPlace } from '../render/Skylight.js';
import { AudioManager } from '../audio/AudioManager.js';
import { UI } from '../ui/UI.js';
import { TimelineEditor } from '../ui/TimelineEditor.js';
import { Tutorial } from '../ui/Tutorial.js';
import { loadSettings, saveSettings } from '../ui/Settings.js';
import { PLAYER, TICK_RATE } from './config.js';
import { isPortrait, isTouchDevice } from './device.js';
import { playerDeathNotice } from './playerDeathNotice.js';
import { TouchControls } from '../ui/TouchControls.js';
import { loadEchoModel } from '../render/EchoModel.js';
import { loadHunterModel } from '../render/HunterModel.js';
import { loadLabSurfaces } from '../render/LabSurfaces.js';
import { loadLabLight } from '../render/LabLight.js';
import { loadLabKit } from '../render/LabDecor.js';
import { finish, launch } from '../render/Warmup.js';
import { LoadProgress } from './LoadProgress.js';
import { LOAD_WEIGHTS, loadSequence } from './loadSequence.js';
import { gpuName, isWindows, readGpu } from './gpu.js';
import { AdaptiveQuality, renderScaleFor, resolveTier } from '../render/Quality.js';
import { FrameStats, formatPerf } from '../ui/PerfStats.js';

const LOCK_FALLBACK_MS = 450;
/** Seconds of load hitches (shader compiles, texture uploads) before adaptive quality starts measuring. */
const ADAPTIVE_GRACE_S = 5;
/** The FPS overlay text refreshes this often (seconds); frame times are still sampled every frame. */
const PERF_REFRESH_S = 0.25;

/**
 * Top-level game: owns the simulation, renderer, audio and UI, and runs the state machine
 * menu -> briefing -> playing <-> paused -> ended -> (play again) playing.
 * The constructor builds it and asks for the files; `load` waits for them and starts it.
 */
export class Game {
  constructor(container) {
    this.progress = new LoadProgress();
    for (const [name, weight] of Object.entries(LOAD_WEIGHTS)) this.progress.add(name, weight);
    const report = (name) => (fraction) => this.progress.set(name, fraction);
    // Asked for first, so that the downloads start as early as they can.
    const echo = loadEchoModel(report('echo'));
    const hunter = loadHunterModel(report('hunter'));
    this.settings = loadSettings();
    this.bus = new EventBus();
    this.sim = new Simulation({ bus: this.bus });
    this.graphicsSetting = this.settings.graphics;
    this.sharpnessSetting = this.settings.sharpness;
    this.tier = resolveTier(this.graphicsSetting, { touch: isTouchDevice() });
    /** The tier the page booted with: textures, materials and the shadow-light pool are fixed to it (see debug bench). */
    this.bootTier = this.tier;
    this.adaptive = new AdaptiveQuality(this.tier.name, {
      enabled: this.graphicsSetting === 'auto',
      startupGrace: ADAPTIVE_GRACE_S,
    });
    this.renderer = new Renderer(container, this.tier, {
      renderScale: renderScaleFor(this.sharpnessSetting, this.graphicsSetting, isTouchDevice()),
    });
    const quality = this.tier.legacy;
    this.view = new SceneView(this.sim, this.renderer, quality);
    /** Each file's arrival, applied to the view as it comes: load() waits for them all. */
    this.files = [
      this.loadFile('echo', echo),
      this.loadFile('hunter', hunter),
      this.loadFile('surfaces', loadLabSurfaces(quality, this.tier.anisotropy, report('surfaces')), (pack) => this.view.applySurfaces(pack)),
      this.loadFile('light', loadLabLight(this.sim.rooms, this.sim.corridors, { onProgress: report('light') }), (map) => this.view.applyLight(map)),
      this.loadFile('kit', loadLabKit(report('kit')), (gltf) => this.view.setDecor(gltf, quality)),
    ];
    this.audio = new AudioManager(this.settings);
    this.input = new Input(this.renderer.canvas, this.settings);
    this.ui = new UI(this.settings, {
      action: (a) => this.onAction(a),
      click: () => {
        this.audio.resume();
        this.audio.play('uiClick');
      },
      hover: () => this.audio.play('uiHover'),
      settingsChanged: (s) => {
        saveSettings(s);
        this.audio.applyVolumes();
        this.syncGraphics();
        this.syncPerf();
      },
    });
    this.tutorial = new Tutorial(this.ui, this.sim);
    this.loop = new FixedLoop({ step: () => this.step(), render: (a, dt) => this.render(a, dt) });
    this.state = 'menu';
    this.time = 0;
    this.escapeLook = new EscapeLookUp();
    this.autopilot = null;
    this.firstRun = true;
    this.showDebug = new URLSearchParams(location.search).has('debug');
    this.fps = { frames: 0, acc: 0, value: 0 };
    this.perf = { stats: new FrameStats(), acc: 0 };
    this.syncPerf();

    this.input.handlers.restart = () => this.restartRoom();
    this.input.handlers.lockChange = (locked) => this.onLockChange(locked);
    this.timelineEditor = new TimelineEditor(this.sim, {
      onClose: () => this.closeTimeline(),
      onPreview: (echo, cursorTick) => this.view.setTimelinePreview(echo, cursorTick),
    });
    this.input.handlers.keyDown = (code) => {
      if (code === 'F3') {
        this.toggleFps();
        return true;
      }
      if (this.state === 'editing') {
        this.timelineEditor.handleKey(code);
        return true;
      }
      if (code === 'KeyT' && this.state === 'playing') {
        this.openTimeline();
        return true;
      }
      if (code === 'KeyH' && this.state === 'playing') {
        this.ui.cycleGuide();
        return true;
      }
      return false;
    };
    this.touch = this.input.touch
      ? new TouchControls(this.input, {
        onPause: () => this.pause(),
        onEdit: () => this.openTimeline(),
        onHint: () => this.ui.cycleGuide(),
      })
      : null;
    this.pausedForPortrait = false;
    if (this.input.touch && typeof window.matchMedia === 'function') {
      this.portraitQuery = window.matchMedia('(orientation: portrait)');
      this.portraitQuery.addEventListener?.('change', () => this.syncOrientation());
      window.addEventListener('resize', () => this.syncOrientation());
    }
    this.renderer.canvas.addEventListener('click', () => {
      if (this.input.touch) return;
      if (this.state === 'playing' && !this.input.locked) this.input.requestLock();
    });
    this.bindSimEvents();
    this.ui.gpuTip(isWindows(), gpuName(readGpu(this.renderer.renderer.getContext())));
  }

  // ---------- loading ----------

  /** Applies one file when it arrives, however late. A failure leaves the game without that file, not without the rest. */
  loadFile(name, loading, apply) {
    return loading
      .then((file) => {
        if (file) apply?.(file);
      })
      .catch((error) => console.error(`[load] ${name}:`, error))
      .finally(() => this.progress.done(name));
  }

  /**
   * Gets everything ready behind the loading screen, then shows the menu and starts the loop: the files, their shader
   * programs (built side by side) and one drawn frame, so that the first frames on screen do not freeze the page.
   * `onProgress(value, stage)`: 0..1, and 'files' or 'graphics'. A missing file or a failed step does not reject.
   */
  load(onProgress) {
    const progress = this.progress;
    let stage = 'files';
    progress.onChange = (value) => onProgress?.(value, stage);
    progress.onChange(progress.value);
    return loadSequence({
      files: Promise.all(this.files),
      progress,
      stage: (next) => {
        stage = next;
        progress.onChange(progress.value);
      },
      compile: (report) => this.compileShaders(report),
      draw: () => this.drawFirstFrame(),
      start: () => {
        this.ui.show('menu');
        this.loop.start();
      },
    });
  }

  /** Hands every shader program to the driver and waits for them, while the loading screen keeps painting. */
  async compileShaders(report) {
    const renderer = this.renderer.renderer;
    const extras = [];
    try {
      this.view.adoptModels();
      extras.push(this.view.warmEcho());
    } catch (error) {
      console.error(error);
    }
    launch({ renderer, composer: this.renderer.post.composer, scene: this.view.scene, camera: this.view.camera, extras, masks: this.view.godRayMeshes });
    report(0.1);
    await finish(renderer, { onProgress: (done, total) => report(0.1 + 0.9 * (done / total)) });
  }

  /** Under the loading screen: the whole lab once (see drawEverything), then the menu's own first frame. */
  drawFirstFrame() {
    try {
      this.view.drawEverything();
    } catch (error) {
      console.error(error);
    }
    // No time passes: adaptive quality and the simulation's clock start with the loop.
    this.render(1, 0);
    this.syncPerf();
  }

  // ---------- state machine ----------

  onAction(action) {
    if (this.input.touch && ['play', 'begin', 'resume', 'again'].includes(action)) this.requestMobileDisplay();
    switch (action) {
      case 'play':
        this.ui.show('briefing');
        break;
      case 'begin':
        this.startGame(true);
        break;
      case 'resume':
        this.enterPlaying();
        break;
      case 'restart-room':
        this.restartRoom();
        this.enterPlaying();
        break;
      case 'quit':
        this.toMenu();
        break;
      case 'again':
        this.ui.fadeWhite(false);
        this.startGame(false);
        break;
    }
  }

  startGame(withTutorial) {
    this.audio.resume();
    this.audio.startMusic();
    this.sim.newGame();
    this.input.setLook(this.sim.player.yaw, 0);
    if (withTutorial && this.firstRun) this.tutorial.start();
    else this.tutorial.stop();
    this.firstRun = false;
    this.enterPlaying();
  }

  requestMobileDisplay() {
    const el = document.documentElement;
    const req = el.requestFullscreen || el.webkitRequestFullscreen;
    try { req?.call(el); } catch { /* fullscreen is optional */ }
    try { globalThis.screen?.orientation?.lock?.('landscape'); } catch { /* iOS ignores orientation lock */ }
  }

  syncOrientation() {
    if (!this.input.touch) return;
    const portrait = isPortrait();
    document.body.classList.toggle('portrait', portrait);
    if (portrait) {
      if (this.state === 'playing') {
        this.pausedForPortrait = true;
        this.loop.simulating = false;
      }
    } else if (this.pausedForPortrait) {
      this.pausedForPortrait = false;
      if (this.state === 'playing') this.loop.simulating = true;
    }
  }

  enterPlaying() {
    this.state = 'starting';
    this.ui.hideScreens();
    this.ui.showHUD(true);
    this.input.enabled = true;
    if (this.input.touch) {
      this.setPlaying();
      this.syncOrientation();
      return;
    }
    this.input.requestLock();
    clearTimeout(this.lockTimer);
    this.lockTimer = setTimeout(() => {
      if (this.state === 'starting') this.setPlaying();
    }, LOCK_FALLBACK_MS);
  }

  setPlaying() {
    this.state = 'playing';
    this.loop.simulating = true;
    this.input.enabled = true;
    this.ui.hideScreens();
    this.ui.showHUD(true);
  }

  pause() {
    this.state = 'paused';
    this.loop.simulating = false;
    this.input.enabled = false;
    this.ui.show('pause');
  }

  openTimeline() {
    const result = this.sim.openTimeline();
    if (!result.ok) {
      this.bus.emit('ability:blocked', { ability: 'timeline', reason: result.reason });
      return;
    }
    this.state = 'editing';
    this.loop.simulating = false;
    this.input.enabled = false;
    this.input.exitLock();
    this.timelineEditor.open(result.echo, result.remaining);
    this.bus.emit('timeline:open', { echo: result.echo });
  }

  closeTimeline() {
    if (this.state !== 'editing') return;
    this.view.clearTimelinePreview();
    this.enterPlaying();
  }

  toMenu() {
    this.input.exitLock();
    this.state = 'menu';
    this.loop.simulating = false;
    this.autopilot = null;
    this.tutorial.stop();
    this.sim.newGame();
    this.input.setLook(0, 0);
    this.ui.showHUD(false);
    this.ui.fadeWhite(false);
    this.ui.show('menu');
  }

  onLockChange(locked) {
    if (this.state === 'editing') return;
    if (locked) {
      if (this.state === 'starting' || this.state === 'paused') this.setPlaying();
    } else if (this.state === 'playing' && !this.autopilot) {
      this.pause();
    }
  }

  restartRoom() {
    if (this.state !== 'playing' && this.state !== 'paused') return;
    this.sim.restartRoom();
  }

  // ---------- loop ----------

  step() {
    let input;
    if (this.autopilot) {
      input = this.autopilot.next();
      this.input.setLook(input.yaw, input.pitch);
      if (this.autopilot.done) {
        if (this.autopilot.error) console.warn(this.autopilot.error.message);
        this.autopilot = null;
      }
    } else {
      input = this.input.snapshot();
    }
    this.sim.step(input);
  }

  render(alpha, dt) {
    this.time += dt;
    const menu = this.state === 'menu';
    const look = menu ? { yaw: Math.sin(this.time * 0.12) * 0.55, pitch: 0.02 + Math.sin(this.time * 0.07) * 0.05 } : { yaw: this.input.yaw, pitch: this.input.pitch };
    const autoTier = this.adaptive.sample(dt, this.time);
    if (autoTier) this.applyTier(autoTier);
    this.view.render(alpha, dt, this.time, this.lookUp(dt, look));
    this.audio.setListener(this.sim.player.pos, look.yaw);
    if (!menu) {
      this.ui.update(this.sim);
      if (this.state === 'playing') this.tutorial.update(dt);
    }
    this.touch?.setVisible(this.state === 'playing' && !isPortrait());
    if (this.touch && !menu) this.touch.sync(this.sim);
    if (this.showDebug) this.updateDebug(dt);
    if (this.settings.showFps) this.updatePerf(dt);
  }

  /** The look to draw with: `look` itself, but up at the skylight once the player has escaped (see EscapeLook). */
  lookUp(dt, look) {
    const { player, room, state } = this.sim;
    const escaped = state === 'escaped';
    const eye = escaped && { x: player.pos.x, y: player.pos.y + PLAYER.eye, z: player.pos.z };
    return this.escapeLook.update(dt, escaped, look, eye, escaped ? skylightPlace(room) : null);
  }

  /**
   * React to a changed graphics or sharpness setting. Either can move the render scale; only a graphics change
   * re-resolves the tier and restarts adaptive quality.
   */
  syncGraphics() {
    const { graphics, sharpness } = this.settings;
    const tierChanged = graphics !== this.graphicsSetting;
    if (!tierChanged && sharpness === this.sharpnessSetting) return;
    this.graphicsSetting = graphics;
    this.sharpnessSetting = sharpness;
    const scale = renderScaleFor(sharpness, graphics, isTouchDevice());
    if (!tierChanged) {
      this.renderer.setRenderScale(scale);
      return;
    }
    // Only stored: applying the tier syncs the pixel ratio, so the buffers are resized once for both.
    this.renderer.renderScale = scale;
    this.adaptive.setEnabled(graphics === 'auto');
    this.applyTier(resolveTier(graphics, { touch: isTouchDevice() }).name);
  }

  /** Live-apply a tier by name (pixel ratio, post-processing chain, shadows up to the boot-time light pool). Textures and decor wait for a reload. */
  applyTier(name) {
    this.tier = resolveTier(name);
    this.adaptive.setTier(this.tier.name);
    this.renderer.applyTier(this.tier);
    this.view.applyTier(this.tier);
  }

  /** F3: flip the Show FPS setting, persist it and mirror it in the Settings toggle. */
  toggleFps() {
    this.settings.showFps = !this.settings.showFps;
    saveSettings(this.settings);
    this.ui.syncShowFps();
    this.syncPerf();
  }

  /** Apply the Show FPS setting: show or hide the overlay and restart its measuring window. */
  syncPerf() {
    this.ui.perfVisible(this.settings.showFps);
    this.perf.stats.reset();
    this.perf.acc = PERF_REFRESH_S;
  }

  /** Sample the render dt every frame; rewrite the overlay text a few times a second. */
  updatePerf(dt) {
    const p = this.perf;
    p.stats.push(dt);
    p.acc += dt;
    if (p.acc < PERF_REFRESH_S) return;
    p.acc = 0;
    const canvas = this.renderer.canvas;
    const dpr = window.devicePixelRatio || 1;
    this.ui.perf(formatPerf({
      stats: p.stats,
      tier: this.tier.name,
      setting: this.graphicsSetting,
      baseTier: resolveTier(this.graphicsSetting, { touch: isTouchDevice() }).name,
      buffer: { w: canvas.width, h: canvas.height },
      screen: { w: Math.round(window.innerWidth * dpr), h: Math.round(window.innerHeight * dpr) },
      pixelRatio: this.renderer.pixelRatio,
      dpr,
    }));
  }

  updateDebug(dt) {
    const f = this.fps;
    f.frames++;
    f.acc += dt;
    if (f.acc >= 0.5) {
      f.value = f.frames / f.acc;
      f.frames = 0;
      f.acc = 0;
      const info = this.renderer.info.render;
      const p = this.sim.player.pos;
      this.ui.debug(
        `FPS ${f.value.toFixed(0)}  calls ${info.calls}  tris ${info.triangles}  tier ${this.tier.name}${this.adaptive.enabled ? ' (auto)' : ''}\n` +
          `room ${this.sim.room.index + 1} clock ${(this.sim.room.clock / TICK_RATE).toFixed(2)}s  state ${this.sim.state}/${this.state}\n` +
          `pos ${p.x.toFixed(2)} ${p.y.toFixed(2)} ${p.z.toFixed(2)}`,
      );
    }
  }

  // ---------- sim -> audio / UI ----------

  bindSimEvents() {
    const bus = this.bus;
    const a = this.audio;
    const ui = this.ui;
    bus.on('player:step', ({ sprint }) => a.play('step', { sprint }));
    bus.on('echo:step', ({ pos }) => a.play('step', { pos, echo: true }));
    bus.on('player:jump', () => a.play('jump'));
    bus.on('echo:jump', ({ pos }) => a.play('jump', { pos, echo: true }));
    bus.on('player:land', ({ impact }) => impact > 4 && a.play('land', { impact }));
    bus.on('switch:press', ({ pos, by }) => a.play('switch', { pos, echo: by === 'echo' }));
    bus.on('button:press', ({ pos, by }) => a.play('button', { pos, echo: by === 'echo' }));
    bus.on('button:expire', ({ pos }) => a.play('buttonExpire', { pos }));
    bus.on('plate:change', ({ plate, pressed }) => a.play(pressed ? 'plateOn' : 'plateOff', { pos: plate.pos }));
    bus.on('laser:toggle', ({ active, pos }) => a.play(active ? 'laserOn' : 'laserOff', { pos }));
    bus.on('door:move', ({ door, opening, pos }) => {
      a.play(opening ? 'doorOpen' : 'doorClose', { pos, heavy: door.role !== 'puzzle' });
      if (opening && door.role === 'exit' && this.sim.state === 'ending') {
        ui.banner('EMERGENCY EXIT OPEN', 'red');
        ui.setObjectiveDone('Get to the escape chamber.');
      }
    });
    bus.on('echo:spawn', ({ echo }) => {
      a.play('echoSpawn', { pos: echo.pos });
      ui.pulseCycle();
    });
    bus.on('echo:collapse', ({ echo, reason }) => {
      if (reason === 'cleared' || reason === 'sacrifice') return;
      a.play('echoCollapse', { pos: echo.pos });
      if (reason === 'paradox') ui.banner(`PARADOX // ECHO ${echo.serial} COLLAPSED`, 'red');
    });
    bus.on('node:activate', ({ node }) => a.play('nodeActivate', { pos: node.pos }));
    bus.on('echo:swap', () => {
      a.play('swap');
      ui.flash('rgba(95, 227, 255, 0.55)', 0.35);
      ui.flashAbility('swap');
    });
    bus.on('echo:freeze', ({ pos }) => {
      a.play('freeze', { pos });
      ui.flashAbility('freeze');
    });
    bus.on('echo:unfreeze', ({ pos }) => a.play('unfreeze', { pos }));
    bus.on('echo:blink', ({ pos }) => a.play('blink', { pos }));
    bus.on('echo:sacrifice', ({ pos }) => a.play('sacrifice', { pos }));
    bus.on('furnace:lit', ({ pos }) => a.play('furnaceLit', { pos }));
    bus.on('ability:blocked', ({ ability, reason }) => {
      a.play('blocked');
      ui.banner(`${ability.toUpperCase()} // ${reason}`, 'red');
    });
    bus.on('paradox:change', () => ui.bumpParadox());
    bus.on('room:complete', ({ final }) => {
      a.play('complete');
      if (!final) {
        ui.banner('ROOM CLEAR');
        ui.setObjectiveDone('Exit unlocked. Proceed.');
      }
    });
    bus.on('room:enter', ({ room }) => {
      ui.setRoom(room);
      ui.setGuide(room);
      a.setMusicIntensity(room.index / 7);
      if (room.kind === 'puzzle') {
        const code = String(room.cfg.id).padStart(2, '0');
        ui.toast(`ROOM ${code} // ${room.cfg.name}`, room.cfg.objective);
        if (room.cfg.id !== 1) ui.openGuide();
      }
    });
    bus.on('room:reset', ({ reason }) => {
      this.input.setLook(this.sim.player.yaw, 0);
      a.play('restart');
      ui.flash('rgba(95, 227, 255, 0.5)', 0.4);
      ui.banner(reason === 'death' ? 'TIMELINE RESET' : 'ROOM RESET', 'cyan');
    });
    bus.on('player:respawn', () => this.input.setLook(this.sim.player.yaw, 0));
    bus.on('player:death', ({ reason, pos }) => {
      const notice = playerDeathNotice(reason);
      if (notice.sound === 'hunterStrike') a.play('hunterStrike', { pos });
      else a.play(notice.sound);
      ui.flash('var(--red)', 0.7);
      ui.banner(notice.banner, 'red');
    });
    bus.on('cycle:warning', ({ seconds }) => a.play('tick', { last: seconds === 1 }));
    bus.on('ending:start', () => {
      a.play('powerDown');
      ui.banner('REACTOR ONLINE // LAB POWERING DOWN', 'red');
      ui.setObjectiveDone('Reach the emergency exit.');
      setTimeout(() => a.setMusicMode('alarm'), 2500);
    });
    bus.on('ending:escaped', ({ stats }) => {
      a.play('escape');
      ui.fadeWhite(true);
      setTimeout(() => {
        this.state = 'ended';
        this.loop.simulating = false;
        this.input.enabled = false;
        this.input.exitLock();
        ui.showEnd(stats);
        ui.fadeWhite(false);
      }, 1900);
    });
    bus.on('game:new', () => {
      a.setMusicMode('ambient');
      ui.setRoom(this.sim.room);
    });
    bus.on('hunter:alert', ({ hunter }) => a.play('hunterAlert', { pos: hunter.pos }));
    bus.on('hunter:strike', ({ pos }) => a.play('hunterStrike', { pos }));
    bus.on('timeline:open', () => a.play('editorOpen'));
    bus.on('timeline:edit', () => a.play('edit'));
    bus.on('echo:corrupt', () => {
      a.play('crackle');
      // Medium+ draws the glitch in the post-processing chain; Low keeps the CSS filter.
      if (!this.renderer.setCorrupt(true)) document.body.classList.add('corrupt');
      this.view.lightRig.flicker(0.3);
      setTimeout(() => {
        this.renderer.setCorrupt(false);
        document.body.classList.remove('corrupt');
      }, 300);
    });
  }
}
