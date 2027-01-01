import { APPROVAL_ORIGIN, type Api } from "../common/api.ts";
import { clear, h } from "../common/dom.ts";
import { getEthereum } from "../common/eth.ts";
import { mountWalletPicker } from "../common/walletPicker.ts";
import { isMetaMaskRdns, MODE_B_ONLY_METAMASK, onWalletChange, selectedWallet, whenWalletsReady } from "../common/wallets.ts";
import { submitPolicy } from "../common/policyFlow.ts";
import { getCapHuman, parseSelectors, setCapHuman, type CapKind } from "../common/policyEdit.ts";
import { describeBudget, newBudget } from "../common/budgetEdit.ts";
import type { ContactRow, Policy, PolicyResponse } from "../common/types.ts";

const CAPS: [CapKind, string][] = [["perTxCap", "Per-transaction cap"], ["dailyCap", "Daily cap"], ["newRecipientCap", "New-recipient cap"]];

export async function renderSettings(root: HTMLElement, api: Api): Promise<void> {
  clear(root);
  let pr: PolicyResponse;
  try { pr = await api.policy(); } catch (e) { root.append(h("div", { class: "banner err" }, `Cannot load policy: ${(e as Error).message}`)); return; }
  const draft: Policy = structuredClone(pr.policy);
  const status = h("div", { class: "muted" });
  const reload = () => renderSettings(root, api);

  // --- caps
  const capInputs: { kind: CapKind; token: Policy["tokens"][number]; input: HTMLInputElement }[] = [];
  const tbody = h("tbody");
  for (const t of draft.tokens) {
    const tr = h("tr", {}, h("td", {}, h("strong", {}, t.symbol), h("div", { class: "muted mono" }, t.address)));
    for (const [kind] of CAPS) {
      const input = h("input", { size: 12, value: getCapHuman(draft, kind, t), placeholder: "no cap" }) as HTMLInputElement;
      capInputs.push({ kind, token: t, input });
      tr.append(h("td", {}, input, " ", t.symbol));
    }
    tbody.append(tr);
  }
  // --- allowlists
  const tokensList = h("div");
  const drawTokens = () => {
    clear(tokensList);
    draft.tokens.forEach((t, i) => {
      const rm = h("button", {}, "×"); rm.addEventListener("click", () => { draft.tokens.splice(i, 1); drawTokens(); });
      tokensList.append(h("div", {}, `${t.symbol} (${t.decimals} dec) `, h("span", { class: "mono" }, t.address), " ", rm));
    });
  };
  drawTokens();
  const tSym = h("input", { placeholder: "SYM", size: 6 }) as HTMLInputElement;
  const tAddr = h("input", { placeholder: "token 0x…", size: 44 }) as HTMLInputElement;
  const tDec = h("input", { placeholder: "dec", size: 3, value: "18" }) as HTMLInputElement;
  const tAdd = h("button", {}, "Add token");
  tAdd.addEventListener("click", () => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(tAddr.value.trim())) { status.textContent = "Bad token address"; return; }
    draft.tokens.push({ symbol: tSym.value.trim().toUpperCase(), address: tAddr.value.trim() as `0x${string}`, decimals: Number(tDec.value) });
    drawTokens();
  });

  const contractsList = h("div");
  const drawContracts = () => {
    clear(contractsList);
    draft.contracts.forEach((c, i) => {
      const rm = h("button", {}, "×"); rm.addEventListener("click", () => { draft.contracts.splice(i, 1); drawContracts(); });
      contractsList.append(h("div", {}, h("span", { class: "mono" }, c.address), ` selectors: ${c.selectors.join(", ") || "(none)"} `, rm));
    });
  };
  drawContracts();
  const cAddr = h("input", { placeholder: "contract 0x…", size: 44 }) as HTMLInputElement;
  const cSel = h("input", { placeholder: "selectors 0xa9059cbb, …", size: 30 }) as HTMLInputElement;
  const cAdd = h("button", {}, "Add contract");
  cAdd.addEventListener("click", () => {
    try {
      if (!/^0x[0-9a-fA-F]{40}$/.test(cAddr.value.trim())) throw new Error("Bad contract address");
      draft.contracts.push({ address: cAddr.value.trim() as `0x${string}`, selectors: parseSelectors(cSel.value) });
      drawContracts();
    } catch (e) { status.textContent = (e as Error).message; }
  });

  // --- budgets: per-recipient allowances that refill ("Alice: 6 USDC per 30 days"). Part of the same draft, saved with "Save policy".
  const budgetsList = h("div");
  let contactRows: ContactRow[] = [];
  const drawBudgets = () => {
    clear(budgetsList);
    const bs = draft.budgets ?? [];
    if (!bs.length) budgetsList.append(h("p", { class: "muted" }, "No budgets."));
    bs.forEach((b, i) => {
      const rm = h("button", {}, "×"); rm.addEventListener("click", () => { draft.budgets = bs.filter((_, j) => j !== i); drawBudgets(); });
      budgetsList.append(h("div", {}, describeBudget(b, draft.tokens, contactRows), " ", rm));
    });
  };
  const bContact = h("select", { "aria-label": "Budget contact" }) as HTMLSelectElement;
  const bToken = h("select", { "aria-label": "Budget token" }) as HTMLSelectElement;
  const fillTokens = () => { clear(bToken); for (const t of draft.tokens) bToken.append(h("option", { value: t.address.toLowerCase() }, t.symbol)); };
  fillTokens(); bToken.addEventListener("focus", fillTokens);
  const bAmount = h("input", { placeholder: "amount", size: 10, "aria-label": "Budget amount" }) as HTMLInputElement;
  const bDays = h("input", { placeholder: "days", size: 4, value: "30", "aria-label": "Budget period in days" }) as HTMLInputElement;
  const bLabel = h("input", { placeholder: "label (optional)", size: 18, maxlength: 40 }) as HTMLInputElement;
  const bAdd = h("button", {}, "Add budget");
  bAdd.addEventListener("click", () => {
    try {
      draft.budgets = [...(draft.budgets ?? []), newBudget(draft, {
        contact: bContact.value, token: draft.tokens.find((t) => t.address.toLowerCase() === bToken.value), amountHuman: bAmount.value, periodDays: bDays.value, label: bLabel.value,
      })];
      bAmount.value = ""; bLabel.value = ""; drawBudgets();
      status.textContent = "Budget added to the draft. Press Save policy to apply it.";
    } catch (e) { status.textContent = (e as Error).message; }
  });
  void api.contacts().then((cs) => {
    contactRows = cs;
    for (const c of cs) bContact.append(h("option", { value: c.id }, c.label));
    if (!cs.length) bContact.append(h("option", { value: "" }, "(add a contact first)"));
    drawBudgets();
  }).catch(() => { drawBudgets(); });
  drawBudgets();

  const save = h("button", { class: "primary" }, "Save policy");
  save.addEventListener("click", async () => {
    try {
      for (const c of capInputs) Object.assign(draft, setCapHuman(draft, c.kind, c.token, c.input.value));
      status.textContent = "Saving…";
      const r = await submitPolicy(api, getEthereum(), draft, pr.owner);
      status.textContent = r.ok ? (r.widened ? "Saved (owner-signed widening)." : "Saved.") : `Not saved: ${r.reason ?? "refused"}`;
      if (r.ok) await reload();
    } catch (e) { status.textContent = `Not saved: ${(e as { code?: number; message?: string }).code === 4001 ? "signature rejected" : (e as Error).message}`; }
  });

  // --- toggles
  const toggle = (k: string, label: string, def: string) => {
    const cb = h("input", { type: "checkbox", checked: (pr.settings[k] ?? def) === "1" }) as HTMLInputElement;
    cb.addEventListener("change", async () => { await api.setSetting(k, cb.checked ? "1" : "0"); });
    return h("label", {}, cb, " ", label);
  };

  // --- model: Local / Cloud (V-025). Cloud only exists if the stack was started with QUAYLINE_CLOUD_PROVIDER.
  const modelChoice = () => {
    const cloud = pr.cloud ?? null;
    const isCloud = (pr.settings.remote_model ?? "0") === "1" && !!cloud;
    const note = h("div", { class: "muted" });
    const radio = (v: "0" | "1", label: string, disabled: boolean) => {
      const r = h("input", { type: "radio", name: "model-choice", value: v, checked: (v === "1") === isCloud, disabled }) as HTMLInputElement;
      r.addEventListener("change", async () => {
        try { await api.setSetting("remote_model", v); note.textContent = v === "1" ? "Cloud selected: the next message goes to the cloud model with placeholders only." : "Local selected: nothing leaves this machine."; }
        catch (e) { note.textContent = `Not changed: ${(e as Error).message}`; }
      });
      return h("label", { style: { display: "block" } }, r, " ", label);
    };
    note.textContent = cloud ? "" : "Cloud is off: the stack was started without a cloud model (set QUAYLINE_CLOUD_PROVIDER, see README).";
    return h("div", {},
      h("div", {}, "Model that reads your request:"),
      radio("0", "Local (Qwen on this machine; nothing leaves this machine)", false),
      radio("1", cloud ? `Cloud (${cloud.provider === "claude" ? "Anthropic" : cloud.host} · ${cloud.model}; placeholders only: no names, addresses, amounts, memos or document values)` : "Cloud (not configured)", !cloud),
      cloud ? h("div", { class: "muted small" }, `Privacy filter (Python layer) before anything goes to the cloud: ${cloud.privacyFilter ?? "off"}.${/^running/.test(cloud.privacyFilter ?? "") ? " It also masks strangers' names, emails, phone numbers and IDs, and stops a message that holds a secret." : " Without it, a stranger's name, an email or a phone number you type is sent as typed (saved contacts, addresses, amounts, memos and invoice values are still masked)."}`) : null,
      note);
  };

  // --- Tor for payments (V-043): on unless the user turns it off; Tor connects only while a payment is prepared
  const torChoice = () => {
    const tv = pr.tor;
    const state = h("div", { class: "muted small" });
    const cb = h("input", { type: "checkbox", checked: !!tv?.on, disabled: !tv?.available && !tv?.on }) as HTMLInputElement;
    const describe = (t: NonNullable<typeof tv>) => {
      if (!t.available) return t.on ? "Tor is not available in this start, so payments are refused while this is on. Start the app with scripts/dev-stack.ts, or turn this off." : "Tor is not available in this start.";
      if (!t.on) return "Off: payments are prepared without Tor. The network provider sees your IP address with the payment.";
      const st = t.status;
      if (!st) return "On. Tor state unknown.";
      if (st.tor === "starting") return st.keep ? "Connecting to Tor… (it stays connected while the app runs)" : "Connecting to Tor for a payment…";
      if (st.tor === "on") {
        const left = st.stopsAt ? Math.max(0, Math.round((st.stopsAt - Date.now()) / 1000)) : null;
        return `Connected to Tor${st.transport === "snowflake" ? " through the Snowflake bridge (this network slows normal Tor)" : ""} (exit ${st.exitIp ?? "?"})${st.openPayments ? ", a payment is going through it now" : st.keep ? ". Ready: payments go through it, everything else goes direct" : left !== null ? `; disconnects in ${left} s` : ""}.`;
      }
      if (st.tor === "error") return st.keep ? `On, but Tor could not connect (${st.lastError ?? "unknown error"}). It tries again every minute; until then payments are refused, nothing is sent without Tor.` : `On. The last attempt to connect failed (${st.lastError ?? "unknown error"}); the payment was refused and nothing was sent. The next payment tries again.`;
      return `On. Not connected now: Tor connects only while a payment is prepared${st.lastConnectMs ? ` (last time it took ${(st.lastConnectMs / 1000).toFixed(1)} s)` : ""}.`;
    };
    const draw = (t: typeof tv) => { if (t) state.textContent = describe(t); };
    draw(tv);
    cb.addEventListener("change", async () => {
      const v = cb.checked ? "1" : "0";
      state.textContent = cb.checked ? "Turning Tor on (installing it first if needed), then connecting…" : "Turning Tor off and disconnecting…";
      try { await api.setSetting("tor_payments", v); draw(await api.tor()); }
      catch (e) { cb.checked = !cb.checked; state.textContent = `Not changed: ${(e as Error).message}`; }
    });
    // keep the state line current while Settings is open (connecting / connected / disconnects in N s)
    const timer = setInterval(async () => {
      if (!state.isConnected) { clearInterval(timer); return; }
      try { draw(await api.tor()); } catch { /* keep the last line */ }
    }, 2000);
    return h("div", {},
      h("label", {}, cb, " Use Tor when making a payment"),
      h("div", { class: "muted small" }, tv?.connect === "payment"
        ? "While a payment is prepared and checked, this app's requests to the Sepolia network go through Tor, so the network provider sees a Tor address instead of your IP address. Tor connects only for the payment and disconnects about a minute after it. If Tor cannot connect, the payment is stopped; nothing is sent without Tor."
        : "Tor connects when the app starts and stays connected while it runs, so payments do not wait for it. Only the requests a payment makes (preparing, checking and confirming it) go through Tor, so the network provider sees a Tor address instead of your IP address; everything else goes direct. It adds about half a second per request. If Tor is not connected, the payment is stopped; nothing is sent without Tor. Turning this off disconnects Tor."),
      h("div", { class: "muted small" }, "Your wallet sends the final signed transaction through its own network provider, so that last step does not use Tor."),
      state);
  };

  // --- permissions
  const permsBox = h("div");
  void api.permissions().then((ps) => {
    if (!ps.length) { permsBox.append(h("p", { class: "muted" }, "No standing permissions.")); return; }
    for (const p of ps) {
      const revoke = h("button", { class: "danger", disabled: p.revoked }, p.revoked ? "Revoked" : "Revoke");
      revoke.addEventListener("click", async () => {
        try {
          const r = await api.revoke(p.id);
          if (!r.ok) { status.textContent = `Revoke failed: ${r.reason ?? "refused"}`; return; }
          // The chat origin can never approve: the revoke is a pending approval that is confirmed (and its disableDelegation tx
          // sent through the user's wallet) in the separate approval window.
          const id = r.approval?.approvalId;
          if (!id) { status.textContent = "Revoke failed: the orchestrator returned no approval"; return; }
          const w = window.open(`${APPROVAL_ORIGIN}/#${id}`, "quayline-approval", "popup,width=560,height=880");
          status.textContent = w ? "Confirm the revoke in the approval window." : `Popup blocked: open ${APPROVAL_ORIGIN}/#${id} to confirm the revoke.`;
          await reload();
        } catch (e) { status.textContent = `Revoke failed: ${(e as Error).message}`; }
      });
      permsBox.append(h("div", { class: "card" },
        h("div", {}, h("strong", {}, `${p.periodAmount} base units / ${Math.round(p.periodSeconds / 86400)}d`), " → ", h("span", { class: "mono" }, p.payee)),
        h("div", { class: "muted" }, `spent this period: ${p.spentThisPeriod ?? "?"}; expires ${new Date(p.expiryTs * 1000).toISOString()}; ${p.revoked ? "REVOKED" : "active"}`),
        p.source === "agent" ? h("div", { class: "muted" }, "Proposed by a connected agent. The agent cannot pay from it; any automatic payments are listed under Scheduled payments in the approval window.") : "",
        h("details", {}, h("summary", {}, "Inspect"), h("pre", { class: "mono" }, JSON.stringify({ ...p, delegationJson: safeJson(p.delegationJson) }, null, 2))),
        revoke));
    }
  }).catch((e) => permsBox.append(h("div", { class: "banner err" }, (e as Error).message)));

  // --- data kept on this device (retention + memos)
  const days = (k: string, label: string, def: string, min: number, hint: string) => {
    const input = h("input", { type: "number", min: String(min), max: "9999", size: 5, value: pr.settings[k] ?? def }) as HTMLInputElement;
    input.addEventListener("change", async () => {
      const v = String(Math.trunc(Number(input.value)));
      if (!Number.isFinite(Number(v)) || Number(v) < min) { status.textContent = `${label}: at least ${min}`; return; }
      try { await api.setSetting(k, v); status.textContent = `${label}: ${v === "0" ? "off" : `${v} days`}.`; await drawMemos(); }
      catch (e) { status.textContent = `${label}: ${(e as Error).message}`; }
    });
    return h("div", {}, h("label", {}, `${label}: `, input, " days"), " ", h("span", { class: "muted" }, hint));
  };
  const memosBox = h("div");
  const drawMemos = async () => {
    clear(memosBox);
    let ms: Awaited<ReturnType<Api["memos"]>>;
    try { ms = await api.memos(); } catch (e) { memosBox.append(h("div", { class: "banner err" }, (e as Error).message)); return; }
    if (!ms.length) { memosBox.append(h("p", { class: "muted" }, "No memos stored.")); return; }
    const all = h("button", { class: "danger" }, `Delete all ${ms.length} memos`);
    all.addEventListener("click", async () => { await api.deleteMemos(); await drawMemos(); });
    memosBox.append(all);
    for (const mm of ms) {
      const rm = h("button", {}, "×");
      rm.addEventListener("click", async () => { await api.deleteMemos(mm.id); await drawMemos(); });
      memosBox.append(h("div", {}, h("span", { class: "muted" }, new Date(mm.createdAt * 1000).toISOString().slice(0, 10)), " ", mm.text, " ", rm));
    }
  };
  void drawMemos();

  // --- delete-all
  const delIn = h("input", { placeholder: 'type DELETE', size: 12 }) as HTMLInputElement;
  const delBtn = h("button", { class: "danger", disabled: true }, "Delete all local data");
  delIn.addEventListener("input", () => { delBtn.disabled = delIn.value !== "DELETE"; });
  delBtn.addEventListener("click", async () => {
    const r = await api.deleteAll(delIn.value);
    status.textContent = r.ok ? "All local data deleted." : "Delete refused."; delIn.value = ""; delBtn.disabled = true;
  });

  const walletBox = h("div");
  void mountWalletPicker(walletBox);
  // Mode B needs MetaMask (the approval window also asks the wallet for ERC-7715 support before a grant). Existing permissions stay listed
  // with their Revoke button whatever the wallet: revoking is a normal payment-style approval any wallet can sign.
  const modeBNote = h("div", { class: "banner", style: { display: "none" } }, MODE_B_ONLY_METAMASK);
  const showModeBNote = () => { modeBNote.style.display = isMetaMaskRdns(selectedWallet()?.info.rdns) ? "none" : ""; };
  void whenWalletsReady().then(showModeBNote);
  onWalletChange(showModeBNote);
  root.append(
    h("h2", { class: "sec" }, "Wallet"), walletBox,
    h("h2", { class: "sec" }, "Spending limits"),
    h("div", { class: "muted" }, `Owner: ${pr.owner}. Lowering a limit applies immediately; raising one needs your wallet's signature (the owner account).`),
    h("table", {}, h("thead", {}, h("tr", {}, h("th", {}, "Token"), ...CAPS.map(([, l]) => h("th", {}, l)))), tbody),
    h("h2", { class: "sec" }, "Token allowlist"), tokensList, h("div", {}, tSym, " ", tAddr, " ", tDec, " ", tAdd),
    h("h2", { class: "sec" }, "Contract allowlist"), contractsList, h("div", {}, cAddr, " ", cSel, " ", cAdd),
    h("h2", { class: "sec" }, "Budgets (per recipient)"),
    h("div", { class: "muted" }, "A budget caps what one contact can receive in any rolling window of 1 to 30 days, across chat payments, the agent and scheduled payments. A payment over it needs your confirmation or is refused. Adding or lowering one applies at once; removing or raising one needs your wallet's signature (the owner account)."),
    budgetsList, h("div", {}, bContact, " ", bAmount, " ", bToken, " per ", bDays, " days ", bLabel, " ", bAdd),
    h("div", { style: { margin: "12px 0" } }, save), status,
    h("h2", { class: "sec" }, "Privacy"),
    h("div", {}, toggle("personal_data_to_local_model", "Send personal data to the local model", "1")),
    h("div", { class: "muted small" }, `On: the local model sees your contacts' names and addresses, amounts and memos (it runs on this machine; nothing leaves it). Off: it gets the same placeholders as the cloud model, after the Python privacy filter (now: ${pr.privacyFilter ?? "off"}). Off can make the small local model less accurate.`),
    modelChoice(),
    torChoice(),
    h("div", {}, h("input", { type: "checkbox", checked: true, disabled: true }), " Memo is never put in calldata (fixed)"),
    h("div", {}, h("input", { type: "checkbox", checked: true, disabled: true }), " Warn before the first payment to a new address (fixed)"),
    h("h2", { class: "sec" }, "Data kept on this device"),
    h("div", { class: "muted" }, "Everything below lives only in the encrypted local vault or local logs. Nothing is sent to a team server."),
    days("memo_retention_days", "Keep memos", "30", 0, "0 = never store memos (the local model then gets no memo history)."),
    days("audit_retention_days", "Keep audit log", "30", 1, "Revoked/expired permissions and old policy versions are also deleted after this."),
    memosBox,
    h("h2", { class: "sec" }, "Standing permissions (Mode B)"), modeBNote, permsBox,
    h("h2", { class: "sec" }, "Delete all data"), h("div", {}, delIn, " ", delBtn),
  );
}

function safeJson(s: string): unknown { try { return JSON.parse(s); } catch { return s; } }
