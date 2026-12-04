# Desktop shell e2e (spike, #6285)

WebdriverIO + `@wdio/tauri-service` (provider `embedded`) driving the real oort window of a build made with
`--features e2e`. Not wired into CI. Merge decision: see the spike report.

## What is (and is not) in the app

- Cargo feature `e2e` (off by default) adds `tauri-plugin-wdio-webdriver` and nothing else.
- `src/lib.rs` registers it only when the process is started with `TAURI_WEBDRIVER_PORT` set to a port (the plugin's
  own `init()` would bind 4445 without it). The server listens on 127.0.0.1 only.
- No capability file mentions it: the plugin has no IPC commands. `tauri-plugin-wdio` (execute / mock) and the page
  script are NOT added, so `browser.tauri.execute()` and `browser.tauri.mock()` do not work; plain WebDriver does.
- `keychain.rs` files an e2e build's items under `app.momo.desktop.e2e`, never under the shipped service name.

## Run

```sh
export CARGO_TARGET_DIR=<scratch dir> CARGO_PROFILE_DEV_DEBUG=0 CARGO_INCREMENTAL=0
npm --prefix clients/web ci && npm --prefix clients/web run build        # frontendDist
cd clients/desktop/src-tauri
TAURI_CONFIG='{"identifier":"app.momo.desktop.e2e","productName":"oort-e2e"}' \
  cargo build --features e2e,tauri/custom-protocol
cp "$CARGO_TARGET_DIR/debug/momo-desktop" "$CARGO_TARGET_DIR/debug/oort-e2e"   # own process name, own WebKit/Caches folders
cd ../e2e && npm ci
MOMO_E2E_APP="$CARGO_TARGET_DIR/debug/oort-e2e" MOMO_E2E_PORT=43817 npx wdio run wdio.conf.mjs
```

`tauri/custom-protocol` makes the binary serve the embedded `web/dist` (the Tauri CLI adds it; a bare `cargo build`
would load `devUrl` instead).
