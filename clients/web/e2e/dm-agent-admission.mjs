// S1 stack validation; authored by #4792, never run by the individual worker.
// Requires a fresh local fixture: two humans in MOMO_DM_CHANNEL_ID, a callable
// unseated MOMO_DM_AGENT_HANDLE, no other pending cards in that DM.
// Credentials stay in env. Repeat with MOMO_COLOR_SCHEME=dark and
// MOMO_REDUCED_MOTION=reduce. Large text is a separate stack inspection.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { advanceToAccount } from "./advanceOnboarding.mjs";

const base = process.env.MOMO_WEB_BASE ?? "http://127.0.0.1:5173";
assert(
  ["127.0.0.1", "localhost"].includes(new URL(base).hostname),
  "use the isolated local stack"
);
const required = (key) => {
  const value = process.env[key];
  assert(value, `${key} is required`);
  return value;
};
const channelId = required("MOMO_DM_CHANNEL_ID").toLowerCase();
assert(/^[0-9a-f-]{36}$/.test(channelId), "fixture channel must be a UUID");
const handle = required("MOMO_DM_AGENT_HANDLE");
assert(/^[A-Za-z0-9_.-]+$/.test(handle), "fixture agent handle required");
const requester = {
  email: required("MOMO_DM_REQUESTER_EMAIL"),
  password: required("MOMO_DM_REQUESTER_PASSWORD"),
};
const peer = {
  email: required("MOMO_DM_PEER_EMAIL"),
  password: required("MOMO_DM_PEER_PASSWORD"),
};
const browser = await chromium.launch({ headless: true });
const contexts = [];
async function openDm(page) {
  await page
    .locator(`[data-sidebar-row][data-channel-id="${channelId}"]`)
    .first()
    .click();
  await page.getByTestId("composer-input").waitFor();
}
async function signIn(credentials) {
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: "ko-KR",
    colorScheme: process.env.MOMO_COLOR_SCHEME ?? "light",
    reducedMotion: process.env.MOMO_REDUCED_MOTION ?? "no-preference",
  });
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(base);
  await advanceToAccount(page);
  await page.getByTestId("login-email").fill(credentials.email);
  await page.getByTestId("login-password").fill(credentials.password);
  if (process.env.MOMO_WORKSPACE) {
    await page.getByTestId("login-workspace-toggle").click();
    await page.getByTestId("login-workspace").fill(process.env.MOMO_WORKSPACE);
  }
  await page.getByTestId("login-submit").click();
  await page.getByTestId("channel-list").waitFor();
  await openDm(page);
  return page;
}
try {
  const callerPage = await signIn(requester);
  const peerPage = await signIn(peer);
  await callerPage
    .getByTestId("composer-input")
    .fill(`@${handle} fixture request`);
  // 태그해도 입력칸은 조용하다. 부르기는 대화 가운데의 작은 줄이 묻는다.
  assert.equal(await callerPage.getByTestId("composer-dm-hint").count(), 0);
  await callerPage.getByTestId("composer-send").click();
  const card = (page, state) =>
    page
      .locator(`[data-testid="agent-call-line"][data-call-state="${state}"]`)
      .last();
  await card(callerPage, "waiting").waitFor();
  await card(peerPage, "asking").waitFor();
  assert.match(
    await card(peerPage, "asking").textContent(),
    /들어온 뒤의 글과 부른 글 하나만 봐요/
  );
  assert.equal(
    await card(callerPage, "waiting")
      .locator('[data-decision="approve"]')
      .count(),
    0,
    "inviter cannot decide for the peer"
  );
  await card(peerPage, "asking").locator('[data-decision="approve"]').click();
  await peerPage
    .getByText(/들어왔어요/)
    .last()
    .waitFor();
  const agents = peerPage.getByTestId("dm-agents-trigger");
  await agents.waitFor();
  assert.equal(await agents.getAttribute("aria-label"), "에이전트 1");
  await agents.click();
  await peerPage.getByTestId("dm-agents-evict").click();
  // 확정은 서고 나서 500ms 동안 눌림을 받지 않는다(CONFIRM_ARM_MS).
  await peerPage.waitForTimeout(700);
  await peerPage.getByTestId("dm-agent-evict-confirm").click();
  await peerPage
    .getByText(/내보냈어요/)
    .last()
    .waitFor();
  await agents.waitFor({ state: "detached" });
  await peerPage.getByTestId("dm-agents-plus").waitFor();
  console.log(
    "PASS: quiet composer, exact human controls, agent count in the header, participant removal"
  );
} finally {
  await Promise.all(contexts.map((context) => context.close()));
  await browser.close();
}
