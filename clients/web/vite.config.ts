import { defineConfig, type Plugin, type Rollup } from "vite";
import react from "@vitejs/plugin-react";
import tailwind from "@tailwindcss/vite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import path from "node:path";

// Tauri expects a fixed dev port and does not want Vite to obscure Rust errors.
// The desktop shell (clients/desktop) loads this exact dev server, so the same
// bundle runs in the browser and inside the WKWebView — the "one codebase"
// proof for ADR-0133.
const host = process.env.TAURI_DEV_HOST;

// Same-origin REST by design (ADR-0119 D1-A / ADR-0110): the browser talks to a
// relative /v1, and the dev/preview server proxies it to momowebqa so there is
// no CORS (the momowebqa REST server emits none). Port 5173 is the origin
// Centrifugo whitelists for local dev (infra/centrifugo.json client
// allowed_origins), so the realtime WS — dialed at the login-returned address,
// never derived — is accepted. The proxy target is overridable for other envs.
const proxyTarget = process.env.MOMO_PROXY_TARGET || "http://127.0.0.1:28000";
const proxy = {
  "/v1": { target: proxyTarget, changeOrigin: true },
  "/health": { target: proxyTarget, changeOrigin: true },
};

// Used only by `gates/gate-csp.mjs`: it serves the production `dist/` through
// Vite preview with the desktop shell policy read from tauri.conf.json. Keeping
// the value out of this file means the gate cannot drift from the packaged CSP.
const cspGateHeader = process.env.MOMO_CSP_GATE_HEADER;

/**
 * 서비스 워커를 빌드 끝에서 찍어낸다 (goal B10).
 *
 * `public/`에 그냥 두지 않는 이유는 하나다: 거기 있는 파일은 빌드마다 **바이트가
 * 같다**. 브라우저는 sw.js를 바이트로 비교해서 업데이트를 판단하므로, 정적
 * 워커는 배포를 해도 자기가 낡았다는 사실을 영영 모른다. 여기서 두 자리를
 * 채우면 그 문제가 사라진다.
 *
 *   __MOMO_BUILD_ID__      번들 파일 이름(내용 해시 포함)에서 뽑은 값. 앱이
 *                          바뀌면 바뀌고, 안 바뀌면 그대로다. 그래서 빌드는
 *                          재현 가능한 채로 남고, 같은 소스를 두 번 빌드해도
 *                          쓸데없는 워커 업데이트가 생기지 않는다.
 *   __MOMO_SHELL_ASSETS__  설치 때 미리 받아 둘 셸. 문서와 진입 청크, 로그인한
 *                          사람의 첫 화면(셸 · 채널, #8029), 거기서 처음
 *                          누를 때 받는 판과 창, 그 청크들이 정적으로 부르는
 *                          청크, 그리고 CSS. 지연 로드되는
 *                          나머지(설정 · AI 화면, xterm, LiveKit)는 일부러 뺀다:
 *                          쓰지도 않을 수 있는 수백 KB를 설치 순간에 내려받게
 *                          하는 것은 콜드 스타트를 줄이는 것이 아니라 늘리는 일이다.
 *   __MOMO_LOCALE_ASSETS__ 언어마다 사전 청크 하나. 사전이 없으면 첫 화면이 서지
 *                          않으므로 워커가 이 기기의 언어 것 하나를 함께 받는다.
 */
