// Desktop shell e2e (#6285 spike): WebdriverIO drives the REAL oort window of a build made with
// `--features e2e` (embedded WebDriver server, provider 'embedded'). Nothing here runs in CI.
//
//   MOMO_E2E_APP   absolute path to the e2e binary (required; see README.md)
//   MOMO_E2E_PORT  embedded driver port (default 43817, a high port on purpose)
export const config = {
  runner: "local",
  specs: ["./specs/**/*.spec.mjs"],
  maxInstances: 1,
  services: [
    [
      "@wdio/tauri-service",
      {
        driverProvider: "embedded",
        embeddedPort: Number(process.env.MOMO_E2E_PORT || 43817),
      },
    ],
  ],
  capabilities: [
    {
      browserName: "tauri",
      "tauri:options": { application: process.env.MOMO_E2E_APP },
    },
  ],
  logLevel: "warn",
  waitforTimeout: 15000,
  connectionRetryTimeout: 90000,
  connectionRetryCount: 1,
  framework: "mocha",
  reporters: ["spec"],
  mochaOpts: { ui: "bdd", timeout: 60000 },
};
