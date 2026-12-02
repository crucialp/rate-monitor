// 금리 모니터 Cloudflare Worker
// 1) 사이트 제공(site.js). 대표 주소는 Pages(rate-monitor.pages.dev)이고, 이 Worker 주소도 같은 내용을 낸다.
// 2) 예약 실행: 매시 5분에 GitHub Actions(update.yml)를 실행시켜 금리·뉴스를 갱신한다.
//    GitHub 자체 예약 실행은 정각 혼잡 때 자주 건너뛰어서 여기서 확실하게 깨운다.
import { WorkerEntrypoint } from "cloudflare:workers";
import { serveSite } from "./site.js";
import { pruneVisits } from "./admin.js";

const WORKFLOW = "https://api.github.com/repos/crucialp/rate-monitor/actions/workflows/update.yml/dispatches";

export default {
  fetch(request, env, ctx) {
    return serveSite(request, env, ctx);
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(pruneVisits(env)); // 90일 지난 방문 기록 삭제
    if (!shouldRun(event.scheduledTime)) return;
    ctx.waitUntil(dispatch(env));
  },
};

// 평일 KST 07~22시, 주말 KST 10·18시에만 수집한다.
function shouldRun(ms) {
  const k = new Date(ms + 9 * 3600e3);
  const d = k.getUTCDay(), h = k.getUTCHours();
  return (d >= 1 && d <= 5 && h >= 7 && h <= 22) || ((d === 0 || d === 6) && (h === 10 || h === 18));
}

async function dispatch(env) {
  const res = await fetch(WORKFLOW, {
    method: "POST",
    headers: {
      authorization: `Bearer ${env.GH_TOKEN}`,
      accept: "application/vnd.github+json",
      "user-agent": "rate-monitor-worker",
      "x-github-api-version": "2022-11-28",
    },
    body: JSON.stringify({ ref: "main" }),
  });
  if (res.status !== 204) console.log("workflow dispatch failed", res.status, await res.text());
  else console.log("workflow dispatched");
}

// 환율 조회(fx-monitor Pages)의 '업데이트' 버튼용 — 서비스 바인딩(RPC)으로만 불린다. HTTP 주소가 없어서
// 바깥에서 직접 부를 수 없고, GitHub 토큰은 이 Worker 에만 둔다(Pages 로 복사하지 않음).
// 정해 둔 두 수집 작업(update.yml)만 실행·조회한다. 연타 제한은 부르는 쪽(fx-monitor /api/update)이 한다.
const JOBS = {
  fx: { repo: "crucialp/fx-monitor", inputs: { full: "false" } },
  rates: { repo: "crucialp/rate-monitor" },
};
const gh = (env, url, init = {}) => fetch("https://api.github.com/repos/" + url, {
  ...init,
  headers: { authorization: `Bearer ${env.GH_TOKEN}`, accept: "application/vnd.github+json", "user-agent": "rate-monitor-worker", "x-github-api-version": "2022-11-28" },
});
export class Dispatch extends WorkerEntrypoint {
  // 두 작업을 실행 요청. 결과 { fx: 204, rates: 204 }
  async run() {
    const out = {};
    for (const [k, j] of Object.entries(JOBS)) {
      const r = await gh(this.env, `${j.repo}/actions/workflows/update.yml/dispatches`, { method: "POST", body: JSON.stringify({ ref: "main", ...(j.inputs ? { inputs: j.inputs } : {}) }) });
      out[k] = r.status;
      if (r.status !== 204) console.log("button dispatch failed", k, r.status, (await r.text()).slice(0, 200));
    }
    return out;
  }
  // 두 작업의 최근 실행(수동 실행만) 상태
  async status() {
    const out = {};
    for (const [k, j] of Object.entries(JOBS)) {
      try {
        const r = await gh(this.env, `${j.repo}/actions/workflows/update.yml/runs?event=workflow_dispatch&per_page=1`);
        const x = r.ok ? ((await r.json()).workflow_runs || [])[0] : null;
        out[k] = x ? { status: x.status, conclusion: x.conclusion, created: x.created_at, updated: x.updated_at } : null;
      } catch (e) { out[k] = null; }
    }
    return out;
  }
}
