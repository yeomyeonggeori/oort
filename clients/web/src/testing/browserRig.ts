import { mkdtempSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Browser, Page } from "playwright";
import type { EngineName } from "@/design/appearance/compileTokensTestKit";

const WEB_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

export interface SpaOriginHandle {
  readonly origin: string;
  readonly isDist: boolean;
  close(): Promise<void>;
}

export interface StaticAsset {
  readonly body: string | Buffer;
  readonly contentType: string;
  readonly cacheControl?: string;
}

export interface StaticServerHandle {
  readonly origin: string;
  close(): Promise<void>;
}

/**
 * Playwright 브라우저를 연다. 러너가 공용 Chromium 서버(`MOMO_PW_WS_CHROMIUM`)를 띄웠으면
 * 그쪽에 붙어 프로세스 기동 비용을 줄이고, WebKit이나 단독 실행에서는 직접 띄운다.
 */
export async function acquireBrowser(
  engine: EngineName,
  options?: { timeout?: number }
): Promise<Browser> {
  const timeout = options?.timeout ?? 60_000;
  const playwright = await import("playwright");
  if (engine === "chromium") {
    const wsEndpoint = process.env.MOMO_PW_WS_CHROMIUM?.trim();
    if (wsEndpoint) {
      try {
        return await playwright.chromium.connect(wsEndpoint, { timeout });
      } catch {
        // 공용 서버에 닿지 않으면 단독 브라우저로 돌아간다.
      }
    }
  }
  return playwright[engine].launch({ headless: true, timeout });
}

/**
 * 앱 SPA 주소를 돌려준다. 러너가 `dist/` 정적 서버(`MOMO_BROWSER_APP_ORIGIN`)를 띄웠으면
 * 그대로 나눠 쓰고, 단독 실행이나 `fallbackOnly`일 때는 로컬 Vite 개발 서버를 띄운다.
 */
export async function acquireSpaOrigin(options?: {
  logLevel?: "silent" | "error" | "warn" | "info";
  fallbackOnly?: boolean;
}): Promise<SpaOriginHandle> {
  if (!options?.fallbackOnly) {
    const sharedOrigin = process.env.MOMO_BROWSER_APP_ORIGIN?.trim();
    if (sharedOrigin) {
      return {
        origin: sharedOrigin,
        isDist: true,
        close: async () => {},
      };
    }
  }

  const cacheDir = mkdtempSync(join(tmpdir(), "oort-spa-vite-"));
  const { createServer } = await import("vite");
  const vite = await createServer({
    root: WEB_ROOT,
    cacheDir,
    logLevel: options?.logLevel ?? "error",
    appType: "spa",
    server: { middlewareMode: true, hmr: false, ws: false },
  });
  const http: Server = createHttpServer((req, res) => vite.middlewares(req, res));
  await new Promise<void>((resolveListen) => http.listen(0, "127.0.0.1", resolveListen));
  const address = http.address();
  if (!address || typeof address === "string") {
    await vite.close();
    rmSync(cacheDir, { recursive: true, force: true });
    throw new Error("브라우저 시험 포트가 없어요");
  }
  const origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    isDist: false,
    close: async () => {
      http.closeAllConnections?.();
      await new Promise<void>((resolveClose) => http.close(() => resolveClose()));
      await vite.close();
      rmSync(cacheDir, { recursive: true, force: true });
    },
  };
}

/**
 * esbuild 하네스 JS/CSS와 HTML을 로컬 HTTP로 내보내 브라우저 캐시를 활용한다.
 */
export async function serveStaticAssets(
  handler: Record<string, StaticAsset> | ((pathname: string, url: URL) => StaticAsset | null)
): Promise<StaticServerHandle> {
  const resolveAsset =
    typeof handler === "function"
      ? handler
      : (pathname: string) => handler[pathname] ?? null;

  const server: Server = createHttpServer((req, res) => {
    let url: URL;
    try {
      url = new URL(req.url ?? "/", "http://127.0.0.1");
    } catch {
      res.writeHead(400).end();
      return;
    }
    const asset = resolveAsset(url.pathname, url);
    if (!asset) {
      res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8" }).end("not found");
      return;
    }
    const cacheControl =
      asset.cacheControl ??
      (asset.contentType.startsWith("text/html") ? "no-store" : "public, max-age=3600, immutable");
    res.writeHead(200, {
      "Content-Type": asset.contentType,
      "Cache-Control": cacheControl,
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    res.end(asset.body);
  });

  await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("정적 자산 서버 포트가 없어요");
  }
  return {
    origin: `http://127.0.0.1:${address.port}`,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    },
  };
}

/** 열려 있는 페이지의 밝게/어둡게 스킴을 컨텍스트 재생성 없이 전환한다. */
export async function setColorScheme(page: Page, scheme: "light" | "dark"): Promise<void> {
  await page.emulateMedia({ colorScheme: scheme });
  await page.evaluate((nextScheme) => {
    document.documentElement.setAttribute("data-theme", nextScheme);
    return new Promise<void>((resolveFrame) =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))
    );
  }, scheme);
}
