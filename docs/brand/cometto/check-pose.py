#!/usr/bin/env python3
"""코메토 새 그림이 같은 얼굴인지 재요.  python check-pose.py 새그림.png [...]
필요: pillow numpy opencv-python-headless scipy. 배경은 단색 크림이어야 해요.
"""
import sys, os
import numpy as np, cv2
HERE = os.path.dirname(os.path.abspath(__file__))

def measure(path):
    im = cv2.imread(path)
    if im is None: raise SystemExit('못 열어요: ' + path)
    if max(im.shape[:2]) != 1254: im = cv2.resize(im, None, fx=1254 / max(im.shape[:2]), fy=1254 / max(im.shape[:2]), interpolation=cv2.INTER_AREA)
    lab = cv2.cvtColor(im.astype(np.float32) / 255, cv2.COLOR_BGR2Lab)
    dark = (im.max(2) < 70).astype('uint8')
    n, l, s, _ = cv2.connectedComponentsWithStats(dark)
    w = (l == 1 + int(np.argmax(s[1:, 4]))).astype('uint8')
    c = max(cv2.findContours(w, cv2.RETR_EXTERNAL, cv2.CHAIN_APPROX_NONE)[0], key=cv2.contourArea)
    win = cv2.drawContours(np.zeros_like(w), [c], -1, 1, -1)
    (cx, cy), (a, b), _ = cv2.fitEllipse(c); R = (a + b) / 4
    e = ((win > 0) & (im.min(2) > 150)).astype('uint8'); n, l, s, ct = cv2.connectedComponentsWithStats(e)
    eyes = sorted([(ct[i][0], ct[i][1], s[i, 2], s[i, 3]) for i in range(1, n) if s[i, 4] > 300])
    blue = (lab[..., 2] < -9) & (lab[..., 0] > 45)
    d = cv2.distanceTransform(1 - win, cv2.DIST_L2, 5); ring = (d > 6) & (d < 26)
    white = ring & (lab[..., 0] > 90) & (np.hypot(lab[..., 1], lab[..., 2]) < 8)
    y, x = np.nonzero(blue | (win > 0)); fig = np.abs(lab - np.median(lab[:40, :40].reshape(-1, 3), 0)); body = (np.linalg.norm(fig, axis=2) > 14); yb = np.nonzero(body.sum(1) > 20)[0]
    r = dict(window_round=min(a, b) / max(a, b), window_to_height=2 * R / (yb[-1] - yb[0]), eyes=len(eyes), white_rim=float(white.sum() / max(1, ring.sum())))
    if len(eyes) == 2:
        L, Q = eyes
        r.update(eye_gap=(Q[0] - L[0]) / R, eye_drop=((L[1] + Q[1]) / 2 - cy) / R, eye_h=(L[3] + Q[3]) / 2 / R)
    r['window_color'] = np.median(lab[(cv2.erode(win, np.ones((15, 15), 'uint8')) > 0) & (e == 0)], 0)
    r['hood_color'] = np.median(lab[blue & (d > 20) & (d < 90)], 0)
    return r

# 이름: (허용 차이, 뜻)
RULE = dict(window_round=(.05, '얼굴 창의 둥근 정도'), window_to_height=(.05, '얼굴 창 크기(키에 견준)'), eye_gap=(.08, '두 눈 사이'), eye_drop=(.08, '눈 높이'), eye_h=(.05, '눈 크기'))
def main():
    refs = {'3/4': measure(os.path.join(HERE, 'ref/1-body.png')), '정면': measure(os.path.join(HERE, 'ref/3-front.png'))}; bad = 0
    for p in sys.argv[1:]:
        m = measure(p); fail = []
        near = min(refs, key=lambda q: sum(abs(m.get(k, 9) - refs[q].get(k, 0)) for k in RULE)); ref = refs[near]
        print(os.path.basename(p), '— 견준 기준:', near)
        for k, (t, ko) in RULE.items():
            if k not in m: continue
            ok = abs(m[k] - ref[k]) <= t; print(f"  {'통과' if ok else '확인'}  {ko}: {m[k]:.3f} (기준 {ref[k]:.3f} ± {t})"); fail += [] if ok else [ko]
        for k, t, ko in (('window_color', 6, '얼굴 창 색'), ('hood_color', 7, '후드 색')):
            v = float(np.linalg.norm(m[k] - ref[k])); ok = v <= t; print(f"  {'통과' if ok else '확인'}  {ko} 차이: {v:.1f} (≤ {t})"); fail += [] if ok else [ko]
        ok = m['white_rim'] < .02; print(f"  {'통과' if ok else '확인'}  얼굴 둘레 하얀 테: {m['white_rim']*100:.1f}% (< 2%)"); fail += [] if ok else ['하얀 테']
        if m['eyes'] != 2: print(f"  참고  눈이 {m['eyes']}조각이에요 — 표정이 있는 그림이면 눈 항목은 눈으로 봐요")
        print('  →', '통과' if not fail else '다시 볼 것: ' + ', '.join(fail)); bad += bool(fail)
    sys.exit(1 if bad else 0)
main()
