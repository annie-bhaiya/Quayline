// Automatic payments use the approval window token. Each run still goes through the orchestrator's standing-order checks.
import { el, uid } from "../lib/dom.ts";
import { label } from "../lib/cheque.ts";
import {
  checkSchedule, describeSchedule, formatBase, intervalSeconds, schedulable, UNITS, type Api, type IntervalUnit, type PermissionRow, type ScheduleRow, type Token,
} from "../lib/proto.ts";

export function mountAutopay(root: HTMLElement, api: Api) {
  const summary = el("summary", null, "Automatic payments");
  const msg = el("div", { class: "small muted", role: "status" });
  const empty = el("p", { class: "muted small" }, "No automatic payments.");
  const list = el("div", { class: "stack" }, empty);
  const unavailable = el("p", { class: "muted small" }, "To add one, first sign a standing order. It has to be active and not already paying automatically.");

  const pId = uid("perm"), aId = uid("amt"), nId = uid("n"), uId = uid("unit"), okId = uid("ok");
  const pSel = el("select", { id: pId });
  const amount = el("input", { id: aId, inputMode: "decimal", placeholder: "0.00", style: { width: "120px" } });
  const n = el("input", { id: nId, value: "1", inputMode: "numeric", style: { width: "64px" } });
  const unit = el("select", { id: uId }, ...Object.keys(UNITS).map((u) => el("option", { value: u }, u)));
  unit.value = "days";
  const ok = el("input", { type: "checkbox", id: okId });
  const add = el("button", { type: "button", class: "sign", disabled: true }, "Start automatic payments");
  const form = el("div", { class: "stack", hidden: true },
    el("label", { class: "field", for: pId }, el("span", null, "From standing order"), pSel),
    el("div", { class: "row" }, el("label", { class: "field", for: aId }, el("span", null, "Each payment"), amount),
      el("label", { class: "field", for: nId }, el("span", null, "Every"), n), el("label", { class: "field", for: uId }, el("span", null, "Unit"), unit)),
    el("div", { class: "note" }, "Each run pays with no click from you, only to this order's payee and within its limit. A missed slot is skipped, never made up later. Stop it here or cancel the order to end it."),
    el("div", { class: "check" }, ok, el("label", { for: okId }, el("strong", null, "I want this to pay automatically"))),
    el("div", null, add));
  const details = el("details", { class: "autopay", hidden: true }, summary,
    el("div", { class: "autopay-body" }, list, el("h3", null, "Start new"), unavailable, form, msg));
  root.append(details);

  let free: PermissionRow[] = [];
  let tokens: Token[] = [];
  let optionsKey = "";
  let refreshId = 0;
  let mutating = false;

  const tokenOf = (permission: PermissionRow) => tokens.find((token) => token.address.toLowerCase() === permission.token.toLowerCase());

  function updateOptions() {
    if (document.activeElement === pSel) return;
    const options = free.map((permission) => {
      const token = tokenOf(permission);
      const limit = token ? `${formatBase(permission.periodAmount, token.decimals)} ${token.symbol}` : `${permission.periodAmount} base units`;
      return { value: permission.id, text: `Up to ${limit} every ${Math.round(permission.periodSeconds / 86400)} days` };
    });
    const key = JSON.stringify(options);
    if (key === optionsKey) return;
    optionsKey = key;
    const previous = pSel.value;
    pSel.replaceChildren(...options.map(({ value, text }) => el("option", { value }, text)));
    if (options.some(({ value }) => value === previous)) pSel.value = previous;
    const changedOrder = previous !== pSel.value;
    if (changedOrder) {
      if (document.activeElement === add) (options.length ? pSel : summary).focus();
      ok.checked = false;
      add.disabled = true;
    }
    if (!options.length && form.contains(document.activeElement)) summary.focus();
    form.hidden = !options.length;
    unavailable.hidden = !!options.length;
  }
  pSel.addEventListener("blur", () => queueMicrotask(updateOptions));
  pSel.addEventListener("change", () => { ok.checked = false; add.disabled = true; });
  ok.addEventListener("change", () => { add.disabled = !ok.checked; });

  function makeRow(schedule: ScheduleRow) {
    const heading = el("div");
    const description = el("div", { class: "small muted" });
    const state = label("", "");
    const stop = el("button", { type: "button", class: "void" }, "Stop");
    const row = el("div", { class: "sched" }, el("div", { class: "grow" }, heading, description), state, stop);
    stop.addEventListener("click", () => void mutate(stop, async () => {
      const result = await api.deleteSchedule(schedule.id);
      if (!result.ok) throw new Error("The wallet service did not confirm that the schedule stopped.");
      return "Stopped. Nothing more will be paid by it.";
    }, "Not stopped"));
    return { row, heading, description, state };
  }

  const rows = new Map<string, ReturnType<typeof makeRow>>();
  function updateSchedules(schedules: ScheduleRow[]) {
    const ids = new Set(schedules.map((schedule) => schedule.id));
    for (const [id, entry] of rows) {
      if (ids.has(id)) continue;
      if (entry.row.contains(document.activeElement)) summary.focus();
      entry.row.remove();
      rows.delete(id);
    }
    empty.hidden = !!schedules.length;
    let previous: HTMLElement = empty;
    for (const schedule of schedules) {
      let entry = rows.get(schedule.id);
      if (!entry) {
        entry = makeRow(schedule);
        rows.set(schedule.id, entry);
      }
      const heading = `${schedule.amount} ${schedule.token ?? ""} to ${schedule.payee ?? "a payee"}`;
      const description = describeSchedule(schedule);
      const state = schedule.enabled ? "Running" : "Stopped";
      if (entry.heading.textContent !== heading) entry.heading.textContent = heading;
      if (entry.description.textContent !== description) entry.description.textContent = description;
      if (entry.state.textContent !== state) {
        entry.state.textContent = state;
        entry.state.className = schedule.enabled ? "label ok" : "label stop";
      }
      if (previous.nextElementSibling !== entry.row) {
        const focused = entry.row.contains(document.activeElement) ? document.activeElement as HTMLElement : null;
        previous.after(entry.row);
        focused?.focus({ preventScroll: true });
      }
      previous = entry.row;
    }
  }

  async function refresh() {
    const id = ++refreshId;
    try {
      const [schedules, permissions, latestTokens] = await Promise.all([api.schedules(), api.permissions(), api.policy().then((p) => p.policy.tokens)]);
      if (id !== refreshId) return;
      tokens = latestTokens;
      free = schedulable(permissions, schedules, Math.floor(Date.now() / 1000));
      const title = `Automatic payments${schedules.length ? ` (${schedules.length})` : ""}`;
      if (summary.textContent !== title) summary.textContent = title;
      updateSchedules(schedules);
      updateOptions();
      details.hidden = false;
    } catch { /* Keep the last successful result. */ }
  }

  async function mutate(button: HTMLButtonElement, run: () => Promise<string>, failure: string) {
    if (mutating) return;
    mutating = true;
    button.setAttribute("aria-disabled", "true");
    try {
      msg.textContent = await run();
      await refresh();
    } catch (error) {
      msg.textContent = `${failure}: ${(error as Error).message}`;
    } finally {
      button.removeAttribute("aria-disabled");
      mutating = false;
    }
  }

  add.addEventListener("click", () => {
    if (!ok.checked || mutating) return;
    const permission = free.find((item) => item.id === pSel.value);
    const token = permission && tokenOf(permission);
    if (!permission || !token) { msg.textContent = "Choose an available standing order."; return; }
    const every = intervalSeconds(n.value, unit.value as IntervalUnit);
    const draft = { amount: amount.value, count: n.value, unit: unit.value };
    const checked = checkSchedule(permission, token, draft.amount, every);
    if (!checked.ok) { msg.textContent = checked.reason; return; }
    void mutate(add, async () => {
      const result = await api.createSchedule({ permission: permission.id, amount: draft.amount.trim(), intervalSeconds: every });
      if (!result.ok) throw new Error("The wallet service did not confirm that the schedule started.");
      if (pSel.value === permission.id) {
        if (document.activeElement === add) summary.focus();
        if (amount.value === draft.amount && n.value === draft.count && unit.value === draft.unit) {
          amount.value = "";
          n.value = "1";
          unit.value = "days";
        }
        ok.checked = false;
        add.disabled = true;
      }
      return "Started. The first payment is due now.";
    }, "Not started");
  });

  return refresh;
}