function momoServiceWorker(): Plugin {
  const source = path.resolve(__dirname, "src/features/pwa/sw.js");
  return {
    name: "momo-service-worker",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      const template = readFileSync(source, "utf8");
      const chunks = Object.values(bundle).filter((file) => file.type === "chunk");
      const holding = (module: string) => chunks.find((chunk) => chunk.moduleIds.some((id) => id.endsWith(module)));
      const roots = [
        chunks.find((chunk) => chunk.isEntry),
        holding("/src/app/AppShell.tsx"),
        holding("/src/features/channels/ChannelRoute.tsx"),
      ];
      // `/theme-boot.js`는 번들 그래프에 없다: public/의 정적 파일이라 진입 청크가
      // import하지 않는다. 그래도 셸에 속한다. 그 파일이 오지 못하면 저장된 테마가
      // 첫 페인트에 적용되지 않고, 홈 화면 앱의 콜드 스타트는 정확히 네트워크가
      // 없을 수 있는 그 순간이다. 이름에 내용 해시가 없지만 캐시가 빌드마다 통째로
      // 갈리므로(CACHE = oort-shell-${BUILD_ID}) 낡을 창은 생기지 않는다.
      const shell = new Set(["/index.html", "/theme-boot.js"]);
      const add = (chunk: Rollup.OutputChunk | undefined) => {
        if (!chunk || shell.has(`/${chunk.fileName}`)) return;
        shell.add(`/${chunk.fileName}`);
        for (const css of chunk.viteMetadata?.importedCss ?? []) shell.add(`/${css}`);
        for (const name of chunk.imports) add(chunks.find((other) => other.fileName === name));
      };
      roots.forEach(add);
      // 처음 누를 때 받는 판과 창(`app/pressedParts.ts`, #8029). 전에는 셸 묶음 안에 있어 함께 받던 것이다: 빼면 처음 연 뒤 망이 끊긴 사람이
      // 스레드를 열지 못한다.
      const pressed = [...this.getModuleIds()].find((id) => id.endsWith("/src/app/pressedParts.ts"));
      for (const lazy of (pressed && this.getModuleInfo(pressed)?.importedIds) || []) {
        for (const part of this.getModuleInfo(lazy)?.dynamicallyImportedIds ?? []) add(chunks.find((chunk) => chunk.moduleIds.includes(part)));
      }
      const locales = Object.fromEntries(["ko-KR", "en-US"].flatMap((locale) => {
        const chunk = holding(`/i18n/generated/${locale}.ts`);
        return chunk ? [[locale, `/${chunk.fileName}`]] : [];
      }));

      // 빌드 아이덴티티는 산출물 이름 전체 + 워커 템플릿 자신이다. 파일 이름에
      // 내용 해시가 들어 있으므로 앱 코드가 바뀌면 여기가 바뀌고, 워커 자체를
      // 고쳐도 바뀐다.
      const buildId = createHash("sha256")
        .update(Object.keys(bundle).sort().join("\n"))
        .update(template)
        .digest("hex")
        .slice(0, 12);

      this.emitFile({
        type: "asset",
        fileName: "sw.js",
        source: template
          .replace("__MOMO_BUILD_ID__", buildId)
          .replace("__MOMO_SHELL_ASSETS__", JSON.stringify([...shell]))
          .replace("__MOMO_LOCALE_ASSETS__", JSON.stringify(locales)),
      });
    },
  };
}

/**
 * 배포된 번들을 커밋으로 되돌린다 (#1228).
 *
 * 지금까지 라이브 번들의 정체를 확인하는 방법은 **로컬에서 다시 빌드해 파일 이름
 * 해시를 대조하는 것**뿐이었다(감사 B-10: `clients/web`에 BUILD_SHA·버전 주입
 * 0건). 내용 해시는 「무엇이 바뀌었나」는 말해 주지만 「어느 커밋인가」는 말하지
 * 못한다 — 같은 산출물을 내는 커밋이 여럿이고, 그 대응은 한쪽으로만 흐른다.
 *
 * 그래서 이미지가 이미 알고 있는 커밋(`server-rust/Dockerfile`의 MOMO_BUILD_SHA)을
 * 문서에 한 줄로 적는다. 밖에서 curl 한 번으로 읽힌다:
 *
 *   curl -s https://app.oor7.com/ | grep momo-build
 *
 * 값이 없을 때 `unknown`을 적는 것은 게으름이 아니라 정직이다 — 스탬프 없는
 * 빌드가 「없다」고 말하는 것과 아무 커밋이나 주장하는 것은 다르다. 개발 서버에는
 * 붙지 않는다(`apply: "build"`): 커밋이 아직 없는 자리다.
 *
 * 이 한 줄은 번들 그래프 밖이라 `momoServiceWorker`의 BUILD_ID를 바꾸지 않는다.
 * 그것이 옳다 — 같은 코드를 다른 커밋에서 빌드했다는 이유로 모든 사용자에게
 * 서비스워커 업데이트를 시키는 것은 스탬프 한 줄이 살 값이 아니다.
 */
