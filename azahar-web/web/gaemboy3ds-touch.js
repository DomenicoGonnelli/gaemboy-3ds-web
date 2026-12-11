// Virtual gamepad. Pointer IDs keep simultaneous buttons and sticks independent, including
// cancellation. The D-pad and the face buttons are hit-tested as a whole, so a thumb can roll
// from one direction or button to the next without lifting (and press two at once in between).
const STICK_DEAD_ZONE = 0.12;

export function bindTouchControls(root) {
  const active = new Map(); // pointerId -> { element, x, y, buttons:Set<string> }
  const vibrate = typeof navigator.vibrate === 'function' && matchMedia('(pointer: coarse)').matches
    ? (ms) => { try { navigator.vibrate(ms); } catch { /* not allowed yet */ } }
    : () => {};

  // Circle Pad / C-Stick. Like the real Circle Pad the knob slides under the thumb: touching the knob
  // grabs it where it is (no jump to the touch point), full deflection is reached when the knob
  // touches the rim (half the pad's radius of travel), and the value is analog in between.
  function stickGeometry(element) {
    const rect = element.getBoundingClientRect();
    return { cx: rect.left + rect.width / 2, cy: rect.top + rect.height / 2, radius: element.offsetWidth / 2 };
  }

  function grabStick(entry, event) {
    const { cx, cy, radius } = stickGeometry(entry.element);
    const dx = (event.clientX - cx) / radius;
    const dy = (event.clientY - cy) / radius;
    // On the knob: keep the thumb's offset from the knob centre. Elsewhere: the knob comes to the thumb.
    const onKnob = Math.hypot(dx, dy) < 0.4;
    entry.ox = onKnob ? dx : 0;
    entry.oy = onKnob ? dy : 0;
  }

  function moveStick(entry, event) {
    const { cx, cy, radius } = stickGeometry(entry.element);
    const travel = 0.5; // knob travel, in pad radii
    const x = ((event.clientX - cx) / radius - entry.ox) / travel;
    const y = ((event.clientY - cy) / radius - entry.oy) / travel;
    const length = Math.hypot(x, y);
    const knob = Math.min(1, length);
    // The reported value has a small dead zone, then the full range.
    const scaled = length <= STICK_DEAD_ZONE ? 0 : Math.min(1, (length - STICK_DEAD_ZONE) / (1 - STICK_DEAD_ZONE));
    const kx = length ? (x / length) * knob : 0;
    const ky = length ? (y / length) * knob : 0;
    entry.x = length ? (x / length) * scaled : 0;
    entry.y = length ? (y / length) * scaled : 0;
    entry.element.style.setProperty('--stick-x', `${kx * radius * travel}px`);
    entry.element.style.setProperty('--stick-y', `${ky * radius * travel}px`);
  }

  // Buttons of a D-pad or face-button cluster under a point.
  function hitGroup(group, event) {
    const hit = new Set();
    const buttons = [...group.querySelectorAll('[data-button]')];
    if (group.classList.contains('dpad')) {
      // Centre from the box, size from the layout (the D-pad tilts, which changes its box).
      const rect = group.getBoundingClientRect();
      const half = group.offsetWidth / 2;
      const dx = (event.clientX - rect.left - rect.width / 2) / half;
      const dy = (event.clientY - rect.top - rect.height / 2) / half;
      const length = Math.hypot(dx, dy);
      if (length < 0.18) return hit; // centre: neutral
      const s = Math.sin(Math.PI / 8); // 8-way: diagonals within ±22.5° of 45°
      for (const button of buttons) {
        const c = button.classList;
        if ((c.contains('north') && dy / length < -s) || (c.contains('south') && dy / length > s)
          || (c.contains('west') && dx / length < -s) || (c.contains('east') && dx / length > s)) {
          hit.add(button.dataset.button);
        }
      }
      return hit;
    }
    // Centres from the cluster's 3×3 grid (a pressed button's own box is scaled by its animation).
    const box = group.getBoundingClientRect();
    const cell = group.offsetWidth / 3;
    const rect = { left: box.left + box.width / 2 - cell * 1.5, top: box.top + box.height / 2 - cell * 1.5 };
    const radius = cell / 2;
    const CENTRES = { north: [1.5, 0.5], west: [0.5, 1.5], east: [2.5, 1.5], south: [1.5, 2.5] };
    let nearest = null;
    let nearestD = Infinity;
    for (const button of buttons) {
      const [cx, cy] = CENTRES[['north', 'west', 'east', 'south'].find((c) => button.classList.contains(c))];
      const d = Math.hypot(event.clientX - rect.left - cx * cell, event.clientY - rect.top - cy * cell) / radius;
      if (d < 1.45) hit.add(button.dataset.button); // between two neighbours: both
      if (d < nearestD) { nearestD = d; nearest = button; }
    }
    if (!hit.size && nearest && nearestD < 2) hit.add(nearest.dataset.button);
    return hit;
  }

  function refresh() {
    const down = new Set();
    for (const entry of active.values()) {
      if (entry.element.dataset.button !== undefined) down.add(entry.element.dataset.button);
      for (const id of entry.buttons) down.add(id);
    }
    for (const button of root.querySelectorAll('[data-button]')) {
      button.classList.toggle('pressed', down.has(button.dataset.button));
    }
    // The D-pad rocks toward the pressed direction(s), like a physical one.
    for (const dpad of root.querySelectorAll('.dpad')) {
      const on = (c) => down.has(dpad.querySelector(`.${c}`)?.dataset.button);
      dpad.style.setProperty('--tilt-x', `${(on('north') - on('south')) * 10}deg`);
      dpad.style.setProperty('--tilt-y', `${(on('east') - on('west')) * 10}deg`);
    }
    for (const stick of root.querySelectorAll('[data-stick]')) {
      stick.classList.toggle('pressed', [...active.values()].some((entry) => entry.element === stick));
    }
  }

  function updateGroup(entry, event) {
    const next = hitGroup(entry.element, event);
    let added = false;
    for (const id of next) if (!entry.buttons.has(id)) added = true;
    entry.buttons = next;
    if (added) vibrate(8);
    refresh();
  }

  function release(event) {
    const entry = active.get(event.pointerId);
    if (!entry) return;
    active.delete(event.pointerId);
    if (entry.element.dataset.stick && ![...active.values()].some((other) => other.element === entry.element)) {
      entry.element.style.removeProperty('--stick-x');
      entry.element.style.removeProperty('--stick-y');
    }
    refresh();
  }

  root.addEventListener('pointerdown', (event) => {
    if (root.disabled || (event.pointerType === 'mouse' && event.button !== 0)) return;
    // A button inside a cluster belongs to the cluster (closest() alone would return the button).
    const element = event.target.closest('.button-cross') || event.target.closest('[data-button], [data-stick]');
    if (!element || !root.contains(element)) return;
    if (element.dataset.stick && [...active.values()].some((entry) => entry.element === element)) return;
    event.preventDefault();
    const entry = { element, x: 0, y: 0, buttons: new Set() };
    active.set(event.pointerId, entry);
    try { element.setPointerCapture(event.pointerId); } catch { /* pointer already gone */ }
    if (element.dataset.stick) {
      grabStick(entry, event);
      moveStick(entry, event);
      refresh();
    } else if (element.classList.contains('button-cross')) {
      updateGroup(entry, event);
    } else {
      vibrate(8);
      refresh();
    }
  });
  root.addEventListener('pointermove', (event) => {
    const entry = active.get(event.pointerId);
    if (!entry) return;
    if (entry.element.dataset.stick) {
      event.preventDefault();
      moveStick(entry, event);
    } else if (entry.element.classList.contains('button-cross')) {
      event.preventDefault();
      updateGroup(entry, event);
    }
  });
  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
    root.addEventListener(type, release);
  }
  root.addEventListener('contextmenu', (event) => event.preventDefault());

  return {
    read() {
      let buttons = 0;
      const axes = [0, 0, 0, 0];
      for (const { element, x, y, buttons: group } of active.values()) {
        if (element.dataset.button !== undefined) buttons |= 1 << Number(element.dataset.button);
        else if (element.dataset.stick) {
          const index = element.dataset.stick === 'left' ? 0 : 2;
          axes[index] = x;
          axes[index + 1] = y;
        }
        for (const id of group) buttons |= 1 << Number(id);
      }
      return { buttons, axes };
    },
    reset() {
      for (const pointerId of [...active.keys()]) release({ pointerId });
    },
  };
}
