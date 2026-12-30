(() => {
  "use strict";
  const $ = (s) => document.querySelector(s),
    all = (s) => [...document.querySelectorAll(s)];
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const stage = $("#stage"),
    mascot = $("#cometto"),
    hero = $("#hero"),
    trip = $("#trip"),
    box = $(".window");
  const path = ["file", "drag", "launch"];
  let scene = "home",
    active = [],
    opener;
  for (let j = 1; j <= 68; j++) {
    const s = document.createElement("i"),
      d = j % 5 === 1 ? 3 : 1.7;
    s.style.cssText =
      "left:" +
      ((j * 71.2) % 100) +
      "%;top:" +
      ((j * j * 7.39) % 97) +
      "%;width:" +
      d +
      "px;height:" +
      d +
      "px;animation-delay:-" +
      (j % 6.1) +
      "s";
    $("#stars").append(s);
  }
  function motion(el, frames, time = 420, delay = 0, easing = "cubic-bezier(.2,.73,.22,1)") {
    if (still.matches || !el.animate) return null;
    const a = el.animate(frames, { duration: time, delay, easing, fill: "backwards" });
    active.push(a);
    return a;
  }
  function clearMotion() {
    active.forEach((a) => a.cancel());
    active = [];
    all(".outgoing").forEach((x) => {
      x.classList.remove("outgoing");
      x.hidden = true;
    });
    mascot.classList.remove("flying");
  }
  function center(el) {
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: r.width, h: r.height };
  }
  function vector(a, b, s = 1) {
    return "translate(" + (a.x - b.x) + "px," + (a.y - b.y) + "px) scale(" + s + ")";
  }
  function land(start) {
    const logo = $("#" + scene + " .landing"),
      from = center(mascot),
      to = center(logo);
    const end = to.w / from.w,
      dx = to.x - start.x,
      dy = to.y - start.y;
    const arc = (t, h, size, deg) =>
      vector({ x: start.x + dx * t, y: start.y + dy * t - h }, from, size) + " rotate(" + deg + "deg)";
    mascot.classList.add("flying");
    const leap = motion(
      mascot,
      [
        { transform: arc(0, 0, 1, 0), opacity: 1 },
        { transform: arc(0.03, -8, 0.97, -4), opacity: 1, offset: 0.12 },
        { transform: arc(0.42, Math.min(145, start.y * 0.49), 0.79, 9), opacity: 1, offset: 0.46 },
        { transform: arc(0.87, 44, end * 1.66, 5), opacity: 1, offset: 0.77 },
        { transform: arc(1, -6, end, 0), opacity: 1, offset: 0.9 },
        { transform: arc(1, 0, end, 0), opacity: 0 },
      ],
      890,
      0,
      "cubic-bezier(.32,.03,.42,1)"
    );
    if (leap) leap.onfinish = () => mascot.classList.remove("flying");
    else mascot.classList.remove("flying");
    motion(
      logo,
      [
        { transform: "scale(.45)", opacity: 0 },
        { transform: "scale(1.12)", opacity: 1, offset: 0.68 },
        { transform: "none", opacity: 1 },
      ],
      300,
      685
    );
  }

  function update() {
    const step = path.indexOf(scene);
    $("#routeTitle").textContent = step < 0 ? $("#host h2").textContent : $("#steps").getAttribute("aria-label");
    $("#windowName").textContent = $("#" + scene)?.dataset.name || "oort";
    $("#steps").hidden = step < 0;
    $("#fine").hidden = step >= 0;
    all("[data-step]").forEach((b, j) => {
      b.disabled = j > step;
      if (j === step) b.setAttribute("aria-current", "step");
      else b.removeAttribute("aria-current");
    });
  }
  // 받기는 브라우저에 맡긴다. 안내에 필요한 스타일만 처음 열 때 받는다.
  let guide;
  async function show(next) {
    if (!guide) {
      const link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = "/assets/guide.css";
      guide = new Promise((resolve) => (link.onload = link.onerror = () => resolve()));
      document.head.append(link);
    }
    await guide;
    if (next === scene) return;
    clearMotion();
    const prev = scene,
      home = prev === "home",
      before = home ? center(mascot) : center(box),
      last = home ? hero : $("#" + prev);
    const oldIcon = prev === "drag" && next === "launch" ? $(".folder") : !home && last.querySelector(".app"),
      oldSpot = oldIcon && center(oldIcon);
    scene = next;
    stage.dataset.scene = scene;
    hero.hidden = scene !== "home";
    trip.hidden = !hero.hidden;
    $(".art").setAttribute("aria-hidden", scene !== "home");
    all(".screen").forEach((p) => {
      p.hidden = p.id !== scene;
      p.inert = p.hidden;
    });
    update();
    window.scrollTo(0, 0);
    if (scene === "home") {
      hero.inert = false;
      hero.classList.remove("depart");
      motion(
        hero,
        [
          { opacity: 0, transform: "translateY(12px)" },
          { opacity: 1, transform: "none" },
        ],
        400,
        130
      );
      motion(
        mascot,
        [
          { opacity: 0, transform: "translateY(-55px)" },
          { opacity: 1, transform: "none" },
        ],
        520,
        120
      );
      opener.focus({ preventScroll: true });
      return;
    }
    const page = $("#" + scene),
      after = center(box);
    if (home) {
      if (page.querySelector(".landing")) land(before);
      motion(
        trip,
        [
          { opacity: 0, transform: "translateY(44px) scale(.89)" },
          { opacity: 1, transform: "none" },
        ],
        535,
        115
      );
      if (!still.matches && hero.animate) {
        hero.hidden = false;
        hero.inert = true;
        hero.classList.add("depart");
        const fade = motion(
          hero,
          [
            { opacity: 1, transform: "none" },
            { opacity: 0, transform: "translateX(8%)" },
          ],
          240
        );
        const finish = () => {
          hero.hidden = scene !== "home";
          hero.inert = false;
          hero.classList.remove("depart");
        };
        if (fade) fade.onfinish = fade.oncancel = finish;
        else finish();
      }
    } else {
      motion(box, [{ transform: vector(before, after, before.w / after.w) }, { transform: "none" }], 425);
      const incoming = page.querySelector(".app");
      if (!still.matches) {
        last.inert = true;
        last.hidden = false;
        last.classList.add("outgoing");
        const fade = motion(last, [{ opacity: 1 }, { opacity: 0, transform: "translateY(-9px)" }], 185);
        if (fade)
          fade.onfinish = () => {
            last.hidden = true;
            last.classList.remove("outgoing");
          };
        else {
          last.hidden = true;
          last.classList.remove("outgoing");
        }
      }
      motion(
        page,
        [
          { opacity: 0, transform: "translateY(9px)" },
          { opacity: 1, transform: "none" },
        ],
        300,
        80
      );
      if (incoming && oldSpot) {
        const here = center(incoming);
        motion(incoming, [{ transform: vector(oldSpot, here, oldSpot.w / here.w) }, { transform: "none" }], 470);
      }
    }

    page.tabIndex = -1;
    page.focus({ preventScroll: true });
  }
  $("#get-mac").onclick = (e) => {
    if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    opener = e.currentTarget;
    $("#filename").textContent = opener.pathname.split("/").pop();
    show("file");
  };
  $("#back").onclick = () => show(path[path.indexOf(scene) - 1] || "home");
  all("[data-go]").forEach(
    (b) =>
      (b.onclick = (e) => {
        e.preventDefault();
        if (scene === "home") opener = b;
        show(b.dataset.go);
      })
  );
  all("[data-step]").forEach((b) => (b.onclick = () => show(b.dataset.step)));
  all("[data-kind]").forEach(
    (b) =>
      (b.onclick = () => {
        all("[data-kind]").forEach((k) => {
          k.setAttribute("aria-pressed", k === b);
          $("#" + k.dataset.kind).hidden = k !== b;
        });
      })
  );
  still.addEventListener("change", clearMotion);

  // 앱 화면은 보일 때만 받고 두 번 재생한다.
  const win = $(".win");
  let index = 0,
    timer,
    seen = false;
  function cycle() {
    clearInterval(timer);
    if (still.matches || !seen || document.hidden || index >= 6) return;
    timer = setInterval(() => {
      index++;
      const current = [0, 1, 2, 0, 1, 2, 1][index];
      win.querySelectorAll("picture").forEach((el, i) => el.classList.toggle("on", i === current));
      if (index === 6) clearInterval(timer);
    }, 2600);
  }
  new IntersectionObserver(([entry]) => stage.classList.toggle("paused", !entry.isIntersecting)).observe(stage);
  new IntersectionObserver(([entry]) => {
    seen = entry.isIntersecting;
    const tpl = win.querySelector("template");
    if (seen && tpl) {
      tpl.content
        .querySelectorAll("source")
        .forEach((el) => (el.media = document.documentElement.dataset.theme === "dark" ? "all" : "not all"));
      tpl.replaceWith(tpl.content);
    }
    cycle();
  }).observe(win);
  still.addEventListener("change", cycle);
  document.addEventListener("visibilitychange", cycle);
})();