function momoBuildStamp(): Plugin {
  const sha = (process.env.MOMO_BUILD_SHA ?? "").trim() || "unknown";
  return {
    name: "momo-build-stamp",
    apply: "build",
    transformIndexHtml() {
      return [
        {
          tag: "meta",
          attrs: { name: "momo-build", content: sha },
          injectTo: "head",
        },
      ];
    },
  };
}

/**
 * 터미널 글꼴(D2Coding, OFL-1.1)의 라이선스 글을 글꼴 옆에 함께 낸다 (#8091). OFL은 글꼴을 나눠 줄 때 저작권 표시와 라이선스 글을 같이 주라고
 * 정한다. 웹 배포본과 맥 앱이 모두 이 `dist`를 담는다. `legal/`은 서버 이미지가 제 고지 파일을 두는 자리라 쓰지 않는다.
 */
function terminalFontLicense(): Plugin {
  return {
    name: "momo-terminal-font-license",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "assets/D2Coding-OFL.txt",
        source: readFileSync(path.resolve(__dirname, "src/features/workbench/local/fonts/OFL.txt")),
      });
    },
  };
}

/**
 * 셸과 첫 채널이 쓰는 모듈을 한 묶음으로 모은다 (#8029).
 *
 * 가른 화면이 스물이 넘으면 Rollup은 「누가 함께 쓰나」의 조합마다 작은 묶음을 하나씩 만든다. 재 보니 채널 하나를 여는 데
 * 128개였다: 요청이 줄을 서고, 잘게 나뉜 만큼 압축도 나빠진다. 로그인한 사람은 셸과 채널을 언제나 함께 쓰므로 한 덩어리로
 * 둔다. 첫 묶음(로그인)에 이미 있는 것과, 셸 없이 혼자 서는 화면도 쓰는 것은 여기 넣지 않는다: 뒤의 것을 넣으면 브라우저에서 한 번
 * 여는 동의 페이지가 셸 전체를 받는다.
 */
function shellChunk(): (id: string, api: Rollup.ManualChunkMeta) => string | undefined {
  const SHELL = ["/src/app/AppShell.tsx", "/src/features/channels/ChannelRoute.tsx"];
  const ALONE = [
    "/src/main.tsx",
    "/src/i18n/boot.ts",
    "/src/app/FirstRunScreens.tsx",
    "/src/features/onboarding/OwnerOnboarding.tsx",
    "/src/features/auth/ClaimPage.tsx",
    "/src/features/hostedAgents/OAuthConsentRoute.tsx",
    "/src/features/cliLogin/CliConsentRoute.tsx",
    "/src/features/github/GithubHandoffPage.tsx",
  ];
  let members: Set<string> | undefined;
  return (id, { getModuleIds, getModuleInfo }) => {
    if (!members) {
      const reach = (roots: string[]) => {
        const seen = new Set<string>();
        const queue = [...getModuleIds()].filter((module) => roots.some((root) => module.endsWith(`clients/web${root}`)));
        for (let module = queue.pop(); module !== undefined; module = queue.pop()) {
          if (seen.has(module)) continue;
          seen.add(module);
          queue.push(...(getModuleInfo(module)?.importedIds ?? []));
        }
        return seen;
      };
      const alone = reach(ALONE);
      members = new Set([...reach(SHELL)].filter((module) => !alone.has(module)));
    }
    return members.has(id) ? "shell" : undefined;
  };
}

/**
 * 묶음끼리 서로를 정적으로 부르면 빌드를 멈춘다 (#8207).
 *
 * 도는 묶음은 한쪽이 아직 비어 있는 채로 다른 쪽을 돌린다: `Cannot read properties of undefined (reading 'createContext')` 한 줄과
 * 하얀 화면이고, 개발 서버 · 단위 시험 · 타입 검사는 묶음이 없어서 모두 초록이다. Rollup은 경고만 하고 지나간다.
 */
