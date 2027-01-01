// Scheduled payments panel of the APPROVAL window (V-031). Creating or deleting a schedule needs the approval window's token, like
// redeeming a permission: a schedule pays WITHOUT a click each time, so only this window (never the chat window, never an agent) can set one.
// A schedule is a trigger over a permission you already granted: each run still passes the permission's on-chain cap, the recipient budget,
// the daily cap and the session daemon's checks. The form here repeats the orchestrator's arithmetic only to say no early.
import type { Api } from "../common/api.ts";
import { clear, h } from "../common/dom.ts";
import { formatBase } from "../common/format.ts";
import { checkSchedule, describeSchedule, intervalSeconds, schedulable, type IntervalUnit, UNITS } from "../common/scheduleEdit.ts";
import type { PermissionRow, ScheduleRow, Token } from "../common/types.ts";

export async function renderSchedules(root: HTMLElement, api: Api): Promise<void> {
  let scheds: ScheduleRow[], perms: PermissionRow[], tokens: Token[];
  try { [scheds, perms, tokens] = await Promise.all([api.schedules(), api.permissions(), api.policy().then((p) => p.policy.tokens)]); }
  catch (e) { clear(root); root.append(h("h2", {}, "Scheduled payments"), h("div", { class: "muted" }, `Cannot load schedules: ${(e as Error).message}`)); return; }
  // do not rebuild while the user is typing in the form
  if (root.contains(document.activeElement) && document.activeElement instanceof HTMLInputElement) return;
  clear(root);
  const msg = h("div", { class: "muted" });
  const sym = (p: PermissionRow) => tokens.find((t) => t.address.toLowerCase() === p.token.toLowerCase());

  const list = h("div");
  if (!scheds.length) list.append(h("p", { class: "muted" }, "No scheduled payments."));
  for (const s of scheds) {
    const del = h("button", { class: "danger" }, "Delete");
    del.addEventListener("click", async () => {
      try { await api.deleteSchedule(s.id); msg.textContent = "Schedule deleted."; await renderSchedules(root, api); }
      catch (e) { msg.textContent = `Delete failed: ${(e as Error).message}`; }
    });
    list.append(h("div", { class: "card" }, h("div", {}, h("strong", {}, s.id), " ", h("span", { class: "muted mono" }, s.permission)), h("div", {}, describeSchedule(s)),
      s.lastTx ? h("div", { class: "muted mono" }, `last tx ${s.lastTx}`) : "", s.missed ? h("div", { class: "muted" }, `${s.missed} missed slot(s)`) : "", del));
  }

  const free = schedulable(perms, scheds, Math.floor(Date.now() / 1000));
  const form = h("div", { class: "card" });
  if (!free.length) form.append(h("div", { class: "muted" }, "To add one, first grant an ongoing permission (it has to be active and not already scheduled)."));
  else {
    const pSel = h("select", { "aria-label": "Permission" }) as HTMLSelectElement;
    for (const p of free) { const t = sym(p); pSel.append(h("option", { value: p.id }, `${p.id}: up to ${t ? `${formatBase(p.periodAmount, t.decimals)} ${t.symbol}` : `${p.periodAmount} base units`} per ${Math.round(p.periodSeconds / 86400)}d`)); }
    const amount = h("input", { placeholder: "amount per payment", size: 14, "aria-label": "Amount per payment" }) as HTMLInputElement;
    const n = h("input", { placeholder: "n", size: 4, value: "1", "aria-label": "Interval" }) as HTMLInputElement;
    const unit = h("select", { "aria-label": "Interval unit" }) as HTMLSelectElement;
    for (const u of Object.keys(UNITS)) unit.append(h("option", { value: u }, u));
    unit.value = "days";
    const ok = h("input", { type: "checkbox", id: "sched-ok" }) as HTMLInputElement;
    const add = h("button", { class: "primary", disabled: true }, "Create schedule");
    ok.addEventListener("change", () => { add.disabled = !ok.checked; });
    add.addEventListener("click", async () => {
      try {
        const p = free.find((x) => x.id === pSel.value); const t = p && sym(p);
        if (!p || !t) { msg.textContent = "Choose a permission"; return; }
        const every = intervalSeconds(n.value, unit.value as IntervalUnit);
        const c = checkSchedule(p, t, amount.value, every);
        if (!c.ok) { msg.textContent = c.reason; return; }
        await api.createSchedule({ permission: p.id, amount: amount.value.trim(), intervalSeconds: every });
        msg.textContent = "Schedule created. The first payment is due now."; await renderSchedules(root, api);
      } catch (e) { msg.textContent = `Not created: ${(e as Error).message}`; }
    });
    form.append(h("div", {}, pSel), h("div", {}, amount, " every ", n, " ", unit),
      h("div", { class: "banner" }, "Each run pays automatically, with no click from you, only to this permission's recipient and within its cap. Delete the schedule or revoke the permission to stop it. A missed slot is skipped, never made up later."),
      h("label", {}, ok, " I want this to pay automatically."), h("div", { class: "actions" }, add));
  }
  root.append(h("h2", {}, "Scheduled payments"), list, h("h3", {}, "New schedule"), form, msg);
}
