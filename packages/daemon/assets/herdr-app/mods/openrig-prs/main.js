// OpenRig Drawer Tab: Open GitHub Pull Requests for the active Space's repository.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import {
  checking,
  exec,
  focused,
  notify,
  panes,
  setShared,
  spaces,
  theme,
  window,
} from "herdr";

const PR_FIELDS = [
  "number",
  "title",
  "url",
  "headRefName",
  "baseRefName",
  "isDraft",
  "author",
  "reviewDecision",
  "statusCheckRollup",
  "updatedAt",
  "additions",
  "deletions",
].join(",");

function parseGithubSlug(url) {
  const m = String(url ?? "")
    .trim()
    .replace(/\/+$/, "")
    .match(/github\.com(?::\d+)?[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/i);
  return m ? m[1] : null;
}

function ago(iso) {
  const ts = Date.parse(String(iso || ""));
  if (!Number.isFinite(ts)) return "";
  const mins = Math.max(0, Math.floor((Date.now() - ts) / 60_000));
  if (mins < 1) return "just now";
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return `${Math.floor(hrs / 24)}d ago`;
}

function summarizeChecks(rollup) {
  const list = Array.isArray(rollup) ? rollup : [];
  if (list.length === 0) return null;
  let failed = 0;
  let pending = 0;
  let passed = 0;
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    const state = String(item.state || "").toUpperCase();
    const status = String(item.status || "").toUpperCase();
    const conclusion = String(item.conclusion || "").toUpperCase();
    if (
      state === "FAILURE" ||
      state === "ERROR" ||
      ["FAILURE", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE"].includes(conclusion)
    ) {
      failed++;
    } else if (
      state === "PENDING" ||
      (status && status !== "COMPLETED")
    ) {
      pending++;
    } else {
      passed++;
    }
  }
  if (failed > 0) return { kind: "failed", label: `✕ ${failed} failed` };
  if (pending > 0) return { kind: "pending", label: `● ${pending} running` };
  if (passed > 0) return { kind: "passed", label: `✓ ${passed} checks` };
  return null;
}

function reviewBadge(decision, t) {
  switch (String(decision || "").toUpperCase()) {
    case "APPROVED":
      return { label: "Approved", color: t.done };
    case "CHANGES_REQUESTED":
      return { label: "Changes requested", color: t.blocked };
    case "REVIEW_REQUIRED":
      return { label: "Review needed", color: t.muted };
    default:
      return null;
  }
}

function activeSpaceContext() {
  const allSpaces = spaces() || [];
  const allPanes = panes() || [];
  const foc = focused();
  const sp = allSpaces.find((s) => s && s.active) || null;
  if (!sp) {
    return { spaceName: null, branch: null, machine: null, candidates: foc?.cwd ? [foc.cwd] : [] };
  }
  const activeTab = (sp.tabs || []).find((tb) => tb.active) || null;
  const tabIds = new Set((sp.tabs || []).map((tb) => tb.id));
  const candidates = [];
  const push = (p) => {
    if (typeof p === "string" && p.trim() && !candidates.includes(p.trim())) candidates.push(p.trim());
  };
  if (foc?.space === sp.id) push(foc.cwd);
  if (activeTab) {
    push(allPanes.find((p) => p.tab === activeTab.id && p.focused && p.cwd)?.cwd);
    push(allPanes.find((p) => p.tab === activeTab.id && p.cwd)?.cwd);
  }
  push(allPanes.find((p) => tabIds.has(p.tab) && p.cwd)?.cwd);
  push(sp.folder);

  const branch =
    (activeTab && allPanes.find((p) => p.tab === activeTab.id && p.focused && p.branch)?.branch) ||
    sp.branch ||
    null;

  return {
    spaceId: sp.id,
    spaceName: sp.name || "Space",
    branch,
    machine: sp.machine || null,
    candidates,
  };
}

async function resolveRepoSlug(candidates, machine) {
  for (const cwd of candidates) {
    const opts = machine ? { cwd, on: machine, timeout: 8000 } : { cwd, timeout: 8000 };
    const top = await exec("git", ["rev-parse", "--show-toplevel"], opts).catch(() => null);
    if (!top || top.code !== 0 || !top.stdout.trim()) continue;
    const root = top.stdout.trim();
    const rootOpts = machine ? { cwd: root, on: machine, timeout: 8000 } : { cwd: root, timeout: 8000 };

    // Read raw remote URL without insteadOf rewriting first.
    const originCfg = await exec("git", ["config", "--get", "remote.origin.url"], rootOpts).catch(() => null);
    let slug = originCfg?.code === 0 ? parseGithubSlug(originCfg.stdout) : null;
    if (!slug) {
      const remotesRes = await exec("git", ["remote"], rootOpts).catch(() => null);
      const remotes = remotesRes?.code === 0 ? remotesRes.stdout.trim().split(/\r?\n/).filter(Boolean) : [];
      for (const rem of remotes) {
        const cfg = await exec("git", ["config", "--get", `remote.${rem}.url`], rootOpts).catch(() => null);
        slug = cfg?.code === 0 ? parseGithubSlug(cfg.stdout) : null;
        if (!slug) {
          const getUrl = await exec("git", ["remote", "get-url", rem], rootOpts).catch(() => null);
          slug = getUrl?.code === 0 ? parseGithubSlug(getUrl.stdout) : null;
        }
        if (slug) break;
      }
    }
    return { root, slug };
  }
  return { root: null, slug: null };
}

async function fetchOpenPrs(slug, machine) {
  const args = ["pr", "list", "--repo", slug, "--state", "open", "--limit", "30", "--json", PR_FIELDS];
  // Prefer local gh (authenticated with the user's GitHub login); fall back to the Space's machine if needed.
  let res = await exec("gh", args, { timeout: 15000 }).catch(() => null);
  if ((!res || res.code !== 0) && machine) {
    res = await exec("gh", args, { on: machine, timeout: 15000 }).catch(() => null);
  }
  if (!res || res.code !== 0) {
    const err = (res?.stderr || res?.stdout || "gh pr list failed").trim();
    return { ok: false, prs: [], error: err };
  }
  try {
    const parsed = JSON.parse(res.stdout || "[]");
    return { ok: true, prs: Array.isArray(parsed) ? parsed : [], error: null };
  } catch (e) {
    return { ok: false, prs: [], error: String(e?.message || "Invalid JSON from gh") };
  }
}

export default class OpenRigPrs extends View {
  init(_props, cx) {
    this.repoCache = new Map();
    this.prCache = new Map();
    this.loadingKey = null;
    this.activeKey = null;
    this.lastSlug = null;
    this.wasHidden = false;
    if (checking()) return;

    cx.timer.every(60_000, (cx) => {
      if (window()?.visible === false) {
        this.wasHidden = true;
        return;
      }
      if (this.lastSlug) this.refreshPrs(this.lastSlug, this.lastMachine, true, cx);
    });
  }

  openUrl(url, cx) {
    if (!url) return;
    const plat = window()?.platform || "macos";
    cx.spawn(async () => {
      try {
        if (plat === "macos") await exec("open", [url], { timeout: 5000 });
        else if (plat === "windows") await exec("cmd", ["/c", "start", "", url], { timeout: 5000 });
        else await exec("xdg-open", [url], { timeout: 5000 });
      } catch (err) {
        notify({ title: "Could not open PR", body: String(err?.message || url), level: "error" });
      }
    });
  }

  ensureLoaded(ctx, cx) {
    if (checking()) return;
    const ctxKey = `${ctx.machine || "local"}::${ctx.candidates.join("|")}`;
    this.activeKey = ctxKey;
    this.lastMachine = ctx.machine;

    const cachedRepo = this.repoCache.get(ctxKey);
    if (!cachedRepo) {
      this.repoCache.set(ctxKey, { status: "loading", slug: null, root: null });
      cx.spawn(async (cx) => {
        const resolved = await resolveRepoSlug(ctx.candidates, ctx.machine);
        this.repoCache.set(ctxKey, { status: "ready", ...resolved });
        if (this.activeKey === ctxKey) {
          this.lastSlug = resolved.slug;
          if (resolved.slug) {
            this.refreshPrs(resolved.slug, ctx.machine, false, cx);
          } else {
            setShared("openrig.prCount", 0);
          }
        }
        cx.notify();
      });
      return;
    }

    if (cachedRepo.status === "ready") {
      if (this.lastSlug !== cachedRepo.slug) {
        this.lastSlug = cachedRepo.slug;
        if (cachedRepo.slug) {
          const existing = this.prCache.get(cachedRepo.slug);
          setShared("openrig.prCount", existing?.prs?.length || 0);
          this.refreshPrs(cachedRepo.slug, ctx.machine, false, cx);
        } else {
          setShared("openrig.prCount", 0);
        }
      } else if (cachedRepo.slug && !this.prCache.has(cachedRepo.slug)) {
        this.refreshPrs(cachedRepo.slug, ctx.machine, false, cx);
      }
    }
  }

  refreshPrs(slug, machine, force, cx) {
    if (!slug) return;
    const cached = this.prCache.get(slug);
    const fresh = cached && cached.fetchedAt && Date.now() - cached.fetchedAt < 30_000;
    if (!force && fresh) return;
    if (this.loadingKey === slug) return;

    this.loadingKey = slug;
    if (!cached) {
      this.prCache.set(slug, { status: "loading", prs: [], error: null, fetchedAt: 0 });
    }
    cx.notify();

    cx.spawn(async (cx) => {
      try {
        const res = await fetchOpenPrs(slug, machine);
        this.prCache.set(slug, {
          status: res.ok ? "ready" : "error",
          prs: res.prs,
          error: res.error,
          fetchedAt: Date.now(),
        });
        if (this.lastSlug === slug) {
          setShared("openrig.prCount", res.prs.length);
        }
      } finally {
        if (this.loadingKey === slug) this.loadingKey = null;
        cx.notify();
      }
    });
  }

  render(cx) {
    const t = theme();
    const ctx = activeSpaceContext();
    if (!checking()) {
      if (this.wasHidden && window()?.visible !== false) {
        this.wasHidden = false;
        if (this.lastSlug) this.refreshPrs(this.lastSlug, this.lastMachine, true, cx);
      }
      this.ensureLoaded(ctx, cx);
    }

    const ctxKey = `${ctx.machine || "local"}::${ctx.candidates.join("|")}`;
    const repoInfo = this.repoCache.get(ctxKey) || { status: "loading", slug: null, root: null };
    const slug = repoInfo.slug;
    const prState = slug ? this.prCache.get(slug) : null;
    const prs = prState?.prs || [];
    const isRefreshing = Boolean(slug && this.loadingKey === slug);

    return v_flex()
      .id("openrig-prs-root")
      .size_full()
      .bg(t.surface)
      .child(
        h_flex()
          .px(14)
          .py(10)
          .gap(8)
          .items_center()
          .justify_between()
          .border_b(1)
          .border_color(t.border)
          .child(
            v_flex()
              .flex_1()
              .overflow_hidden()
              .gap(2)
              .child(
                div()
                  .text_size(13)
                  .font_bold()
                  .text_color(t.foreground)
                  .truncate()
                  .child(slug || ctx.spaceName || "Pull Requests"),
              )
              .child(
                div()
                  .text_size(11.5)
                  .text_color(t.dim)
                  .truncate()
                  .child(
                    repoInfo.status === "loading"
                      ? "Detecting repository…"
                      : slug
                        ? `${prs.length} open ${prs.length === 1 ? "PR" : "PRs"}${prState?.fetchedAt ? ` · ${ago(new Date(prState.fetchedAt).toISOString())}` : ""}`
                        : "Current Space is not a GitHub repository",
                  ),
              ),
          )
          .when(Boolean(slug), (el) =>
            el.child(
              div()
                .id("prs-refresh-btn")
                .px(9)
                .h(26)
                .flex()
                .items_center()
                .rounded(6)
                .bg(t.raised)
                .text_size(12)
                .font_medium()
                .text_color(isRefreshing ? t.dim : t.foreground)
                .hover((s) => s.bg(t.hover))
                .cursor_pointer()
                .on_click((_e, cx) => this.refreshPrs(slug, ctx.machine, true, cx))
                .child(isRefreshing ? "…" : "Refresh"),
            ),
          ),
      )
      .child(
        v_flex()
          .id("openrig-prs-scroll")
          .flex_1()
          .overflow_y_scrollbar()
          .p(14)
          .gap(10)
          .when(repoInfo.status === "loading" || (slug && (!prState || (prState.status === "loading" && prs.length === 0))), (el) =>
            el.child(
              div()
                .p(12)
                .rounded(10)
                .bg(t.background)
                .border(1)
                .border_color(t.border)
                .text_size(13)
                .text_color(t.muted)
                .child(slug ? `Loading open PRs for ${slug}…` : "Checking git remote for active Space…"),
            ),
          )
          .when(repoInfo.status === "ready" && !slug, (el) =>
            el.child(
              v_flex()
                .p(14)
                .gap(4)
                .rounded(10)
                .bg(t.background)
                .border(1)
                .border_color(t.border)
                .child(div().text_size(14).font_semibold().text_color(t.foreground).child("No GitHub repository detected"))
                .child(
                  div()
                    .text_size(13)
                    .text_color(t.muted)
                    .child("Switch to a Space inside a GitHub repo to view its open pull requests."),
                ),
            ),
          )
          .when(Boolean(prState?.status === "error"), (el) =>
            el.child(
              v_flex()
                .p(12)
                .gap(4)
                .rounded(10)
                .bg(t.background)
                .border(1)
                .border_color(t.blocked)
                .child(div().text_size(13).font_semibold().text_color(t.blocked).child("Could not load PRs"))
                .child(div().text_size(12).text_color(t.muted).child(prState.error || "Unknown error")),
            ),
          )
          .when(Boolean(slug && prState?.status === "ready" && prs.length === 0), (el) =>
            el.child(
              v_flex()
                .p(14)
                .gap(4)
                .rounded(10)
                .bg(t.background)
                .border(1)
                .border_color(t.border)
                .child(div().text_size(14).font_semibold().text_color(t.foreground).child("No open pull requests"))
                .child(div().text_size(13).text_color(t.muted).child(`${slug} has no open PRs right now.`)),
            ),
          )
          .children(
            prs.map((pr) => {
              const checks = summarizeChecks(pr.statusCheckRollup);
              const review = reviewBadge(pr.reviewDecision, t);
              const isCurrentBranch = Boolean(ctx.branch && pr.headRefName === ctx.branch);
              const checkColor = checks?.kind === "failed" ? t.blocked : checks?.kind === "pending" ? t.working : t.done;

              return v_flex()
                .id(`pr-${pr.number}`)
                .p(12)
                .gap(7)
                .rounded(10)
                .bg(t.background)
                .border(1)
                .border_color(isCurrentBranch ? t.accent : t.border)
                .hover((s) => s.bg(t.hover).border_color(t.accent))
                .cursor_pointer()
                .on_click((_e, cx) => this.openUrl(pr.url, cx))
                .child(
                  h_flex()
                    .items_center()
                    .justify_between()
                    .gap(8)
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .child(div().text_size(12).font_bold().text_color(t.accent).child(`#${pr.number}`))
                        .when(Boolean(pr.isDraft), (b) =>
                          b.child(div().px(5).py(1).rounded(4).bg(t.raised).text_size(10.5).text_color(t.dim).child("Draft")),
                        )
                        .when(isCurrentBranch, (b) =>
                          b.child(div().px(5).py(1).rounded(4).bg(t.selected).text_size(10.5).font_semibold().text_color(t.accent).child("current branch")),
                        ),
                    )
                    .child(div().text_size(11).text_color(t.dim).child(ago(pr.updatedAt))),
                )
                .child(
                  div()
                    .w_full()
                    .min_w(0)
                    .text_size(13.5)
                    .font_semibold()
                    .text_color(t.foreground)
                    .child(pr.title || `PR #${pr.number}`),
                )
                .child(
                  div()
                    .w_full()
                    .min_w(0)
                    .text_size(11.5)
                    .text_color(t.muted)
                    .truncate()
                    .child(`${pr.headRefName || "?"} → ${pr.baseRefName || "main"}`),
                )
                .child(
                  h_flex()
                    .gap(6)
                    .items_center()
                    .justify_between()
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .when(Boolean(checks), (el) =>
                          el.child(
                            div()
                              .px(6)
                              .py(2)
                              .rounded(5)
                              .bg(t.chrome)
                              .text_size(11)
                              .font_medium()
                              .text_color(checkColor)
                              .child(checks.label),
                          ),
                        )
                        .when(Boolean(review), (el) =>
                          el.child(
                            div()
                              .px(6)
                              .py(2)
                              .rounded(5)
                              .bg(t.chrome)
                              .text_size(11)
                              .text_color(review.color)
                              .child(review.label),
                          ),
                        ),
                    )
                    .child(
                      h_flex()
                        .gap(6)
                        .items_center()
                        .when(typeof pr.additions === "number" || typeof pr.deletions === "number", (el) =>
                          el.child(
                            div()
                              .text_size(11)
                              .text_color(t.dim)
                              .child(`+${pr.additions || 0} -${pr.deletions || 0}`),
                          ),
                        )
                        .when(Boolean(pr.author?.login), (el) =>
                          el.child(div().text_size(11).text_color(t.dim).child(`@${pr.author.login}`)),
                        ),
                    ),
                );
            }),
          ),
      );
  }
}
