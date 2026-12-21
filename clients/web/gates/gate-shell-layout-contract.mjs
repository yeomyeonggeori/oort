import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

/**
 * Build inside the gate executable, then verify that the build produced its
 * entry point. Awaiting this before preview is the load-bearing part: a failed
 * build must never fall through to an existing dist from another source tree.
 */
async function runNpmBuild(webRoot) {
  const npm = process.platform === "win32" ? "npm.cmd" : "npm";
  await new Promise((resolveBuild, rejectBuild) => {
    const child = spawn(npm, ["run", "build"], {
      cwd: webRoot,
      stdio: "inherit",
    });
    child.once("error", (error) => {
      rejectBuild(new Error(`gate:shell exact-source build could not start: ${error.message}`));
    });
    child.once("close", (code, signal) => {
      if (code === 0) {
        resolveBuild();
        return;
      }
      const outcome = signal ? `signal ${signal}` : `exit ${code ?? "unknown"}`;
      rejectBuild(new Error(`gate:shell exact-source build failed (${outcome})`));
    });
  });
}

export async function buildExactSourceBeforePreview({
  webRoot,
  runBuild = runNpmBuild,
}) {
  await runBuild(webRoot);
  if (!existsSync(resolve(webRoot, "dist/index.html"))) {
    throw new Error("dist/index.html is missing after gate:shell exact-source build");
  }
}

/**
 * Read the focus contract from the CSS source of truth instead of copying its
 * value into the Playwright gate. The visual rule is relational: the outline
 * is inset by exactly its own width. A positive/outset offset is therefore a
 * contract error even if a fixture and a stale bundle happen to agree on it.
 */
export function parseInsetFocusRingContract(css) {
  const block = css.match(/@utility\s+focus-ring\s*\{(?<body>[^}]*)\}/s)?.groups?.body;
  if (!block) throw new Error("focus-ring utility is missing from tokens.css");

  const width = Number(block.match(/outline:\s*(?<value>\d+(?:\.\d+)?)px\s+solid\b/)?.groups?.value);
  const offset = Number(
    block.match(/outline-offset:\s*(?:var\(--focus-ring-offset,\s*)?(?<value>-?\d+(?:\.\d+)?)px\)?\s*;/)?.groups?.value
  );
  if (!Number.isFinite(width) || !Number.isFinite(offset) || width <= 0) {
    throw new Error("focus-ring utility must declare a positive px outline and px offset");
  }
  if (offset !== -width) {
    throw new Error(
      `focus-ring must be inset by its width (outline ${width}px, offset ${offset}px)`
    );
  }

  return {
    outlineWidth: `${width}px`,
    outlineOffset: `${offset}px`,
  };
}

export function matchesInsetFocusRing(measurement, contract) {
  return (
    measurement?.outlineWidth === contract.outlineWidth &&
    measurement?.outlineOffset === contract.outlineOffset
  );
}

/**
 * Verify that an element's DOMRect stays inside the viewport on BOTH axes.
 * Comparing only top/bottom misses horizontal clipping where an element has no
 * internal overflow yet is cut off at the left/right edge of the window.
 */
export function isRectWithinViewport(rect, viewport) {
  if (!rect || !viewport) return false;
  return (
    rect.top >= 0 &&
    rect.bottom <= viewport.height + 1 &&
    rect.left >= 0 &&
    rect.right <= viewport.width + 1
  );
}

/**
 * Verify that an element's DOMRect stays inside a container's DOMRect on BOTH
 * axes (vertical + horizontal).
 */
export function isRectWithinBounds(rect, container) {
  if (!rect || !container) return false;
  return (
    rect.top >= container.top &&
    rect.bottom <= container.bottom &&
    rect.left >= container.left &&
    rect.right <= container.right
  );
}

function roundRectBox(rect) {
  return {
    top: Math.round(rect.top),
    bottom: Math.round(rect.bottom),
    left: Math.round(rect.left),
    right: Math.round(rect.right),
  };
}

