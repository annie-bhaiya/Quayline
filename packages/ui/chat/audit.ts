import type { Api } from "../common/api.ts";
import { clear, h } from "../common/dom.ts";

/** Audit log tab: the redacted JSONL lines the orchestrator writes (step 10), newest first. */
export async function renderAudit(root: HTMLElement, api: Api): Promise<void> {
  clear(root);
  const refresh = h("button", {}, "Refresh");
  refresh.addEventListener("click", () => void renderAudit(root, api));
  root.append(h("div", { class: "toolbar" }, h("h2", { class: "sec" }, "Audit log"), refresh),
    h("p", { class: "muted" }, "One redacted line per action: what the model proposed, the kernel verdict, what you authorised and signed, and what was disclosed where."));
  let lines: Awaited<ReturnType<Api["audit"]>> = [];
  try { lines = await api.audit(100); } catch (e) { root.append(h("div", { class: "banner err" }, (e as Error).message)); return; }
  if (!lines.length) { root.append(h("p", { class: "muted" }, "Nothing logged yet.")); return; }
  const tbody = h("tbody");
  for (const l of lines) {
    const v = l.verdict;
    const mp = l.model_proposed;
    tbody.append(h("tr", {},
      h("td", { class: "mono nowrap" }, new Date(l.ts).toLocaleTimeString()),
      h("td", {}, l.task),
      h("td", {}, mp ? `${mp.action}${mp.amount ? ` ${mp.amount}` : ""}${mp.token ? ` ${mp.token}` : ""}${mp.to ? ` → ${mp.to}` : ""}` : "—"),
      h("td", {}, v ? h("span", { class: `badge ${v.kind}` }, v.kind) : "—", v ? h("div", { class: "muted" }, `${v.rule}: ${v.reason}`) : null),
      h("td", {}, l.signed ? "signed" : l.user_authorised ? "authorised" : "—"),
      h("td", {}, h("details", {}, h("summary", {}, "json"), h("pre", { class: "mono" }, JSON.stringify(l, null, 2))))));
  }
  root.append(h("table", {}, h("thead", {}, h("tr", {}, ...["Time", "Task", "Model proposed", "Verdict", "User", ""].map((x) => h("th", {}, x)))), tbody));
}
