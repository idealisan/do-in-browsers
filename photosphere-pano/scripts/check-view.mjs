// The test double feeds the synthetic sensor; check it maps to the intended
// rear-camera view before trusting the capture-state assertions.
import { viewDirection } from '../js/sensors.js';

const cases = [
  { alpha: 0, beta: 0, gamma: 0, label: 'phone flat, screen up' },
  { alpha: 0, beta: 90, gamma: 0, label: 'upright portrait' },
  { alpha: 0, beta: -90, gamma: 0, label: 'screen down (top down)' },
  { alpha: 120, beta: -90, gamma: 0, label: 'top down, turned' },
  { alpha: 0, beta: 45, gamma: 0, label: 'tilted up 45' },
  { alpha: 0, beta: 135, gamma: 0, label: 'tilted up past vertical' },
];

for (const test of cases) {
  const view = viewDirection(test.alpha, test.beta, test.gamma);
  console.log(
    `${test.label.padEnd(24)} alpha=${test.alpha} beta=${test.beta}`,
    `-> yaw=${view.yaw.toFixed(1)} pitch=${view.pitch.toFixed(1)}`,
  );
}