export function evaluatePluginScopeConsentLayout(raw) {
  if (!raw || raw.missing === true) return { missing: true };
  const { viewport, panelRect, scrollportRect, titleRect, installationSignalRect } = raw;
  const { headerIconRect, headerIconChildRect, descriptionRect, badgeRect, buttonRects } = raw;
  const inViewport = (rect) => isRectWithinViewport(rect, viewport);
  const inPanel = (rect) => isRectWithinBounds(rect, panelRect);
  return {
    panel: roundRectBox(panelRect),
    panelInViewport: inViewport(panelRect),
    titleRect: roundRectBox(titleRect),
    buttonRects: buttonRects.map(roundRectBox),
    scrollportOverflowY: raw.scrollportOverflowY,
    scrollportScrolls: raw.scrollportScrolls,
    scrollTop: raw.scrollTop,
    scrollportTabIndex: raw.scrollportTabIndex,
    scrollportRole: raw.scrollportRole,
    titleInViewport: inViewport(titleRect),
    titleInPanel: inPanel(titleRect),
    installationSignalText: raw.installationSignalText,
    installationSignalInViewport: inViewport(installationSignalRect),
    installationSignalInPanel: inPanel(installationSignalRect),
    headerIconText: raw.headerIconText,
    headerIconFits:
      headerIconRect.width > 0 &&
      headerIconRect.height > 0 &&
      raw.headerIconScrollWidth <= raw.headerIconClientWidth &&
      raw.headerIconScrollHeight <= raw.headerIconClientHeight &&
      (!headerIconChildRect ||
        (headerIconChildRect.left >= headerIconRect.left - 1 &&
          headerIconChildRect.right <= headerIconRect.right + 1 &&
          headerIconChildRect.top >= headerIconRect.top - 1 &&
          headerIconChildRect.bottom <= headerIconRect.bottom + 1)) &&
      inViewport(headerIconRect) &&
      inPanel(headerIconRect),
    descriptionInHeader: raw.descriptionInHeader,
    descriptionText: raw.descriptionText,
    descriptionFits:
      descriptionRect.width > 0 &&
      descriptionRect.height > 0 &&
      raw.descriptionScrollWidth <= raw.descriptionClientWidth + 1 &&
      raw.descriptionScrollHeight <= raw.descriptionClientHeight + 1 &&
      raw.descriptionTextOverflow !== "ellipsis" &&
      inViewport(descriptionRect) &&
      inPanel(descriptionRect),
    firstBadgeText: raw.firstBadgeText,
    firstBadgesVisible:
      isRectWithinBounds(badgeRect, scrollportRect) &&
      inViewport(badgeRect) &&
      inPanel(badgeRect),
    contactCopyHonest: raw.contactCopyHonest,
    buttonsInViewport: buttonRects.every(inViewport),
    buttonsInPanel: buttonRects.every(inPanel),
  };
}

export function evaluateGithubScopeConsentLayout(raw) {
  if (!raw || raw.missing === true) return { missing: true };
  const { viewport, panelRect, titleRect, confirmRect, scrollportRect, badgeRect, toolsRect } = raw;
  const inViewport = (rect) => isRectWithinViewport(rect, viewport);
  const inPanel = (rect) => isRectWithinBounds(rect, panelRect);
  return {
    title: raw.title,
    panelInViewport: inViewport(panelRect),
    titleVisible: inPanel(titleRect) && inViewport(titleRect),
    confirmVisible: inPanel(confirmRect) && inViewport(confirmRect),
    firstBadgeText: raw.firstBadgeText,
    firstBadgesVisible:
      isRectWithinBounds(badgeRect, scrollportRect) &&
      inPanel(badgeRect) &&
      inViewport(badgeRect),
    badgesBeforeTools: badgeRect.bottom <= toolsRect.top + 0.5,
    toolNameCount: raw.toolNameCount,
    toolsLineHeight: Math.round(toolsRect.height),
  };
}
