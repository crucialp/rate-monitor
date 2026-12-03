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
    if (researchDue(event.scheduledTime)) ctx.waitUntil(autoResearch(env));
    if (smbsDue(event.scheduledTime)) ctx.waitUntil(dispatchFx(env));
    if (!shouldRun(event.scheduledTime)) return;
    ctx.waitUntil(dispatch(env));
  },
};

// 원/달러 기관 전망 자동 리서치: 평일 KST 18시 하루 1회(매시 5분 cron 중). 2026-12-02 처음 3회 → 같은 날 사용자 "하루 1회로 줄여"
// (구독 사용량). 18시 = 그날 나온 국내 보고서·월말 설문까지 모은 뒤.
// 결과는 research/ 브랜치 초안 → 관리자가 사이트에서 승인해야 반영. 진행 중이거나 승인 대기 초안이 있으면 건너뛴다.
// 저장소에 CLAUDE_CODE_OAUTH_TOKEN 시크릿이 없으면(아직 등록 전) 실행하지 않는다(실패 메일 방지).
function researchDue(ms) {
  const k = new Date(ms + 9 * 3600e3), d = k.getUTCDay(), h = k.getUTCHours();
  return d >= 1 && d <= 5 && h === 18;
}
async function autoResearch(env) {
  const sec = await gh(env, "crucialp/fx-monitor/actions/secrets/CLAUDE_CODE_OAUTH_TOKEN");
  if (sec.status !== 200) { console.log("auto research skipped: token secret missing", sec.status); return; }
  const D = Object.assign(Object.create(Dispatch.prototype), { env });   // 생성자 없이 메서드만 빌려 씀
  const st = await D.researchStatus();
  if (st.run && st.run.status !== "completed") { console.log("auto research skipped: running"); return; }
  if (st.pr) { console.log("auto research skipped: draft pending", st.pr.n); return; }
  console.log("auto research dispatch", await D.research());
}

// 환율 조회(fx-monitor) 매매기준율 수집(update.yml): 평일 KST 09·10·12시(매시 5분). GitHub 자체 예약은 12/03·12/04 에
// 한 번도 안 돌아(업데이트 버튼 삭제 뒤 드러남) 여기서 깨운다(2026-12-04). GitHub 예약은 예비로 남겨 둠.
function smbsDue(ms) {
  const k = new Date(ms + 9 * 3600e3), d = k.getUTCDay(), h = k.getUTCHours();
  return d >= 1 && d <= 5 && (h === 9 || h === 10 || h === 12);
}
async function dispatchFx(env) {
  const r = await gh(env, "crucialp/fx-monitor/actions/workflows/update.yml/dispatches", { method: "POST", body: JSON.stringify({ ref: "main", inputs: { full: "false" } }) });
  console.log("fx smbs dispatch", r.status);
}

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
  // ---- 원/달러 기관 전망 리서치(관리자 전용 — 관리자 확인은 부르는 쪽 /api/update 가 한다) ----
  // fx-monitor research.yml 실행 → research/날짜 브랜치 초안(승인 대기)
  async research() {
    const r = await gh(this.env, "crucialp/fx-monitor/actions/workflows/research.yml/dispatches", { method: "POST", body: JSON.stringify({ ref: "main" }) });
    if (r.status !== 204) console.log("research dispatch failed", r.status, (await r.text()).slice(0, 200));
    return r.status;
  }
  // 최근 리서치 실행 + 승인 대기 초안(research/ 브랜치 중 가장 최근 것, 요약 = 그 커밋 메시지)
  async researchStatus() {
    const out = { run: null, pr: null };
    try {
      const r = await gh(this.env, "crucialp/fx-monitor/actions/workflows/research.yml/runs?per_page=1");
      const x = r.ok ? ((await r.json()).workflow_runs || [])[0] : null;
      if (x) out.run = { status: x.status, conclusion: x.conclusion, created: x.created_at, updated: x.updated_at, url: x.html_url };
    } catch (e) {}
    try {
      const r = await gh(this.env, "crucialp/fx-monitor/git/matching-refs/heads/research/");
      const refs = r.ok ? await r.json() : [];
      const ref = refs.map((x) => x.ref.replace("refs/heads/", "")).sort().pop();
      if (ref) {
        const c = await (await gh(this.env, `crucialp/fx-monitor/commits/${encodeURIComponent(ref)}`)).json();
        const msg = (c.commit && c.commit.message) || "";
        const k = msg.indexOf("\n");
        out.pr = { n: ref, title: k < 0 ? msg : msg.slice(0, k), body: (k < 0 ? "" : msg.slice(k + 1).trim()).slice(0, 20000),
          created: c.commit && c.commit.committer && c.commit.committer.date, files: `https://github.com/crucialp/fx-monitor/compare/main...${ref}` };
      }
    } catch (e) {}
    return out;
  }
  // 초안 승인(main 에 합치기) 또는 거절(브랜치 삭제). research/ 브랜치만.
  async decide(ref, approve) {
    ref = String(ref);
    if (!/^research\/[\w-]+$/.test(ref)) return { ok: false, error: "not a research draft" };
    let merged = null;
    if (approve) {
      const r = await gh(this.env, "crucialp/fx-monitor/merges", { method: "POST", body: JSON.stringify({ base: "main", head: ref, commit_message: `전망 리서치 ${ref.slice(9)} — 관리자 승인` }) });
      if (r.status !== 201 && r.status !== 204) { const j = await r.json().catch(() => ({})); return { ok: false, status: r.status, message: r.status === 409 ? "main 과 충돌 — 다시 리서치하거나 대화형 업데이트로" : (j.message || "") }; }
      merged = r.status;
    }
    const d = await gh(this.env, `crucialp/fx-monitor/git/refs/heads/${ref}`, { method: "DELETE" });
    return { ok: d.status === 204, merged };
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
