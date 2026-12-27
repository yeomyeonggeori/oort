// What the page works out by itself (ADR-0243 D1 · D2 · D8, #4253). The core's joinPageScripts.test.ts reads these
// addresses with the app's own readers; join-page-scripts.json holds the digest of this file.

// Every address of this invite. The one the page was opened at is the server's, whatever the server believes its name
// to be (D1).
function addressesOf({ origin, protocol, host }, code) {
  return {
    link: origin + "/join?code=" + code,
    app: "oort://join?server=" + encodeURIComponent(origin) + (code ? "&code=" + code : ""),
    server: protocol === "https:" ? host : origin,
  };
}

// The day the invite is over, where its reader is: the page came with the day it is over where its maker was. The zone
// is the browser's own unless one is named.
function untilHere({ until, ends }, language, timeZone) {
  const day = new Intl.DateTimeFormat(language, { month: "long", day: "numeric", timeZone }).format(new Date(ends));
  return until.replace("{day}", () => day);
}
