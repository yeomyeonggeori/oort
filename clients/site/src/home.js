// 첫 장의 스크롤 장면 (#8171): 행성이 다가오고(--a) 앱 화면이 내려앉는다(--b). 라이브러리 없음.
// 움직임 줄이기면 아무것도 하지 않는다(flat.css 가 위에서 아래로 펼친다).
(function () {
  "use strict";
  var trip = document.querySelector(".trip");
  var stage = document.querySelector(".stage");
  var sit = document.querySelector(".sit");
  var shots = document.querySelectorAll(".win picture");
  if (!trip || !stage || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

  function clamp(x) { return Math.min(1, Math.max(0, x)); }
  function goal() { return clamp((window.scrollY - trip.offsetTop) / Math.max(1, trip.offsetHeight - window.innerHeight)); }
  function put(p) {
    var a = clamp(p / .5);
    var b = clamp(window.innerWidth <= 760 ? (p - .05) / .7 : (p - .17) / .6);
    stage.style.setProperty("--a", (a * a * (3 - 2 * a)).toFixed(4));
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
