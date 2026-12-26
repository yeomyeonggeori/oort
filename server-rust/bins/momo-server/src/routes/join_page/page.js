// What the invite page does once it is open (ADR-0243 D8, #4253). As it is sent, it says who invites and until when and has
// the one way in every device has; this adds the ways this device has. Nothing here goes anywhere by itself (I-8): every
// address below is behind something a person presses, and an app that did not open is not guessed at.
const at = (id) => document.getElementById(id);
const told = JSON.parse(at("told").textContent);
const device = deviceOf({ agent: navigator.userAgent, platform: (navigator.userAgentData || navigator).platform || "", touches: navigator.maxTouchPoints });

const { link, app: appLink, server } = addressesOf(location, told.code);
const copies = { server, code: told.code, link };

const ways = at("ways");
/** A copy of one of the pieces the page came with. */
const piece = (name) => {
  const made = at("piece-" + name).content.cloneNode(true);
  for (const one of made.querySelectorAll("[data-only]")) if (one.dataset.only !== device) one.remove();
  for (const one of made.querySelectorAll("[data-app]")) one.href = appLink;
  for (const one of made.querySelectorAll("[data-server]")) one.textContent = copies.server;
  return made;
};

/** Brings what a press has just added into sight, and no further. */
const show = (one) => one.scrollIntoView({ block: "nearest" });

function drawCode(tile) {
  const modules = qrModules(link);
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", modules.flatMap((row, y) => row.map((dark, x) => (dark ? "M" + x + " " + y + "h1v1h-1z" : ""))).join(""));
  tile.setAttribute("viewBox", "0 0 " + modules.length + " " + modules.length);
  tile.append(path);
}

let asking;
/** The app was asked to open. Whether it did, nobody tells a page, so what to do if it did not is simply there. */
function asked() {
  clearTimeout(asking);
  asking = setTimeout(() => {
    if (at("tried") || !at("piece-tried-" + device)) return;
    ways.prepend(piece("tried-" + device));
    show(at("tried"));
    at("say").textContent = at("tried").querySelector("b").textContent;
    document.querySelector(".cometto").dataset.mood = "idle";
  }, 700);
}

/** The app is on its way from another tab; what is left to do is here, in order. */
function gone(pressed) {
  const apps = pressed.closest(".app-ways") || ways.querySelector(".app-ways");
  clearTimeout(asking);
  if (at("tried")) at("tried").remove();
  // Pressed from "it did not open", the steps may be there already. What was pressed is gone: whoever uses the keys goes on
  // from the steps either way.
  if (apps) apps.replaceWith(piece("steps-" + device));
  at("steps").focus({ preventScroll: true });
  show(at("steps"));
}

async function copy(button) {
  const text = copies[button.dataset.copy];
  let done = false;
  try {
    await navigator.clipboard.writeText(text);
    done = true;
  } catch {
    // An address without https and some messengers' browsers have no clipboard: the old way, from a field nobody sees.
    const field = document.createElement("textarea");
    field.value = text;
    field.readOnly = true;
    field.className = "said";
    button.after(field);
    field.select();
    field.setSelectionRange(0, text.length);
    done = document.execCommand("copy");
    field.remove();
    button.focus({ preventScroll: true });
  }
  if (!done) {
    // Then the address itself, to be taken by hand.
    if (button.nextElementSibling?.dataset.byHand === undefined) {
      const shown = document.createElement("p");
      shown.className = "note";
      shown.dataset.byHand = "";
      shown.textContent = text;
      button.after(shown);
    }
    return;
  }
  const label = button.querySelector("[data-label]");
  if (button.dataset.copied !== undefined) return;
  const before = label.textContent;
  button.dataset.copied = "";
  label.textContent = told.copied;
  at("say").textContent = told.copied;
  setTimeout(() => {
    delete button.dataset.copied;
    label.textContent = before;
    at("say").textContent = "";
  }, 1800);
}

document.addEventListener("click", (event) => {
  const pressed = event.target.closest("a, button");
  if (!pressed) return;
  const { dataset } = pressed;
  if (dataset.app !== undefined) asked();
  else if (dataset.get !== undefined) gone(pressed);
  else if (dataset.copy) copy(pressed);
  else if (dataset.fold) {
    const fold = at(dataset.fold);
    fold.hidden = !fold.hidden;
    pressed.setAttribute("aria-expanded", String(!fold.hidden));
    if (!fold.hidden) show(fold);
  }
});

for (const one of document.querySelectorAll("[data-server]")) one.textContent = copies.server;
if (told.ends) at("until").textContent = untilHere(told, document.documentElement.lang);

const name = document.querySelector(".name");
if (name && name.scrollWidth > name.clientWidth + 1) name.replaceWith(piece("oort"));

if (device !== "other") {
  const web = at("web");
  const app = piece(device);
  const tile = app.querySelector(".tile > svg");
  if (tile) drawCode(tile);
  // The first of the ways is the one that works for everybody here (D8): the piece says whether that is still the web.
  if (app.querySelector(".first")) {
    web.classList.remove("first");
    web.before(app);
  } else {
    web.after(app);
  }
  if (told.code) ways.append(piece("more"));
}
