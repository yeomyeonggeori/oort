// oort 내려받기 페이지: 칩 고르기 · 복사 · 언어 메뉴와 기억 (#5562 · #8171). 라이브러리 없음.
(function () {
  "use strict";
  var KEY = "oort.site.lang";

  const mode = document.getElementById("mode");
  if (mode) {
    const root = document.documentElement;
    const apply = dark => {
      root.dataset.theme = dark ? "dark" : "light";
      mode.setAttribute("aria-label", dark ? mode.dataset.light : mode.dataset.dark);
      document.querySelectorAll(".win source").forEach(el => el.media = dark ? "all" : "not all");
    };
    const follow = () => apply(systemTheme.matches);
    follow();
    systemTheme.addEventListener("change", follow);
    mode.onclick = () => {
      systemTheme.removeEventListener("change", follow);
      apply(root.dataset.theme !== "dark");
    };
  }

  const select = document.getElementById("chip");
  if (select) {
    const mac = document.getElementById("get-mac");
    const arm = mac.href;
    let picked = false;
    function choose(chip) {
      select.value = chip;
      mac.href = chip === "x64" ? mac.dataset.x64 : arm;
    }
    select.onpointerdown = select.onkeydown = () => { picked = true; };
    select.onchange = () => { picked = true; choose(select.value); };
    choose(select.value);
    navigator.userAgentData?.getHighEntropyValues?.(["architecture"]).then(({architecture}) => {
      if (!picked && architecture === "x86") choose("x64");
    }).catch(() => {});
  }

  for (const button of document.querySelectorAll("[data-copy]")) {
    const label = button.querySelector("span"), first = label.textContent;
    let timer;
    label.setAttribute("aria-live", "polite");
    button.onclick = async () => {
      const text = button.dataset.copy || button.previousElementSibling.textContent;
      if (button.id === "sendMac" && navigator.share) {
        try { await navigator.share({url: text}); return; }
        catch (err) { if (err.name === "AbortError") return; }
      }
      try {
        await navigator.clipboard.writeText(text);
        label.textContent = button.dataset.copied;
        clearTimeout(timer);
        timer = setTimeout(() => label.textContent = first, 1800);
      } catch {
        clearTimeout(timer);
        label.textContent = first;
        // 직접 선택할 수 있도록 설치 글을 선택하거나 주소를 표시한다.
        if (button.dataset.copy) {
          label.textContent = text;
          label.style.userSelect = "all";
        }
        getSelection().selectAllChildren(button.dataset.copy ? label : button.previousElementSibling);
      }
    };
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