function refuseCircularChunks(): Plugin {
  return {
    name: "momo-refuse-circular-chunks",
    apply: "build",
    generateBundle(_options, bundle) {
      const chunks = new Map(Object.values(bundle).flatMap((file) => (file.type === "chunk" ? [[file.fileName, file] as const] : [])));
      const reaches = (from: string, target: string) => {
        const seen = new Set<string>();
        const queue = [...(chunks.get(from)?.imports ?? [])];
        for (let name = queue.pop(); name !== undefined; name = queue.pop()) {
          if (name === target) return true;
          if (seen.has(name)) continue;
          seen.add(name);
          queue.push(...(chunks.get(name)?.imports ?? []));
        }
        return false;
      };
      const circular = new Set([...chunks.keys()].filter((name) => reaches(name, name)));
      if (circular.size === 0) return;
      const home = new Map([...chunks].flatMap(([name, chunk]) => chunk.moduleIds.map((module) => [module, name] as const)));
      const short = (module: string) => path.relative(path.resolve(__dirname, "../.."), module);
      const lines = [...circular].flatMap((name) =>
        (chunks.get(name)?.imports ?? [])
          .filter((other) => circular.has(other) && reaches(other, name))
          .map((other) => {
            const edge = (chunks.get(name)?.moduleIds ?? [])
              .flatMap((module) => (this.getModuleInfo(module)?.importedIds ?? []).map((dep) => [module, dep] as const))
              .find(([, dep]) => home.get(dep) === other);
            return `  ${name} → ${other}${edge ? `  (${short(edge[0])} → ${short(edge[1])})` : ""}`;
          })
      );
      this.error(
        "묶음이 서로를 정적으로 불러요. 배포하면 하얀 화면이 될 수 있어요(#8207).\n" +
          `${lines.join("\n")}\n` +
          "먼저 받는 쪽이 나중에 받는 화면의 것을 가져왔는지 봐요: 여러 화면이 쓰는 부품은 src/design/ui에 둬요. 셸 묶음은 vite.config.ts의 shellChunk가 정하고, 작은 조각 합치기(experimentalMinChunkSize)는 꺼 둬요."
      );
    },
  };
}

