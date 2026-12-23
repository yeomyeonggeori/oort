// oort 내려받기 페이지: 칩 고르기 · 복사 · 언어 메뉴와 기억 (#5562 · #8171). 라이브러리 없음.
(function () {
  "use strict";
  var KEY = "oort.site.lang";

  // 칩: 단추 둘 가운데 하나. Chromium 이 알려 주는 architecture 만 믿고, 모르면 Apple Silicon 그대로다.
  var main = document.getElementById("get-mac");
  var chips = document.querySelectorAll("[data-chips] button");
  function setChip(chip) {
    if (!main) return;
    main.setAttribute("href", main.getAttribute(chip === "x64" ? "data-x64" : "data-arm"));
    for (var i = 0; i < chips.length; i++) chips[i].setAttribute("aria-pressed", chips[i].getAttribute("data-chip") === chip ? "true" : "false");
  }
  var picked = false;
  for (var c = 0; c < chips.length; c++) {
    chips[c].addEventListener("click", function (e) { picked = true; setChip(e.currentTarget.getAttribute("data-chip")); });
  }
  try {
    var uad = navigator.userAgentData;
    if (main && uad && uad.getHighEntropyValues) {
      uad.getHighEntropyValues(["architecture"]).then(function (v) {
        if (picked || !v) return;
        if (v.architecture === "x86") setChip("x64");
        else if (v.architecture === "arm") setChip("arm");
      }, function () {});
    }
  } catch (e) { /* 칩을 모르면 기본값 그대로 */ }

  // 복사: 되면 단추가 잠깐 「복사했어요」라고 말하고, 막혔으면 복사할 글을 그대로 보인다(손으로 고를 수 있게).
  function copyOld(text) {
    var area = document.createElement("textarea");
    area.value = text;
    area.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(area);
    area.select();
    var ok = false;
    try { ok = document.execCommand("copy"); } catch (e) { ok = false; }
    area.remove();
    return ok;
  }
  var copies = document.querySelectorAll("[data-copy]");
  for (var p = 0; p < copies.length; p++) {
    (function (button) {
      var label = button.querySelector("span");
      var first = label.textContent;
      var timer = 0;
      label.setAttribute("aria-live", "polite");
      function say(ok, text) {
        label.textContent = ok ? button.getAttribute("data-copied") : text;
        clearTimeout(timer);
        if (ok) timer = setTimeout(function () { label.textContent = first; }, 1800);
      }
      button.addEventListener("click", function () {
        var text = button.getAttribute("data-copy");
        if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(function () { say(true); }, function () { button.focus(); say(copyOld(text), text); });
        else say(copyOld(text), text);
      });
    })(copies[p]);
  }

  // 펼침 하나만 열린다. 바깥을 누르거나 Escape 면 닫힌다.
  var open = null;
  function close(focusBack) {
    if (!open) return;
    var o = open;
    open = null;
    o.panel.hidden = true;
    o.button.setAttribute("aria-expanded", "false");
    if (focusBack) o.button.focus();
  }
  function show(button, panel) {
    close(false);
    panel.hidden = false;
    button.setAttribute("aria-expanded", "true");
    open = { button: button, panel: panel };
  }
  document.addEventListener("click", function (e) {
    if (open && !open.panel.contains(e.target) && !open.button.contains(e.target)) close(false);
  });
  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && open) { e.preventDefault(); close(true); }
  });
  // 포커스가 판과 그 단추 밖으로 나가면(Tab 으로 빠져나가면) 닫는다.
  document.addEventListener("focusin", function (e) {
    if (open && !open.panel.contains(e.target) && !open.button.contains(e.target)) close(false);
  });

  // 언어 메뉴: 링크 목록을 펼친다. 고른 언어는 기억한다(저장소가 막혀도 링크는 그대로 간다).
  var pops = document.querySelectorAll("[data-pop]");
  for (var k = 0; k < pops.length; k++) {
    (function (pop) {
      var button = pop.querySelector("button");
      var panel = pop.querySelector(".menu");
      button.addEventListener("click", function () {
        if (open && open.panel === panel) close(false);
        else show(button, panel);
      });
    })(pops[k]);
  }
  var langLinks = document.querySelectorAll("a[data-lang]");
  for (var m = 0; m < langLinks.length; m++) {
    langLinks[m].addEventListener("click", function (e) {
      try { localStorage.setItem(KEY, e.currentTarget.getAttribute("data-lang")); } catch (err) { /* 기억 못 해도 이동은 한다 */ }
    });
  }
})();
