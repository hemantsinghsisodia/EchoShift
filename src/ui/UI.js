import { CYCLE_SECONDS } from '../core/config.js';
import { Stats } from '../core/Stats.js';

const $ = (id) => document.getElementById(id);
const RING_LEN = 2 * Math.PI * 42;
const SCREENS = ['menu', 'howto', 'settings', 'briefing', 'pause', 'end', 'loading'];

/** DOM overlay: menus, HUD, prompts, toasts, banners and the end screen. Writes DOM only on change. */
export class UI {
  constructor(settings, handlers) {
    this.settings = settings;
    this.handlers = handlers;
    this.el = {
      hud: $('hud'),
      room: $('hud-room'),
      roomName: $('hud-room-name'),
      objective: $('hud-objective'),
      cycle: document.querySelector('.cycle'),
      ring: $('cycle-ring'),
      time: $('cycle-time'),
      echoCount: $('hud-echo-count'),
      pips: $('echo-pips'),
      crosshair: $('crosshair'),
      prompt: $('prompt'),
      promptText: $('prompt-text'),
      toast: $('toast'),
      toastHead: $('toast-head'),
      toastBody: $('toast-body'),
      tutorial: $('tutorial'),
      tutText: $('tut-text'),
      tutStep: $('tut-step'),
      banner: $('banner'),
      flash: $('flash'),
      fade: $('fade'),
      debug: $('debug-overlay'),
      perf: $('perf-overlay'),
      guide: $('guide'),
      guideHead: $('guide-head'),
      guideRule: $('guide-rule'),
      guideSteps: $('guide-steps'),
      guideFoot: $('guide-foot'),
      pauseGuide: $('pause-guide'),
      pauseRule: $('pause-rule'),
      pauseSteps: $('pause-steps'),
      abilities: $('abilities'),
      ab_swap: $('ab-swap'),
      ab_freeze: $('ab-freeze'),
      ab_timeline: $('ab-timeline'),
      paradox: $('paradox'),
      paradoxValue: $('paradox-value'),
    };
    this.cache = {};
    this.settingsReturn = 'menu';
    this.toastTimer = null;
    this.bannerTimer = null;
    this.tutorialTimer = null;
    this.guideTimer = null;
    this.guideRoom = null;
    this.guideTier = 0;

    document.querySelectorAll('[data-action]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        handlers.click?.();
        this.onAction(btn.dataset.action);
      });
      btn.addEventListener('mouseenter', () => handlers.hover?.());
    });
    this.bindSettings();
    this.bindGraphics();
    this.bindSharpness();
    this.bindShowFps();
    this.perfText = ['perf-fps', 'perf-tier', 'perf-res'].map((id) => $(id).appendChild(document.createTextNode('')));
  }

  /**
   * The menu's tip on picking the fast graphics card, on Windows only, where a browser is often left on the power-saving
   * one. `name` is the card in use, or '' when the browser does not say.
   */
  gpuTip(show, name) {
    $('gpu-tip').classList.toggle('hidden', !show);
    $('gpu-now').classList.toggle('hidden', !name);
    $('gpu-name').textContent = name;
  }

  onAction(action) {
    if (action === 'guide-steps') return this.showPauseSteps();
    if (action === 'howto') return this.show('howto');
    if (action === 'settings') {
      this.settingsReturn = this.current === 'pause' ? 'pause' : 'menu';
      return this.show('settings');
    }
    if (action === 'back') return this.show(this.current === 'settings' ? this.settingsReturn : 'menu');
    this.handlers.action?.(action);
  }

  bindSettings() {
    const bind = (id, out, key, fmt) => {
      const input = $(id);
      const o = $(out);
      input.value = this.settings[key];
      o.textContent = fmt(this.settings[key]);
      input.addEventListener('input', () => {
        this.settings[key] = parseFloat(input.value);
        o.textContent = fmt(this.settings[key]);
        this.handlers.settingsChanged?.(this.settings);
      });
    };
    const pct = (v) => `${Math.round(v * 100)}%`;
    bind('set-master', 'out-master', 'master', pct);
    bind('set-music', 'out-music', 'music', pct);
    bind('set-sens', 'out-sens', 'sensitivity', (v) => `${v.toFixed(2)}x`);
  }

  /**
   * A row of radio-style buttons for one setting, persisted via settingsChanged. `value` reads the setting as a
   * data-value, `pick` stores one, `disabled` says which buttons cannot be chosen right now. Returns a function that
   * re-reads all of it into the buttons.
   */
  bindChoice(id, { value, pick, disabled = () => false }) {
    const buttons = [...$(id).querySelectorAll('[data-value]')];
    const sync = () => {
      for (const b of buttons) {
        const on = b.dataset.value === value();
        b.classList.toggle('on', on);
        b.setAttribute('aria-checked', String(on));
        b.disabled = disabled(b.dataset.value);
      }
    };
    for (const b of buttons) {
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this.handlers.click?.();
        pick(b.dataset.value);
        sync();
        this.handlers.settingsChanged?.(this.settings);
      });
      // Browsers still send hover events to a disabled button; it should stay silent.
      b.addEventListener('mouseenter', () => {
        if (!b.disabled) this.handlers.hover?.();
      });
    }
    sync();
    return sync;
  }

  /** Graphics quality selector: one button per option. Sharpness depends on it, so it re-reads too. */
  bindGraphics() {
    this.bindChoice('set-graphics', {
      value: () => this.settings.graphics,
      pick: (v) => {
        this.settings.graphics = v;
        this.syncSharpness();
      },
    });
  }

  /** Normal / 1.5x pair. Auto ignores 1.5x (see renderScaleFor), so it cannot be picked there; a saved pick stays. */
  bindSharpness() {
    this.syncSharpness = this.bindChoice('set-sharpness', {
      value: () => this.settings.sharpness,
      pick: (v) => (this.settings.sharpness = v),
      disabled: (v) => v === '1.5x' && this.settings.graphics === 'auto',
    });
  }

  /** Show FPS on/off pair. `syncShowFps` re-reads the setting (F3 changes it too). */
  bindShowFps() {
    this.syncShowFps = this.bindChoice('set-showfps', {
      value: () => (this.settings.showFps ? 'on' : 'off'),
      pick: (v) => (this.settings.showFps = v === 'on'),
    });
  }

  show(id) {
    for (const s of SCREENS) $(s).classList.toggle('hidden', s !== id);
    this.current = id;
    if (id === 'pause') this.fillPauseGuide();
  }

  hideScreens() {
    for (const s of SCREENS) $(s).classList.add('hidden');
    this.current = null;
  }

  showHUD(on) {
    this.el.hud.classList.toggle('hidden', !on);
  }

  set(key, el, value, prop = 'textContent') {
    if (this.cache[key] === value) return;
    this.cache[key] = value;
    el[prop] = value;
  }

  setGuide(room) {
    clearTimeout(this.guideTimer);
    this.guideRoom = room;
    this.guideTier = 0;
    this.renderGuide();
  }

  guide(tier) {
    this.guideTier = tier;
    this.renderGuide();
  }

  /** closed -> rule -> rule and steps -> closed. Does nothing outside a puzzle room. */
  cycleGuide() {
    const room = this.guideRoom;
    if (!room || room.kind === 'escape' || !room.cfg.steps?.length) return;
    clearTimeout(this.guideTimer);
    this.guide((this.guideTier + 1) % 3);
  }

  /** Tier 1 on room entry. Collapses on its own; a later H press is not on this timer. */
  openGuide() {
    if (!this.guideRoom?.cfg.steps?.length) return;
    this.guide(1);
    clearTimeout(this.guideTimer);
    const ms = document.body.classList.contains('touch') ? 6000 : 12000;
    this.guideTimer = setTimeout(() => this.guide(0), ms);
  }

  renderGuide() {
    const room = this.guideRoom;
    const tier = this.guideTier;
    if (!room || tier === 0 || !room.cfg.steps?.length) {
      this.el.guide.classList.add('hidden');
      return;
    }
    const code = String(room.cfg.id).padStart(2, '0');
    this.el.guideHead.textContent = `ROOM ${code} // ${room.cfg.name}`;
    this.el.guideRule.textContent = room.cfg.hint;
    const list = this.el.guideSteps;
    list.classList.toggle('hidden', tier < 2);
    list.replaceChildren();
    if (tier >= 2) {
      for (const text of room.cfg.steps) {
        const li = document.createElement('li');
        li.textContent = text;
        list.append(li);
      }
    }
    const touch = document.body.classList.contains('touch');
    this.el.guideFoot.textContent = tier >= 2
      ? (touch ? 'HINT: CLOSE' : 'H: CLOSE')
      : (touch ? 'HINT: SHOW STEPS' : 'H: SHOW STEPS');
    this.el.guide.classList.remove('hidden');
  }

  fillPauseGuide() {
    const room = this.guideRoom;
    const block = this.el.pauseGuide;
    const steps = room?.cfg.steps;
    if (!room || room.kind === 'escape' || !steps?.length) {
      block.classList.add('hidden');
      return;
    }
    this.el.pauseRule.textContent = room.cfg.hint;
    this.el.pauseSteps.replaceChildren();
    this.el.pauseSteps.classList.add('hidden');
    document.querySelector('[data-action="guide-steps"]')?.classList.remove('hidden');
    block.classList.remove('hidden');
  }

  showPauseSteps() {
    const steps = this.guideRoom?.cfg.steps ?? [];
    const list = this.el.pauseSteps;
    list.replaceChildren();
    for (const text of steps) {
      const li = document.createElement('li');
      li.textContent = text;
      list.append(li);
    }
    list.classList.remove('hidden');
    document.querySelector('[data-action="guide-steps"]')?.classList.add('hidden');
  }

  setRoom(room) {
    const code = String(room.cfg.id).padStart(2, '0');
    this.set('room', this.el.room, room.kind === 'escape' ? 'EXIT' : `ROOM ${code}`);
    this.set('roomName', this.el.roomName, room.cfg.name);
    this.set('objective', this.el.objective, room.cfg.objective);
    this.el.objective.classList.remove('done');
    this.cache.pips = null;
  }

  setObjectiveDone(text) {
    this.set('objective', this.el.objective, text);
    this.el.objective.classList.add('done');
  }

  update(sim) {
    const room = sim.room;
    const recording = sim.recording;
    const remaining = sim.cycleRemaining;
    let cls = 'cycle';
    if (!recording) cls += ' idle';
    else if (remaining <= 3) cls += ' warn';
    if (this.spawnPop > 0) cls += ' spawn';
    this.set('cycleCls', this.el.cycle, cls, 'className');
    const timeHtml = recording ? `${remaining.toFixed(1).padStart(4, '0')}<span>s</span>` : room.kind === 'escape' || sim.state === 'ending' ? 'EXIT' : 'CLEAR';
    this.set('time', this.el.time, timeHtml, 'innerHTML');
    const frac = recording ? remaining / CYCLE_SECONDS : 1;
    this.set('ring', this.el.ring.style, `${(RING_LEN * (1 - frac)).toFixed(1)}`, 'strokeDashoffset');

    const count = sim.echoes.count;
    const max = room.maxEchoes;
    this.set('echoCount', this.el.echoCount, `${count}/${max}`);
    const pipKey = `${count}/${max}`;
    if (this.cache.pips !== pipKey) {
      this.cache.pips = pipKey;
      this.el.pips.innerHTML = Array.from({ length: max }, (_, i) => `<i class="${i < count ? 'on' : ''}"></i>`).join('');
    }

    const live = sim.state === 'playing' || sim.state === 'ending';
    const t = live ? sim.target : null;
    const echo = live && !t ? sim.echoTarget : null;
    let html = '';
    const touch = document.body.classList.contains('touch');
    if (t) {
      const label = t.type === 'node' ? `CHARGE ${t.label}` : t.type === 'button' ? 'PRESS BUTTON' : t.mode === 'toggle' ? 'TOGGLE SWITCH' : 'PRESS SWITCH';
      html = touch ? `<b>USE</b>${label}` : `<b>E</b>${label}`;
    } else if (echo) {
      const parts = [];
      if (sim.abilities.allowed('swap')) parts.push(touch ? `<b>SWAP</b>ECHO ${echo.serial}` : `<b>Q</b>SWAP ECHO ${echo.serial}`);
      if (sim.abilities.allowed('freeze')) parts.push(touch ? `<b>FREEZE</b>` : `<b>F</b>FREEZE`);
      html = parts.join('<span class="sep">|</span>');
    }
    this.set('prompt', this.el.promptText, html, 'innerHTML');
    this.set('promptVis', this.el.prompt, html ? (echo ? 'echo' : '') : 'hidden', 'className');
    this.set('cross', this.el.crosshair, t || echo ? 'target' : '', 'className');

    this.updateAbilities(sim);
    this.updateParadox(sim.paradox);
  }

  updateAbilities(sim) {
    const ab = sim.abilities;
    const timeline = !!sim.room?.cfg.edits;
    const any = ab.anyAllowed || timeline;
    this.set('abVis', this.el.abilities, any ? 'abilities' : 'abilities hidden', 'className');
    if (!any) return;
    for (const name of ['swap', 'freeze']) {
      const el = this.el[`ab_${name}`];
      const allowed = ab.allowed(name);
      const cd = ab.cooldown(name);
      this.set(`abShow_${name}`, el.style, allowed ? '' : 'none', 'display');
      this.set(`abCool_${name}`, el, `ability${cd > 0 ? ' cooling' : ''}`, 'className');
      this.set(`abBar_${name}`, el.querySelector('.cd').style, `scaleX(${(1 - cd).toFixed(3)})`, 'transform');
    }
    this.set('abShow_timeline', this.el.ab_timeline.style, timeline ? '' : 'none', 'display');
  }

  updateParadox(paradox) {
    this.set('pxVis', this.el.paradox, paradox.visible ? 'paradox' : 'paradox hidden', 'className');
    this.set('pxVal', this.el.paradoxValue, `${paradox.percent}%`);
  }

  bumpParadox() {
    const el = this.el.paradox;
    el.classList.remove('bump');
    void el.offsetWidth;
    el.classList.add('bump');
  }

  flashAbility(name) {
    const el = this.el[`ab_${name}`];
    el.classList.remove('used');
    void el.offsetWidth;
    el.classList.add('used');
    this.cache[`abCool_${name}`] = null;
  }

  pulseCycle() {
    this.spawnPop = 1;
    clearTimeout(this.popTimer);
    this.popTimer = setTimeout(() => (this.spawnPop = 0), 500);
  }

  toast(head, body, ms = 5200) {
    if (document.body.classList.contains('touch') && ms === 5200) ms = 2500;
    const t = this.el.toast;
    this.el.toastHead.textContent = head;
    this.el.toastBody.textContent = body;
    t.classList.remove('hidden', 'out');
    void t.offsetWidth;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => {
      t.classList.add('out');
      this.toastTimer = setTimeout(() => t.classList.add('hidden'), 600);
    }, ms);
  }

  banner(text, cls = '') {
    const b = this.el.banner;
    b.textContent = text;
    b.className = cls;
    void b.offsetWidth;
    clearTimeout(this.bannerTimer);
    this.bannerTimer = setTimeout(() => b.classList.add('hidden'), 2400);
  }

  tutorial(html, step = '') {
    clearTimeout(this.tutorialTimer);
    if (!html) {
      this.el.tutorial.classList.add('hidden');
      return;
    }
    this.el.tutText.innerHTML = html;
    this.el.tutStep.textContent = step;
    this.el.tutorial.classList.remove('hidden');
    this.el.tutorial.style.animation = 'none';
    void this.el.tutorial.offsetWidth;
    this.el.tutorial.style.animation = '';
    if (document.body.classList.contains('touch')) {
      this.tutorialTimer = setTimeout(() => this.el.tutorial.classList.add('hidden'), 5000);
    }
  }

  flash(color = 'var(--red)', strength = 0.55) {
    const f = this.el.flash;
    f.style.transition = 'none';
    f.style.background = color;
    f.style.opacity = String(strength);
    void f.offsetWidth;
    f.style.transition = 'opacity 0.7s ease-out';
    f.style.opacity = '0';
  }

  fadeWhite(on) {
    this.el.fade.style.transition = on ? 'opacity 1.6s ease-in' : 'opacity 0.8s ease-out';
    this.el.fade.style.opacity = on ? '1' : '0';
  }

  showEnd(summary) {
    $('stat-time').textContent = Stats.formatTime(summary.totalSeconds);
    $('stat-echoes').textContent = String(summary.echoesCreated);
    $('stat-rooms').textContent = `${summary.roomsCompleted}/${summary.roomCount}`;
    $('stat-restarts').textContent = String(summary.restarts);
    this.showHUD(false);
    this.show('end');
  }

  /** Show or hide the FPS / resolution overlay (it only appears while the HUD does). */
  perfVisible(on) {
    this.el.perf.classList.toggle('hidden', !on);
  }

  /** Write the overlay's three lines into their reused text nodes; `warn` turns the resolution line amber. */
  perf({ fps, tier, res, upscaled }) {
    this.perfText[0].data = fps;
    this.perfText[1].data = tier;
    this.perfText[2].data = res;
    this.el.perf.classList.toggle('warn', upscaled);
  }

  debug(text) {
    this.el.debug.classList.remove('hidden');
    this.el.debug.textContent = text;
  }
}