export default defineConfig({
  plugins: [react(), tailwind(), terminalFontLicense(), momoServiceWorker(), momoBuildStamp(), refuseCircularChunks()],
  resolve: {
    // `@momo/core` is the shared, platform-free domain layer (ADR-0137 D3). It
    // is an npm workspace at packages/momo-core, but the web client resolves it
    // by path rather than through node_modules on purpose: an alias cannot drift
    // with a lockfile, and this client's dependency graph — the thing every
    // bundle-size and behaviour comparison in goal RN-C1 is measured against —
    // stays byte-identical to what it was before the extraction.
    alias: {
      "@": path.resolve(__dirname, "./src"),
      "@momo/core": path.resolve(__dirname, "../../packages/momo-core/src"),
    },
    // What the web ships, the web declares (#4913; the phone's twin is
    // `clients/mobile/metro.config.js`). The core's runtime imports are FormatJS
    // (ADR-0213), and Vite resolves a bare import from the importing file's own
    // directory — for a core file that is `packages/momo-core/…`, which finds
    // only what a repo-root `npm ci` hoisted. The server image
    // (`server-rust/Dockerfile`) and `release-desktop.yml` run `npm ci` in this
    // folder alone, so `dedupe` resolves these two from this project's
    // `node_modules` (the Vite root) instead. `tsconfig.app.json` and
    // `tsconfig.measure.json` carry the same two `paths`; package.json pins them
    // to the core's exact versions and the lock pins their closure.
    // `src/testing/shippedCoreDependencies.test.ts` measures each of the three.
    dedupe: ["@formatjs/icu-messageformat-parser", "@formatjs/intl"],
  },
  clearScreen: false,
  build: {
    // 글꼴은 작아도 늘 파일로 낸다 (#8091). Vite는 4KB보다 작은 파일을 `data:` 주소로 CSS에 넣는데, 배포본의 CSP(`font-src`는 `'self'`)는 그 글꼴을
    // 막는다: 개발 서버에서는 되고 배포본에서만 터미널의 선이 끊긴다.
    assetsInlineLimit: (file) => (file.endsWith(".woff2") ? false : undefined),
    rollupOptions: {
      treeshake: {
        // 코어 i18n 모듈은 부르기 전에는 아무 일도 하지 않는다 (#8029). 이 사실을 알려 주지 않으면 색인(`@momo/core/i18n`)이
        // 다시 내보내는 `service.ts` 하나 때문에 영어 사전 전체가 첫 묶음에 남는다(쓰지 않아도 정적 가져오기라서).
        moduleSideEffects: (id) => !/\/momo-core\/src\/i18n\//.test(id),
      },
      output: {
        manualChunks: shellChunk(),
        onlyExplicitManualChunks: true,
        // 작은 조각을 합치지 않는다(`experimentalMinChunkSize` 없음, #8207). Rollup은 합칠 때 이름 붙은 묶음(셸)으로 가는 의존을 세지
        // 않아서, 셸이 기대는 조각과 셸에 기대는 조각을 한데 합쳐 둘이 돌게 만든다. 그 조각이 첫 묶음에 붙은 날 배포 빌드가
        // 하얀 화면이 됐다. 합치지 않아도 채널까지 받는 묶음은 열 개 안팎이고 크기는 오히려 줄었다.
      },
    },
  },
  server: {
    port: 5173,
    strictPort: true,
    host: host || false,
    proxy,
    hmr: host ? { protocol: "ws", host, port: 5174 } : undefined,
  },
  preview: {
    port: 5173,
    strictPort: true,
    proxy,
    ...(cspGateHeader
      ? { headers: { "Content-Security-Policy": cspGateHeader } }
      : {}),
  },
  // Pin TZ at worker spawn, before any ESM evaluation. quotaModel.test.ts
  // asserts KST clock strings from UTC fixtures ("2026-07-26T13:00:00Z" →
  // "22:00"). CI run 31364003821: TZ=UTC made that one file 9-red; the other
  // 49 web files were TZ-independent. This inject is the SoT (#1267, #1635) —
  // a runner-level `env.TZ` in pr-ci would hide a local UTC `npm test`.
  // process.env.TZ inside the test file is too late: ESM hoists imports.
  //
  // `defineConfig` stays on `vite` (this app is Vite 6). `vitest/config`'s
  // defineConfig is typed against vitest 2.1's nested Vite 5, so Plugin
  // factories here (`react()`, `tailwind()`, the two below) fail tsc -b
  // TS2769. Intersection lets `test.env` through without that swap.
  //
  // Worker cap (#3796). Vitest's default is one fork per core minus one — 17 on
  // an 18-core machine — and every fork is a full jsdom/Chromium-driving
  // process. Measured on this tree (shared machine, wall / CPU): 17 forks
  // 45.5 s / 291 s, 8 forks 41.8 s / 279 s. Eight is not slower and runs
  // half the processes next to whatever else the machine is doing (the
  // merge-tree gate shares it with other gates and reviewers). On a smaller
  // machine `availableParallelism() - 1` keeps the default, so a 4-vCPU CI
  // runner still gets 3.
  //
  // Heap cap (#8138). The heaviest file here holds under 0.6 GB. A test that never ends (a render loop, a
  // broken timer) grows to Node's default limit instead, which is over 4 GB on a 48 GB machine: fifteen
  // such forks held 101 GB and froze it. With the cap the fork dies within seconds and the run goes red.
  //
  // Retry policy (#4708). Every test's `retry` is set from `test-retry.json` by the custom runner:
  // only registered, unexpired tests re-run, once. Everything else is 0 — a per-test `{ retry }`
  // option or `--retry` cannot get around the registry. See `src/testing/retryRegistry.ts`.
  test: {
    runner: path.resolve(__dirname, "src/testing/retryRunner.ts"),
    env: {
      TZ: "Asia/Seoul",
    },
    poolOptions: {
      forks: {
        // tinypool refuses a max below its (cores - 1) default min, so the floor is stated.
        minForks: 1,
        maxForks: Math.min(8, Math.max(availableParallelism() - 1, 1)),
        execArgv: ["--max-old-space-size=2048"],
      },
    },
  },
} as import("vite").UserConfig & {
  test: {
    runner: string;
    env: { TZ: string };
    poolOptions: { forks: { minForks: number; maxForks: number; execArgv: string[] } };
  };
});
