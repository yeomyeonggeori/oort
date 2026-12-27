// 첫 장의 하늘과 스크롤 장면. 라이브러리 없음.
(function () {
  "use strict";

  // 하늘: 앱의 첫 화면과 같은 「별먼지 고리」(#5665). clients/web/src/features/auth/scene/skyStage.ts 의 셈을 그대로 옮겼다(바꾸면 함께 바꾼다).
  // 고리 그림(.ring)은 HTML 에 있고 여기서는 그 위의 별 · 먼지 · 위성을 캔버스(.live) 한 장에 그린다. 색은 home.css 에 있다.
  // 멎는 때: 화면 밖 · 다른 탭 · 행성이 하늘을 다 덮은 뒤. 움직임 줄이기면 한 장만 그린다. 그림을 못 받으면 그라데이션만 남는다.
  function startSky(host) {
    var TAU = Math.PI * 2;
    // 그림에 구운 고리: 가운데 · 반지름 · 눕힌 정도 · 기운 각. 먼지는 네 띠(안쪽 · 바깥쪽 · 몫) 위에 놓인다.
    var RING = { x: 300, y: 430, r: 560, squash: .27, cos: Math.cos(.27), sin: -Math.sin(.27) };
    var BANDS = [[.545, .64, .55], [.715, .83, 1.15], [.866, .93, .8], [.95, 1, .3]];
    var GRAINS = 620;
    // 가장 바깥 먼지가 한 바퀴 도는 시간(초). 위성은 두 띠 사이의 빈틈을 돈다.
    var TURN = 230;
    var MOON = { q: .848, from: -1.22, turn: TURN * .78, r: 9 };
    // 밤하늘의 큰 별: 자리 · 크기 · 색(0 하양, 1 따뜻함, 2 푸름)
    var STARS = [
      [92, 232, 1.1, 0], [168, 262, .7, 1], [352, 246, 1.25, 0], [418, 206, .75, 2], [505, 214, 1.15, 0], [398, 330, .9, 2], [540, 330, .7, 0],
      [452, 392, 1.05, 0], [28, 420, .7, 2], [312, 190, .6, 1], [612, 236, .7, 0], [742, 214, .9, 1], [930, 212, .8, 2], [890, 340, .75, 1]
    ];
    var ring = host.querySelector(".ring");
    var moon = host.querySelector(".moon");
    var dark = window.matchMedia("(prefers-color-scheme: dark)");
    var still = window.matchMedia("(prefers-reduced-motion: reduce)");
    var plain = window.matchMedia("(prefers-contrast: more)");

    function mix(a, b, t) { return a + (b - a) * t; }
    function smooth(from, to, x) { var t = clamp((x - from) / (to - from)); return t * t * (3 - 2 * t); }
    function onRing(q, angle) {
      var along = q * RING.r * Math.cos(angle);
      var across = q * RING.r * Math.sin(angle) * RING.squash;
      return [RING.x + along * RING.cos - across * RING.sin, RING.y + along * RING.sin + across * RING.cos];
    }
    // 같은 씨앗이면 같은 하늘이다(앱과 같은 자리).
    var seed = 7;
    function next() {
      seed = (seed + 0x6d2b79f5) | 0;
      var t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    var grains = [];
    var total = BANDS.reduce(function (sum, band) { return sum + band[2]; }, 0);
    for (var n = 0; n < GRAINS; n++) {
      var pick = next() * total;
      var band = 0;
      while (band < BANDS.length - 1 && (pick -= BANDS[band][2]) > 0) band += 1;
      grains.push({
        q: mix(BANDS[band][0], BANDS[band][1], next()),
        angle: next() * TAU,
        size: .9 + 1.3 * next() * next(),
        light: .35 + .65 * next(),
        pace: .5 + 1.6 * next(),
        phase: next() * TAU
      });
    }

    // 색 하나로 빛 한 점을 만든다: 가운데는 제 색이고 가장자리로 갈수록 스민다.
    function lightDot(name) {
      var color = getComputedStyle(host).getPropertyValue(name).trim().slice(1);
      var art = document.createElement("canvas");
      art.width = art.height = 32;
      var pen = art.getContext("2d");
      var px = pen.createImageData(32, 32);
      for (var i = 0; i < 1024; i++) {
        var d = Math.hypot((i % 32) - 15.5, Math.floor(i / 32) - 15.5) / 16;
        var alpha = d < .32 ? mix(1, .8, d / .32) : d < .6 ? mix(.8, .2, (d - .32) / .28) : mix(.2, 0, Math.min(1, (d - .6) / .4));
        for (var k = 0; k < 3; k++) px.data[i * 4 + k] = parseInt(color.slice(k * 2, k * 2 + 2), 16);
        px.data[i * 4 + 3] = alpha * 255;
      }
      pen.putImageData(px, 0, 0);
      return art;
    }

    // 지금 색의 하늘 한 벌. 자리는 고리 그림의 상자에서 재므로 먼지가 고리에서 벗어나지 않는다.
    function makeSky(night) {
      var live = document.createElement("canvas");
      live.className = "live";
      var pen = live.getContext("2d");
      var dust = ["--dust-cool", "--dust", "--dust-warm"].map(lightDot);
      var starlight = ["--star", "--star-warm", "--dust-cool"].map(lightDot);
      var halo = lightDot("--halo");
      var scale = 1, left = 0, top = 0;
      function put(art, x, y, rx, ry, alpha) {
        var at = left + (x - rx) * scale;
        var wide = 2 * rx * scale;
        if (alpha < .012 || at + wide < 0 || at > live.width) return;
        pen.globalAlpha = Math.min(1, alpha);
        pen.drawImage(art, at, top + (y - ry) * scale, wide, 2 * ry * scale);
      }
      return {
        night: night,
        live: live,
        fit: function () {
          // 아주 큰 화면에서는 400만 칸까지만 그린다(빛은 부드러워 더 촘촘해도 같아 보인다)
          var density = Math.min(2, window.devicePixelRatio || 1, Math.sqrt(4e6 / Math.max(1, live.clientWidth * live.clientHeight)));
          var w = ring.clientWidth * density;
          var h = ring.clientHeight * density;
          live.width = Math.max(1, Math.round(live.clientWidth * density));
          live.height = Math.max(1, Math.round(live.clientHeight * density));
          scale = Math.max(w / 1000, h / 800);
          left = (w - 1000 * scale) / 2;
          top = h - 800 * scale;
        },
        paint: function (s) {
          pen.globalCompositeOperation = "source-over";
          pen.clearRect(0, 0, live.width, live.height);
          if (night) {
            pen.globalCompositeOperation = "lighter";
            STARS.forEach(function (star, i) {
              var beat = i + (i >> 1);
              var glow = .62 + .38 * Math.sin(s * (.55 + (beat % 5) * .17) + beat * 2.1);
              var r = .95 * star[2];
              var art = starlight[star[3]];
              put(art, star[0], star[1], 1.9 * r, 1.9 * r, glow);
              put(art, star[0], star[1], 8.5 * r, 8.5 * r, glow * .16);
              put(art, star[0], star[1], 13 * r, .55 * r, glow * .55);
              put(art, star[0], star[1], .55 * r, 13 * r, glow * .55);
            });
          }
          grains.forEach(function (grain) {
            var angle = grain.angle + s * TAU / (TURN * Math.pow(grain.q, 1.5));
            var at = onRing(grain.q, angle);
            var x = at[0];
            var y = at[1];
            // 앞쪽(아래)은 가깝고 밝다. 오른쪽 끝은 그림처럼 스러진다.
            var size = grain.size * (1 + .42 * Math.sin(angle));
            var lit = .34 + .66 * smooth(-.9, 1.05, Math.sin(angle) * .62 + (x - 140) / 900);
            var fade = (1 - smooth(600, 900, x)) * smooth(-40, 200, x + 90);
            var twinkle = .55 + .45 * Math.sin(s * grain.pace + grain.phase);
            var warmth = smooth(300, 720, y + (x - 300) * .3);
            put(dust[warmth > .62 ? 2 : warmth > .3 ? 1 : 0], x, y, size, size, grain.light * twinkle * lit * fade * (night ? 1 : .95));
          });
          var angle = MOON.from + s * TAU / MOON.turn;
          var at = onRing(MOON.q, angle);
          var r = MOON.r * (1 + .16 * Math.sin(angle));
          pen.globalCompositeOperation = "source-over";
          put(halo, at[0], at[1], r * 3.6, r * 3.6, night ? .26 : .34);
          put(moon, at[0], at[1], r * 1.5, r * 1.5, 1);
        }
      };
    }

    var sky = null;
    var turn = 0;
    var clock = 0;
    var last = 0;
    var frame = 0;
    var wait = 0;
    var seen = true;
    var hidden = false;
    // 초당 30장이면 넉넉하다(고리는 한 바퀴에 몇 분). 쉬는 동안은 타이머로 기다려 화면이 헛되이 깨지 않게 한다.
    function draw(now) {
      if (last) clock += Math.min(.1, (now - last) / 1000);
      last = now;
      sky.paint(clock);
      wait = setTimeout(function () { frame = requestAnimationFrame(draw); }, 28);
    }
    function sync() {
      cancelAnimationFrame(frame);
      clearTimeout(wait);
      last = 0;
      if (sky && seen && !hidden && !document.hidden && !still.matches) frame = requestAnimationFrame(draw);
    }
    function refit() {
      if (!sky) return;
      sky.fit();
      sky.paint(clock);
    }
    // 그림 둘이 지금 색의 것으로 다 온 뒤에만 놓는다. 색이나 대비가 바뀌면 걷고 다시 놓는다.
    function came(img) { return img.complete && img.naturalWidth > 0 && img.currentSrc.indexOf(dark.matches ? "-dark." : "-light.") > 0; }
    function lay() {
      if (sky && !plain.matches && sky.night === dark.matches) return;
      var mine = turn += 1;
      if (sky) sky.live.remove();
      sky = null;
      sync();
      host.classList.remove("lit");
      if (plain.matches || !came(ring) || !came(moon)) return;
      Promise.all([ring.decode(), moon.decode()]).then(function () {
        if (mine !== turn) return;
        sky = makeSky(dark.matches);
        host.appendChild(sky.live);
        host.classList.add("lit");
        refit();
        sync();
      }, function () {});
    }
    // 배율이 다른 모니터로 창을 옮기면 상자의 크기는 그대로다. 지금 배율에서 벗어나는 때를 듣고 새 배율로 다시 건다.
    function followDensity() {
      window.matchMedia("(resolution: " + window.devicePixelRatio + "dppx)").addEventListener("change", function () { refit(); followDensity(); }, { once: true });
    }
    ring.addEventListener("load", lay);
    moon.addEventListener("load", lay);
    dark.addEventListener("change", lay);
    plain.addEventListener("change", lay);
    still.addEventListener("change", sync);
    document.addEventListener("visibilitychange", sync);
    new ResizeObserver(refit).observe(host);
    new IntersectionObserver(function (entries) { seen = entries[entries.length - 1].isIntersecting; sync(); }).observe(host);
    followDensity();
    lay();
    return function (yes) { if (yes !== hidden) { hidden = yes; sync(); } };
  }
  function clamp(x) { return Math.min(1, Math.max(0, x)); }
  var hideSky = startSky(document.querySelector(".sky"));

  // 스크롤 장면 (#8171): 행성이 다가오고(--a) 앱 화면이 내려앉는다(--b).
  // 움직임 줄이기면 여기서 끝난다(flat.css 가 위에서 아래로 펼친다).
  var trip = document.querySelector(".trip");
  var stage = document.querySelector(".stage");
  var sit = document.querySelector(".sit");
  var shots = document.querySelectorAll(".win picture");
  if (!trip || !stage || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  function goal() { return clamp((window.scrollY - trip.offsetTop) / Math.max(1, trip.offsetHeight - window.innerHeight)); }
  function put(p) {
    var a = clamp(p / .5);
    var b = clamp(window.innerWidth <= 760 ? (p - .05) / .7 : (p - .17) / .6);
    a = a * a * (3 - 2 * a);
    stage.style.setProperty("--a", a.toFixed(4));
    // 이만큼 다가오면 어느 폭에서든 행성이 하늘을 다 덮는다
    hideSky(a > .9);
    stage.style.setProperty("--b", (1 - Math.pow(1 - b, 2.2)).toFixed(4));
    stage.style.setProperty("--sv", p > .24 ? "hidden" : "visible");
    landed(b > .5);
  }
  var cur = goal();
  var frame = 0;
  function tick() {
    var g = goal();
    cur += (g - cur) * .14;
    if (Math.abs(g - cur) < .0005) cur = g;
    put(cur);
    frame = cur === g ? 0 : requestAnimationFrame(tick);
  }
  function wake() { if (!frame) frame = requestAnimationFrame(tick); }
  window.addEventListener("scroll", wake, { passive: true });
  window.addEventListener("resize", wake);

  // 앱 화면 셋: 진행 → 그다음 → 완료를 두 번 보이고 가운데에서 멈춘다(끝없이 움직이지 않게).
  var order = [0, 1, 2, 0, 1, 2, 1];
  var at = 0;
  var timer = 0;
  function show(k) { for (var i = 0; i < shots.length; i++) shots[i].classList.toggle("on", i === k); }
  function landed(yes) {
    if (yes && !timer && at < order.length - 1) {
      timer = setInterval(function () {
        at += 1;
        show(order[at]);
        if (at >= order.length - 1) { clearInterval(timer); timer = 0; }
      }, 2600);
    } else if (!yes && timer) { clearInterval(timer); timer = 0; }
  }
  put(cur);

  // 받기에 손을 올리면 코메토가 웃는다.
  var get = document.querySelectorAll(".say .get");
  for (var i = 0; i < get.length; i++) {
    get[i].addEventListener("pointerenter", function () { sit.classList.add("happy"); });
    get[i].addEventListener("pointerleave", function () { sit.classList.remove("happy"); });
  }
})();
