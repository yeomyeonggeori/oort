// Launch -> first screen -> one input. No server is needed: with nothing stored the shell opens on
// the server-address screen (onboarding D0), which is as far as this spike goes.
describe("oort desktop shell, first launch", () => {
  before(async () => {
    // Only the WebDriver server is built in (no tauri-plugin-wdio, no page script), so the service
    // cannot list windows over IPC. Naming the one window up front stops it from asking before
    // every element command (each ask waits 5 s).
    await browser.tauri.switchWindow("main");
  });

  it("shows the server-address screen", async () => {
    const welcome = await browser.$('[data-testid="onboarding-welcome"]');
    await welcome.waitForDisplayed({ timeout: 30000 });
    expect(await welcome.isDisplayed()).toBe(true);
  });

  it("takes typed text in the server box", async () => {
    const box = await browser.$('[data-testid="connect-entry"]');
    await box.waitForDisplayed();
    await box.setValue("team.example.test");
    expect(await box.getValue()).toBe("team.example.test");
  });
});
