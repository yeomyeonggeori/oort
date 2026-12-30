(() => {
  "use strict";
  const labels = JSON.parse(document.getElementById("labels").textContent);
  const host = document.getElementById("labels").dataset.host;
  const t = (key) => {
    const text = labels[key.toLowerCase()];
    if (!text) throw new Error("Missing label: " + key);
    return text;
  };
  const $ = (s, p = document) => p.querySelector(s),
    $$ = (s) => [...document.querySelectorAll(s)];
  const reduced = matchMedia("(prefers-reduced-motion: reduce)");
  const icons = {
    phone: "M7 2h10q2 0 2 2v16q0 2-2 2H7q-2 0-2-2V4q0-2 2-2M12 18h.01",
    user: "M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2M16 7a4 4 0 1 0-8 0 4 4 0 1 0 8 0",
    dice: "M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM8 8h.01M16 8h.01M16 16h.01M8 16h.01M12 12h.01",
    down: "M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4M7 10l5 5 5-5M12 15V3",
    close: "m18 6-12 12M6 6l12 12",
    spark: "m12 3 2.5 6.5L21 12l-6.5 2.5L12 21l-2.5-6.5L3 12l6.5-2.5Z",
  };
  const sprites = {
    idle: {
      cols: 4,
      ms: [260, 150, 130, 150, 260, 150, 130, 150],
      repeat: null,
      still: 0,
    },
    curious: {
      cols: 4,
      ms: [160, 80, 100, 130, 420, 160, 200, 160, 380, 100, 110, 220],
      repeat: null,
      still: 4,
    },
    greeting: {
      cols: 4,
      ms: [140, 100, 80, 110, 320, 90, 130, 130, 90, 90, 110, 110, 220],
      repeat: {
        from: 6,
        to: 7,
        times: 3,
      },
      still: 7,
    },
    surprised: {
      cols: 4,
      ms: [160, 70, 60, 90, 110, 560, 140, 80, 120, 120, 130, 220],
      repeat: null,
      still: 5,
    },
    tap: {
      cols: 4,
      ms: [110, 80, 100, 90, 110, 80, 100, 110, 120, 100, 140, 100],
      repeat: null,
      still: 6,
    },
  };
  const icon = (n) =>
    `<svg class="i" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="${icons[n]}"/></svg>`;
  const root = $("#root"),
    cache = {},
    frames = new WeakMap();
  function asset(n, cb) {
    let image = cache[n];
    if (!image) {
      image = cache[n] = new Image();
      image.onerror = () => {
        delete cache[n];
        $("#retry").hidden = false;
      };
      image.src = "/assets/" + n + ".webp";
    }
    if (image.complete && image.naturalWidth) cb(image);
    else image.addEventListener("load", () => cb(image), { once: true });
  }
  function drawFrame(g, im, i, x, y, size) {
    let w = im.naturalWidth / 4;
    g.imageSmoothingQuality = "high";
    g.drawImage(im, (i % 4) * w, Math.floor(i / 4) * w, w, w, x, y, size, size);
  }
  function mood(el, n, play = false, frame = sprites[n].still) {
    clearTimeout(frames.get(el));
    el.dataset.mood = n;
    const turn = (el._turn = (el._turn || 0) + 1);
    asset(n, (im) => {
      if (turn !== el._turn || !el.isConnected) return;
      let m = sprites[n],
        seq = [],
        r = m.repeat;
      m.ms.forEach((ms, i) => {
        seq.push(i);
        if (r && i === r.to) for (let a = 1; a < r.times; a++) for (let j = r.from; j <= r.to; j++) seq.push(j);
      });
      let g = el.getContext("2d"),
        s = el.width;
      function step(k) {
        if (turn !== el._turn || !el.isConnected) return;
        let motion = play && !reduced.matches && k < seq.length,
          f = motion ? seq[k] : frame;
        g.clearRect(0, 0, s, s);
        drawFrame(g, im, f, 0, 0, s);
        if (motion)
          frames.set(
            el,
            setTimeout(() => step(k + 1), m.ms[f])
          );
      }
      step(0);
    });
  }
  function rand(seed) {
    return () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296;
  }
  function grad(g, h, stops) {
    let a = g.createLinearGradient(0, 0, 0, h);
    stops.forEach(([k, c]) => a.addColorStop(k, c));
    return a;
  }
  function glow(g, x, y, r, c) {
    let a = g.createRadialGradient(x, y, 0, x, y, r);
    a.addColorStop(0, c);
    a.addColorStop(1, c.slice(0, 7) + "00");
    g.fillStyle = a;
    g.fillRect(x - r, y - r, 2 * r, 2 * r);
  }
  function dot(g, x, y, r, c) {
    g.fillStyle = c;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }
  function stars(g, w, h, count, seed, color, scale = 1) {
    let random = rand(seed);
    for (let i = 0; i < count; i++) {
      let x = random() * w,
        y = random() * h,
        s = (0.25 + random() ** 4 * 1.15) * scale;
      g.globalAlpha = 0.3 + random() * 0.7;
      if (i % 19 === 0) {
        let v = (1.7 + random() * 2.7) * scale;
        g.fillStyle = color;
        g.beginPath();
        g.moveTo(x, y - v * 1.4);
        for (let k = 0; k < 4; k++) {
          let a = (k * Math.PI) / 2;
          g.quadraticCurveTo(x, y, x + v * Math.cos(a), y + v * Math.sin(a) * 1.4);
        }
        g.fill();
        glow(g, x, y, 4 * v, color.slice(0, 7) + "43");
      } else dot(g, x, y, s, color);
    }
    g.globalAlpha = 1;
  }
  function streak(g, x, y, len, c) {
    let a = g.createLinearGradient(x, y, x + len, y - len * 0.42);
    a.addColorStop(0, c);
    a.addColorStop(1, c + "00");
    g.fillStyle = a;
    g.beginPath();
    g.moveTo(x, y - 1);
    g.lineTo(x + len, y - len * 0.42);
    g.lineTo(x, y + 1);
    g.fill();
    dot(g, x, y, 1.6, c);
    glow(g, x, y, 9, c + "88");
  }
  function sky() {
    const dark = document.documentElement.dataset.theme === "dark";
    let el = $("#sky");
    if (!el) return;
    let w = el.clientWidth,
      h = el.clientHeight,
      d = Math.min(devicePixelRatio, 2);
    el.width = w * d;
    el.height = h * d;
    let g = el.getContext("2d");
    g.scale(d, d);
    glow(g, w * 0.76, h * 0.42, w * 0.55, dark ? "#39599964" : "#fff9ec94");
    glow(g, w * 0.15, h * 0.84, w * 0.55, dark ? "#81588861" : "#fbcfcf65");
    stars(g, w, h, Math.round((w * h) / 2300), 75, dark ? "#d2e8ff" : "#ffffff", 1.12);
    streak(g, w * 0.15, h * 0.235, w * 0.095, "#ffefcf");
    streak(g, w * 0.795, h * 0.16, w * 0.058, "#c9e4ff");
  }
  let skyTimer;
  addEventListener("resize", () => {
    clearTimeout(skyTimer);
    skyTimer = setTimeout(sky, 80);
  });
  const palettes = [
    ["#111f48", "#405eaa", "#ecac93", "#ffda8b", "#1b2958", "#0d1735"],
    ["#271d49", "#894e92", "#ffad96", "#ffe2ae", "#4b2858", "#251935"],
    ["#092b3f", "#216c88", "#9bd7cb", "#8effec", "#184860", "#0b2638"],
    ["#402038", "#b95747", "#ffc584", "#fff0ba", "#723744", "#351f36"],
    ["#151739", "#5846ad", "#dfb5fc", "#efcbff", "#362877", "#211c47"],
    ["#0f1e36", "#375170", "#abc5e5", "#ddefff", "#243854", "#0e1a2a"],
  ];
  function scenery(g, w, h, p, kind, seed, light = false) {
    g.save();
    let [top, mid, edge, star, far, near] = p,
      unit = h / 230,
      random = rand(seed);
    if (light) {
      top = mid;
      mid = edge;
      edge = "#fff1d7";
      star = "#ffffff";
    }
    g.fillStyle = grad(g, h, [
      [0, top],
      [0.49, mid],
      [0.86, edge],
      [1, edge],
    ]);
    g.fillRect(0, 0, w, h);
    glow(g, w * 0.72, h * 0.67, h * 0.63, edge + "9a");
    stars(g, w, h * 0.75, Math.round((80 * w) / h), seed, star, unit * 0.86);
    streak(g, w * 0.56, h * 0.31, h * 0.38, star);
    if (kind === 3) {
      streak(g, w * 0.22, h * 0.49, h * 0.28, star);
      streak(g, w * 0.86, h * 0.64, h * 0.18, star);
      glow(g, w * 0.5, h * 0.91, h * 0.47, star + "60");
      g.restore();
      return;
    }
    let x = w * (kind === 2 && w / h > 2 ? 0.625 : 0.88),
      y = h * (kind === 2 ? 0.62 : 0.2),
      r = h * (kind === 2 ? 0.094 : 0.058);
    glow(g, x, y, r * 3.4, star + "71");
    dot(g, x, y, r, star);
    function poly(pts, c) {
      g.fillStyle = c;
      g.beginPath();
      for (let [x, y] of pts) g.lineTo(x, y);
      g.closePath();
      g.fill();
    }
    function tree(x, y, s, c) {
      g.fillStyle = c;
      g.fillRect(x - s * 0.025, y - s * 0.86, s * 0.05, s * 0.89);
      for (let j = 0; j < 3; j++) {
        let v = y - s * (1 - 0.205 * j),
          u = (0.13 + j * 0.042) * s;
        poly(
          [
            [x, v],
            [x - u, v + s * 0.5],
            [x + u, v + s * 0.5],
          ],
          c
        );
      }
    }
    if (kind === 2) {
      g.fillStyle = grad(g, h, [
        [0, edge],
        [0.68, edge],
        [0.75, mid],
        [1, near],
      ]);
      g.fillRect(0, h * 0.69, w, h * 0.32);
      for (let i = 0; i < 160; i++) {
        let z = random(),
          a = x + h * (random() - 0.5) * (0.09 + z * 0.4);
        g.fillStyle = star + "93";
        g.fillRect(a, h * (0.69 + z * 0.26), h * random() * 0.07, unit * 0.9);
      }
    }
    if (kind === 1)
      for (let i = 0; i < 9; i++) {
        let x = (w * i) / 8,
          y = h * (0.49 + random() * 0.21),
          s = h * 0.36;
        poly(
          [
            [x - s, y + s],
            [x, y],
            [x + s, y + s],
          ],
          far + "bc"
        );
        poly(
          [
            [x, y],
            [x + s * 0.44, y + s * 0.44],
            [x - s * 0.03, y + s * 0.3],
            [x - s * 0.18, y + s * 0.4],
          ],
          near + "99"
        );
        poly(
          [
            [x, y],
            [x + s * 0.21, y + s * 0.21],
            [x + s * 0.02, y + s * 0.12],
            [x - s * 0.04, y + s * 0.18],
            [x - s * 0.15, y + s * 0.15],
          ],
          "#ffefd7bf"
        );
      }
    for (let layer = 0; layer < 3; layer++) {
      let base = kind === 2 ? 0.89 + layer * 0.065 : 0.7 + layer * 0.09;
      let points = [],
        c = [far + "a8", far, near][layer];
      for (let i = 0; i <= 180; i++) {
        let x = (w * i) / 180,
          v =
            base +
            0.049 * Math.sin(i * 0.055 + seed + layer * 1.9) +
            0.033 * Math.sin(i * 0.095 + layer) -
            0.055 * (i / 180) ** 6 +
            random() * 0.009;
        if (layer === 2) v = 0.94 - 0.075 * Math.cos((i / 180 - 0.79) * 5.4);
        let y = h * v;
        points.push([x, y]);
        if (layer !== 2 && kind !== 2 && (layer === 1 || kind === 0))
          tree(x, y + h * 0.02, h * (0.023 + random() ** 2 * (i > 166 ? 0.19 : 0.068)), c);
      }
      poly([...points, [w, h], [0, h]], c);
    }
    if (kind === 0 || kind === 1) {
      let x = w * 0.53,
        y = h * 0.866,
        s = h * 0.064;
      g.fillStyle = near;
      g.fillRect(x - s, y - s, s * 2, 1.35 * s);
      poly(
        [
          [x - 1.25 * s, y - s],
          [x - 0.25 * s, y - 1.91 * s],
          [x + 1.3 * s, y - s],
        ],
        near
      );
      for (let i = 0; i < 3; i++) {
        glow(g, x + s * (i * 0.52 - 0.6), y - s * 0.55, s * 0.56, "#ffbf6366");
        g.fillStyle = "#ffcf83";
        g.fillRect(x + s * (i * 0.52 - 0.7), y - s * 0.7, s * 0.2, s * 0.32);
      }
    }
    for (let i = 0; i < 50; i++) dot(g, w * random(), h * (0.94 + 0.06 * random()), random() * unit, star + "69");
    g.restore();
  }

  const choice = { c: 0, p: 0, f: 2 },
    expressions = [
      ["idle", 0],
      ["curious", 4],
      ["greeting", 7],
      ["surprised", 5],
      ["tap", 6],
      ["idle", 5],
    ];
  let round = false,
    current = null,
    revision = 0;
  const size = 1024;
  function section(key, title, count, cl) {
    return `<fieldset><legend>${t(
      title
    )}<span id="name-${key}"></span></legend><div class="choices ${cl}">${Array.from({ length: count }, (_, i) => {
      let p = palettes[i];
      return `<label title="${t(
        key + i
      )}"><input class="sr" name="${key}" type="radio" value="${i}" aria-label="${t(key + i)}" ${
        choice[key] === i ? "checked" : ""
      }><span class="options" aria-hidden="true" ${
        key === "c" ? `style="--c1:${p[0]};--c2:${p[1]};--c3:${p[2]};--star:${p[3]}"` : ""
      }>${
        key === "c"
          ? icon("spark")
          : `<canvas width="${key === "p" ? 240 : 144}" height="${key === "p" ? 168 : 144}" id="${
              key + i
            }"></canvas>`
      }</span></label>`;
    }).join("")}</div></fieldset>`;
  }
  function render() {
    document.title = t("title") + " · oort";
    root.innerHTML = `<main><div class="lead"><h1>${t("title")}</h1></div>
 <div class="studio"><section class="preview" aria-label="${t("result")}">
 <button class="picture" id="view" aria-label="${t(
   "view"
 )}"><canvas id="scene" width="1024" height="1024"></canvas><canvas id="pet" width="384" height="384"></canvas></button>
 <div class="toggle" role="group" aria-label="${t("format")}"><button class="row" id="icon">${icon("phone")}${t(
      "icon"
    )}</button><button class="row" id="profile">${icon("user")}${t("profile")}</button></div>
 </section>
 <section class="editor" aria-label="${t("title")}">${section("c", "color", 6, "colors")}${section(
      "p",
      "place",
      4,
      "places"
    )}${section("f", "face", 6, "faces")}
 <div class="row saveRow"><button class="circle" id="random" title="${t("shuffle")}" aria-label="${t(
      "shuffle"
    )}">${icon("dice")}</button><button class="pill accent" id="save">${icon("down")}${t(
      "save"
    )} <small>1024 × 1024</small></button></div><button id="retry" class="pill" hidden>${t("retry")}</button><div role="status" id="status" class="sr"></div></section></div>
 <section class="sharing"><div class="row between"><div><h2>${t(
   "card"
 )}</h2><small>1200 × 630 · PNG</small></div><div class="row" id="shareActions"><button class="pill" id="saveCard">${icon(
      "down"
    )}${t("cardSave")}</button></div></div><button class="card" id="cardView" aria-label="${t("view")} · ${t(
      "card"
    )}"><canvas width="1200" height="630" id="card"></canvas></button></section>
 </main>
 <dialog aria-labelledby="dialogTitle"><div class="row between"><span id="dialogTitle"></span><button class="circle" id="close" aria-label="${t(
   "close"
 )}">${icon("close")}</button></div><img alt=""><p>${t("fallback")}</p><button class="pill accent" id="get">${icon(
      "down"
    )}${t("save")}</button></dialog>`;
    sky();
    $("#retry").onclick = () => {
      $("#retry").hidden = true;
      expressions.forEach(([k, f], i) => mood($("#f" + i), k, false, f));
      update(true);
    };
    expressions.forEach(([k, f], i) => mood($("#f" + i), k, false, f));
    $$("input").forEach(
      (el) =>
        (el.onchange = () => {
          choice[el.name] = Number(el.value);
          update(el.name === "f");
        })
    );
    $("#icon").onclick = () => {
      round = false;
      update(false);
    };
    $("#profile").onclick = () => {
      round = true;
      update(false);
    };
    $("#random").onclick = () => {
      for (let k of ["c", "p", "f"]) {
        let n = k === "p" ? 4 : 6;
        choice[k] = (choice[k] + 1 + Math.floor(Math.random() * (n - 1))) % n;
        $("input[name=" + k + '][value="' + choice[k] + '"]').checked = true;
      }
      update(true);
    };
    $("#save").onclick = () => save(false);
    $("#saveCard").onclick = () => save(true);
    $("#view").onclick = () => view(false);
    $("#cardView").onclick = () => view(true);
    $("#close").onclick = () => $("dialog").close();
    update(true);
  }
  function nameOf(card) {
    return (
      "oort-cometto-" +
      (card ? "card" : round ? "profile" : "icon") +
      "-" +
      Object.values(choice).join("") +
      ".png"
    );
  }
  function png(card) {
    return (card ? $("#card") : current).toDataURL("image/png");
  }
  function save(card, show = true) {
    if (!current) return;
    let a = document.createElement("a");
    a.href = png(card);
    a.download = nameOf(card);
    document.body.append(a);
    a.click();
    a.remove();
    if (show) view(card, true);
  }
  function view(card, downloaded = false) {
    if (!current) return;
    let modal = $("dialog");
    $("#dialogTitle").textContent =
      (downloaded ? t("saved") : card ? t("card") : t(round ? "profile" : "icon")) +
      " · " +
      (card ? "1200 × 630" : "1024 × 1024");
    $("img", modal).src = png(card);
    $("img", modal).alt = t("result");
    $("#get").innerHTML = icon("down") + t(downloaded ? "again" : "save");
    $("#get").onclick = () => save(card, false);
    modal.showModal();
  }
  function path(g) {
    g.beginPath();
    if (round) g.arc(512, 512, 512, 0, Math.PI * 2);
    else g.roundRect(0, 0, 1024, 1024, 232);
    g.clip();
  }
  function drawBackground(g, p, kind, seed) {
    g.save();
    g.clearRect(0, 0, size, size);
    path(g);
    scenery(g, size, size, p, kind, seed);
    let bottom = g.createLinearGradient(0, 800, 0, 1024);
    bottom.addColorStop(0, "#08133100");
    bottom.addColorStop(1, "#081331ee");
    g.fillStyle = bottom;
    g.fillRect(0, 800, 1024, 224);
    g.save();
    g.translate(484, 833);
    g.scale(1, 0.14);
    glow(g, 0, 0, 432, "#070c22e0");
    g.restore();
    g.fillStyle = "#fff";
    g.textAlign = round ? "center" : "right";
    g.font = "600 31px system-ui, sans-serif";
    g.fillText(host, round ? 512 : 911, round ? 938 : 948);
    g.restore();
  }
  function update(animate) {
    const rev = ++revision,
      p = palettes[choice.c],
      kind = choice.p,
      seed = 26 + kind * 3,
      [key, frame] = expressions[choice.f];
    for (let k of Object.keys(choice)) $("#name-" + k).textContent = t(k + choice[k]);
    $("#status").textContent = Object.entries(choice)
      .map(([k, v]) => t(k + v))
      .join(", ");
    $("#view").classList.toggle("round", round);
    $("#icon").setAttribute("aria-pressed", String(!round));
    $("#profile").setAttribute("aria-pressed", String(round));
    for (let i = 0; i < 4; i++) scenery($("#p" + i).getContext("2d"), 240, 168, p, i, 26 + i * 3);
    let pet = $("#pet");
    if (animate || pet.dataset.mood !== key) mood(pet, key, animate, frame);
    drawBackground($("#scene").getContext("2d"), p, kind, seed);
    if (!reduced.matches) {
      $("#scene").classList.remove("pop");
      void $("#scene").offsetWidth;
      $("#scene").classList.add("pop");
    }
    current = null;
    $("#view").disabled = $("#cardView").disabled = $("#save").disabled = $("#saveCard").disabled = true;
    asset(key, (im) => {
      if (rev !== revision) return;
      current = document.createElement("canvas");
      current.width = current.height = size;
      let g = current.getContext("2d");
      g.drawImage($("#scene"), 0, 0);
      path(g);
      drawFrame(
        g,
        im,
        frame,
        size * (round ? 0.12 : 0.08),
        size * (round ? 0.1 : 0.07),
        size * (round ? 0.74 : 0.83)
      );
      card($("#card").getContext("2d"), im, frame, p, kind, seed);
      $("#view").disabled = $("#cardView").disabled = $("#save").disabled = $("#saveCard").disabled = false;
    });
  }
  function card(g, im, frame, p, kind, seed) {
    scenery(g, 1200, 630, p, kind, seed);
    let shade = g.createLinearGradient(0, 0, 900, 0);
    shade.addColorStop(0, "#030e28a8");
    shade.addColorStop(0.62, "#030e289f");
    shade.addColorStop(1, "#030e2800");
    g.fillStyle = shade;
    g.fillRect(0, 0, 1200, 630);
    g.save();
    g.translate(874, 545);
    g.scale(1, 0.16);
    glow(g, 0, 0, 274, "#05102ce0");
    g.restore();
    drawFrame(g, im, frame, 604, 45, 534);
    g.fillStyle = "#fff";
    g.save();
    g.translate(90, 245);
    g.scale(1.08, 1.08);
    for (let path of $(".brand .wd").querySelectorAll("path"))
      g.fill(new Path2D(path.getAttribute("d")), "evenodd");
    g.restore();
    g.font = "600 38px -apple-system, system-ui, sans-serif";
    g.fillText(t("cardText"), 94, 425, 494);
    g.font = "600 25px system-ui, sans-serif";
    g.fillText(host, 94, 564);
  }

  render();
  new MutationObserver(sky).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme"],
  });
})();
