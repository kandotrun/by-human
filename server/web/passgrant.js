// This panel never passes credentials or tool arguments through chat storage.
const node = id => document.getElementById(id);
const date = seconds => new Date(seconds * 1000).toLocaleString("ja-JP");
const encode = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
const decode = text => Uint8Array.from(atob(text.replaceAll("-", "+").replaceAll("_", "/")), c => c.charCodeAt(0));
const visible = text => text.replace(/[\u061c\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g,
  c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"));

function item(tag, text, style = "") {
  const el = document.createElement(tag);
  el.textContent = text;
  el.className = style;
  return el;
}

async function sign({ rp, credential }, challenge, signal) {
  const options = { publicKey: {
    challenge: decode(challenge), rpId: rp, userVerification: "required",
    allowCredentials: [{ type: "public-key", id: decode(credential) }],
  } };
  if (signal) options.signal = signal;
  const { id, response } = await navigator.credentials.get(options);
  return { credentialId: id, clientDataJSON: encode(response.clientDataJSON),
    authenticatorData: encode(response.authenticatorData), signature: encode(response.signature) };
}

export function passgrant(api, activeRun) {
  const dialog = node("mcp-dialog");
  const panel = node("mcp-content");
  const settings = node("mcp-settings");
  const wait = node("mcp-wait");
  const error = node("mcp-error");
  const post = (op, data = {}) => api("/passgrant", { method: "POST", body: { op, ...data } });
  let generation = 0;
  let request = 0;
  let timer;
  let displayed;
  let activeAction = 0;
  let nextAction = 0;
  let actionAbort = null;

  function cancelAction() {
    activeAction = 0;
    if (actionAbort) {
      actionAbort.abort();
      actionAbort = null;
    }
    panel.inert = false;
  }

  function button(text, action, secondary = false) {
    const el = item("button", text, secondary ? "secondary-button" : "primary-button");
    el.type = "button";
    el.onclick = async () => {
      if (activeAction) return;
      const current = request;
      const token = ++nextAction;
      const controller = typeof AbortController === "function" ? new AbortController() : null;
      activeAction = token;
      actionAbort = controller;
      panel.inert = true;
      error.textContent = "";
      const stillCurrent = () => activeAction === token && current === request && dialog.open;
      const assertCurrent = () => {
        if (!stillCurrent()) throw new Error("stale");
      };
      try {
        const result = await action({ stillCurrent, assertCurrent, signal: controller?.signal });
        if (!stillCurrent()) return;
        if (result === "registered") await open(false);
        else dialog.close();
      } catch {
        if (!stillCurrent()) return;
        error.textContent = "手続きが完了しませんでした。登録コードや期限を確認し、画面を開き直してください。";
      } finally {
        if (activeAction === token) {
          panel.inert = false;
          activeAction = 0;
          if (actionAbort === controller) actionAbort = null;
        }
      }
    };
    return el;
  }

  function register() {
    const input = item("input", "");
    input.type = "password";
    input.autocomplete = "off";
    const label = item("label", "登録コード");
    label.append(input);
    panel.append(item("p", "サーバーの register.code にあるコードを入力して、所有者のパスキーを登録してください。"), label,
      button("パスキーを登録", async ({ assertCurrent, signal }) => {
        const code = input.value.trim();
        input.value = "";
        const { publicKey } = await post("register", { code });
        assertCurrent();
        const challenge = publicKey.challenge;
        publicKey.challenge = decode(challenge);
        publicKey.user.id = decode(publicKey.user.id);
        const options = signal ? { publicKey, signal } : { publicKey };
        const { id, response } = await navigator.credentials.create(options);
        assertCurrent();
        await post("save", { code, challenge, credential: { id, rawId: id, type: "public-key", response: {
          clientDataJSON: encode(response.clientDataJSON), attestationObject: encode(response.attestationObject),
        } } });
        return "registered";
      }));
  }

  function delegate(state) {
    const { tools, grant } = state;
    panel.append(item("p", grant ? "委任の期限は " + date(grant.expiresAt) + " です。変更すると現在の委任を置き換えます。"
      : "委任中の操作はありません。ツールごとに実行条件を選んでください。"));
    const choices = tools.map(({ scope, server, tool }) => {
      const label = item("label", visible(server + " / " + JSON.stringify(tool)));
      const select = item("select", "");
      select.add(new Option("許可しない", "off"));
      select.add(new Option("毎回承認する", "step"));
      select.add(new Option("期限まで許可する", "allow"));
      if (grant?.scopes.includes(scope)) select.value = "allow";
      if (grant?.stepUpScopes.includes(scope)) select.value = "step";
      label.append(select);
      panel.append(label);
      return { scope, select };
    });
    const duration = item("input", "");
    Object.assign(duration, { type: "number", min: 1, max: 1440, value: 30 });
    const label = item("label", "委任する時間（1〜1440分）");
    label.append(duration);
    panel.append(label, button("パスキーで委任", async ({ assertCurrent, signal }) => {
      const selected = value => choices.filter(c => c.select.value === value).map(c => c.scope);
      const { challenge } = await post("propose", { scopes: selected("allow"), step_up: selected("step"), minutes: Number(duration.value) });
      assertCurrent();
      const assertion = await sign(state, challenge, signal);
      assertCurrent();
      await post("grant", { challenge, assertion });
    }));
    if (grant) panel.append(button("委任を取り消す", () => post("revoke", { mandate_id: grant.mandateId }), true));
  }

  function review(state) {
    const p = state.pending;
    displayed = p.id;
    const args = item("pre", visible(p.arguments));
    args.tabIndex = 0;
    const actions = item("div", "", "dialog-actions");
    const decide = async (approve, { assertCurrent, signal }) => {
      const assertion = await sign(state, p.challenge, signal);
      assertCurrent();
      if (displayed !== p.id || activeRun() !== p.run) throw new Error();
      await post("decide", { id: p.id, assertion, approve });
    };
    actions.append(
      button("拒否", ctx => decide(false, ctx), true),
      button("パスキーで承認", ctx => decide(true, ctx)),
    );
    panel.append(item("p", "まだ実行していません。承認すると、この内容で一度だけ実行します。"),
      item("strong", visible(p.server + " / " + JSON.stringify(p.tool))), args,
      item("p", "承認期限 " + date(p.expires)), actions);
  }

  async function open(approval) {
    const current = ++request;
    cancelAction();
    displayed = null;
    panel.replaceChildren();
    error.textContent = "";
    node("mcp-title").textContent = approval ? "MCP の操作を確認" : "MCP の権限";
    if (!dialog.open) dialog.showModal();
    try {
      const state = await post("status");
      if (current !== request || !dialog.open) return;
      if (!approval) {
        if (state.credential) delegate(state);
        else register();
        return;
      }
      if (state.pending?.run && state.pending.run === activeRun()) return review(state);
    } catch { /* present only a fixed message */ }
    if (current !== request || !dialog.open) return;
    error.textContent = "現在の状態を確認できません。画面を開き直してください。";
  }

  async function poll(current) {
    if (current !== generation) return;
    try {
      if (settings.hidden || activeRun() || displayed) {
        const state = await post("status");
        if (current !== generation) return;
        settings.hidden = false;
        wait.hidden = !state.pending || state.pending.run !== activeRun();
        if (displayed && !activeAction && (wait.hidden || state.pending.id !== displayed)) dialog.close();
      } else wait.hidden = true;
    } catch (e) {
      if (e.status === 404 || e.status === 403) return;
    }
    if (current === generation) timer = setTimeout(() => poll(current), 1000);
  }

  settings.onclick = () => open(false);
  wait.onclick = () => open(true);
  node("mcp-close").onclick = () => dialog.close();
  dialog.onclose = () => {
    if (dialog.open) return;
    request++;
    cancelAction();
    displayed = null;
    panel.replaceChildren();
  };
  return {
    start() { poll(++generation); },
    reset() {
      generation++;
      request++;
      cancelAction();
      displayed = null;
      clearTimeout(timer);
      dialog.close();
      panel.replaceChildren();
      settings.hidden = wait.hidden = true;
    },
  };
}
