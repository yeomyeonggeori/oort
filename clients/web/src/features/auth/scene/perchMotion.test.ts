import { describe, expect, it } from "vitest";
import { buildPerchMesh, createPerchMotion, PERCH_H, PERCH_W, pointWarp, REST_POSE, warpPerch, type PerchPose } from "./perchMotion";

const FRAME = 1 / 60;

/** 같은 씨앗이면 같은 움직임이다. */
function seeded(seed: number) {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return state / 2147483647;
  };
}

function run(seconds: number, idle = true, seed = 7): PerchPose[] {
  const motion = createPerchMotion(seeded(seed));
  return Array.from({ length: Math.round(seconds / FRAME) }, () => motion.step(FRAME, idle));
}

describe("걸터앉은 코메토의 쉬는 움직임 (#8097)", () => {
  it("쉬는 자세는 승인된 그림 그대로다", () => {
    const mesh = buildPerchMesh();
    const out = new Float32Array(mesh.count * 2);
    warpPerch(mesh.rest, REST_POSE, out);
    let off = 0;
    for (let v = 0; v < mesh.count; v += 1) {
      off = Math.max(off, Math.abs(out[v * 2] - mesh.uv[v * 2] * PERCH_W), Math.abs(out[v * 2 + 1] - mesh.uv[v * 2 + 1] * PERCH_H));
    }
    expect(off).toBeLessThan(0.01);
  });

  it("손은 그 자리에 있고 꼬리의 놓인 부분은 글자를 뚫지 않는다", () => {
    const hand = pointWarp(405, 742);
    const lying = pointWarp(600, 740);
    for (const pose of run(90)) {
      expect(Math.hypot(...hand(pose))).toBeLessThan(0.5);
      expect(740 + lying(pose)[1]).toBeLessThanOrEqual(744);
    }
  });

  it("초점이 칸에 머물러도 눈은 다시 둘러본다", () => {
    const motion = createPerchMotion(seeded(3));
    motion.attend();
    const poses = Array.from({ length: 60 * 40 }, () => motion.step(FRAME, true));
    expect(poses[60].gaze.x).toBeGreaterThan(0.03);
    const seen = new Set(poses.slice(60 * 3).map((pose) => `${Math.round(pose.gaze.x * 50)},${Math.round(pose.gaze.y * 50)}`));
    expect(seen.size).toBeGreaterThan(4);
  });

  it("다른 표정에서는 눈이 가운데 서고 깜박이지 않는다", () => {
    const poses = run(20, false);
    expect(poses.every((pose) => pose.lid === 0)).toBe(true);
    expect(poses.at(-1)?.gaze).toEqual({ x: 0, y: 0 });
  });
});
