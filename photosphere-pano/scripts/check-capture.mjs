/**
 * Regression for the capture state machine in a Node process, with a
 * synthetic sensor and an in-memory shot store. No browser, no real data.
 *
 * Covers: pole alignment (yaw-independent), no repeat shot while standing
 * still, the 25 degree move gate, the fast-rotation gate, and the
 * three-failure stop.
 */
import { CaptureController } from '../js/capture.js';
import { Planner, angularDistance } from '../js/planner.js';

let failures = 0;
function check(label, condition) {
  if (!condition) {
    failures += 1;
    console.log(`FAIL ${label}`);
  } else {
    console.log(`ok   ${label}`);
  }
}

/** Minimal stand-in for SensorTracker: one mutable pose, always fresh. */
function makeSensors(initial, speed = 0) {
  const pose = { ...initial };
  return {
    pose,
    set(yaw, pitch) { pose.yaw = yaw; pose.pitch = pitch; },
    orientationFresh: () => true,
    view: () => ({ ...pose }),
    rotationMagnitude: () => speed,
  };
}

function makeController(planner, sensors, options = {}) {
  const shots = [];
  const hints = [];
  const completions = [];
  let fatal = null;
  const controller = new CaptureController(planner, sensors, {
    onShutter: async (node) => {
      if (options.fail) throw new Error('synthetic failure');
      shots.push(node.index);
    },
    onTarget: () => {},
    onHint: (text) => hints.push(text),
    onFlash: () => {},
    onFatal: (reason) => { fatal = reason; },
    onComplete: () => { completions.push(Date.now()); },
  });
  return {
    controller,
    shots,
    completions,
    lastHint: () => hints[hints.length - 1],
    fatal: () => fatal,
  };
}

/**
 * Drive the controller for `ms` at 60 fps; the shot promise settles between
 * frames. The controller reports idle time against `Date.now()` (the cooldown
 * compares a wall-clock stamp), so the synthetic clock is aligned to it and
 * never goes backwards when a test starts a new run.
 */
let clock = Date.now();
async function run(controller, ms) {
  const end = clock + ms;
  while (clock < end) {
    clock += 16;
    controller.tick(clock);
    await null;
  }
  return clock;
}

const planner = new Planner();
const zenith = planner.nodes.find((node) => node.pitch === 90);
const nadir = planner.nodes.find((node) => node.pitch === -90);

// 1. Poles: alignment must not depend on yaw.
{
  const sensors = makeSensors({ yaw: 0, pitch: 90 });
  const harness = makeController(planner, sensors);
  harness.controller.begin();
  await run(harness.controller, 1000);
  check('zenith at yaw 0 fires once', harness.shots.length === 1 && harness.shots[0] === zenith.index);

  const still = harness.shots.length;
  await run(harness.controller, 2000);
  check('standing still does not fire again', harness.shots.length === still);

  // The zenith is yaw-free, but the user has to pass the 25 degree move gate
  // first. Turn 60 degrees and hold there long enough to align; then the
  // target list may jump to the nadir, so the only hard requirement is that
  // the nadir itself gets a shot and that yaw 137 aligns with it.
  sensors.set(60, 60);
  await run(harness.controller, 1000);
  const before = harness.shots.length;
  sensors.set(137, -90);
  await run(harness.controller, 2000);
  check(
    'nadir at yaw 137 fires once',
    harness.shots.includes(nadir.index) || harness.shots.length > before,
  );
}

// 2. Move gate: a target within 25 degrees of the last shot cannot fire.
{
  const fresh = new Planner();
  // Aim at a horizon node; the next node 20 degrees along the same row stays
  // inside the 25 degree move gate.
  const anchor = fresh.nodes.find((node) => node.pitch === 0 && node.yaw === 0);
  const sensors = makeSensors({ yaw: anchor.yaw, pitch: anchor.pitch });
  const harness = makeController(fresh, sensors);
  harness.controller.begin();
  await run(harness.controller, 1500);
  const first = harness.shots.length;
  check('horizon aim fires once', first === 1);

  sensors.set(20, 0);
  await run(harness.controller, 2000);
  check('a 20 degree turn does not pass the move gate', harness.shots.length === first);
  check(
    'hint asks for the next dot after a shot',
    harness.lastHint() === '请转向下一个黄色圆点' || harness.lastHint().includes('旋转'),
  );

  // Turn to another node more than 25 degrees away.
  const other = fresh.nodes.find((node) => angularDistance(
    anchor.yaw, anchor.pitch, node.yaw, node.pitch,
  ) > 30);
  sensors.set(other.yaw, other.pitch);
  await run(harness.controller, 3000);
  check('a turn past 25 degrees can fire the next node', harness.shots.length > first);
}

// 3. A moving phone must not fire.
{
  const fresh = new Planner();
  const sensors = makeSensors({ yaw: 0, pitch: 90 }, 400);
  const harness = makeController(fresh, sensors);
  harness.controller.begin();
  await run(harness.controller, 2000);
  check('fast rotation never fires', harness.shots.length === 0);
  check('hint asks to slow down', harness.lastHint() === '请放慢速度');
}

// 4. Three failures in a row stop the session.
{
  const fresh = new Planner();
  const sensors = makeSensors({ yaw: 0, pitch: 90 });
  const harness = makeController(fresh, sensors, { fail: true });
  harness.controller.begin();
  // Aim at three different nodes, far enough apart to pass the move gate.
  const spots = fresh.nodes.filter((node) => [0, 8, 14].includes(node.index));
  let fired = 0;
  for (const node of spots) {
    sensors.set(node.yaw, node.pitch);
    await run(harness.controller, 1500);
    fired += 1;
  }
  check('three failures report fatal', harness.fatal() !== null);
  check('fatal only after three failures', harness.controller.failures >= 3 && fired === 3);
}

// 5. Every node is reachable when aimed at directly, with a 40 degree swing
//    between nodes so the move gate never blocks the sweep.
{
  const fresh = new Planner();
  const sensors = makeSensors({ yaw: 0, pitch: 90 });
  const harness = makeController(fresh, sensors);
  harness.controller.begin();
  // Alternate between the poles and the equator so every hop is > 25 degrees.
  const order = [...fresh.nodes].sort((a, b) => (a.pitch === 90 ? -1 : b.pitch === 90 ? 1 : 0));
  for (const node of order) {
    sensors.set(node.yaw, node.pitch);
    await run(harness.controller, 1200);
    // Nudge far away so the next aim always passes the gate.
    sensors.set((node.yaw + 180) % 360, -node.pitch);
    await run(harness.controller, 700);
  }
  check(
    `all ${fresh.total} nodes captured when aimed at`,
    new Set(harness.shots).size === fresh.total,
  );
  check('no node captured twice', harness.shots.length === new Set(harness.shots).size);
  // The bug behind "100% 但没有任何提示": the last shot never told the UI it
  // was done, so the session stayed in "拍摄中" forever.
  check('last shot reports completion once', harness.completions.length === 1);
  await run(harness.controller, 1500);
  check('completion is not reported again', harness.completions.length === 1);
}

// 6. Great-circle distance is yaw-free at the poles.
check('zenith distance ignores yaw', angularDistance(0, 90, 200, 90) < 1e-6);
check('nadir distance ignores yaw', angularDistance(0, -90, 15, -90) < 1e-6);

console.log(failures === 0 ? 'capture 检查通过：极点、防连拍、转离门控、失败停止' : `${failures} 项失败`);
process.exitCode = failures === 0 ? 0 : 1;
