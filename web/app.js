(function () {
  "use strict";

  var $ = function (id) { return document.getElementById(id); };
  var state = {
    status: null,
    checkin: null,
    quota: null,
    instances: [],
    chatSessionId: null,
    chatBusy: false,
    chatTurn: null,
    dispatchAssignmentId: null,
    dispatchTurn: null,
    lastSeq: 0,
    seenReports: {},
  };
  var es = null;

  function request(path, options) {
    var opts = options || {};
    var headers = opts.body !== undefined ? { "Content-Type": "application/json" } : {};
    return fetch(path, {
      method: opts.method || (opts.body !== undefined ? "POST" : "GET"),
      headers: headers,
      credentials: "same-origin",
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (res.status === 401) {
          showLogin();
          throw new Error("unauthorized");
        }
        if (!res.ok) throw new Error(data.error || ("HTTP " + res.status));
        return data;
      });
    });
  }

  function showLogin() {
    $("app-view").classList.add("hidden");
    $("login-view").classList.remove("hidden");
  }

  function showApp() {
    $("login-view").classList.add("hidden");
    $("app-view").classList.remove("hidden");
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text != null) node.textContent = text;
    return node;
  }

  // ---- status ----

  function renderStatus() {
    var line = $("status-line");
    line.textContent = "";
    var s = state.status;
    if (!s) return;
    var service = el("span");
    service.appendChild(el("span", "dot " + (s.ok ? "ok" : "err")));
    service.appendChild(document.createTextNode("服务 " + (s.ok ? "在线" : "离线")));
    line.appendChild(service);

    var cli = el("span");
    cli.appendChild(el("span", "dot " + (s.cliVersion && s.cliVersion.indexOf("unavailable") !== 0 ? "ok" : "err")));
    cli.appendChild(document.createTextNode("CodeBuddy CLI " + s.cliVersion));
    line.appendChild(cli);

    var login = el("span");
    login.appendChild(el("span", "dot " + (s.login && s.login.present ? "ok" : "err")));
    login.appendChild(document.createTextNode("登录 " + (s.login && s.login.present ? "已登录" : "未登录")));
    line.appendChild(login);

    line.appendChild(el("span", null, "实例 " + s.instances + " · 运行中 " + s.running + " · 会话 " + s.sessions));

    var c = state.checkin;
    var q = state.quota;
    if ((c && c.snapshot) || (q && q.ok)) {
      var snap = c && c.snapshot;
      var text = q && q.ok ? ("剩余积分 " + q.remaining + (q.plan ? "（" + q.plan + "）" : ""))
        : ("积分 " + (snap && snap.total_credits != null ? snap.total_credits : "?"));
      if (snap) {
        text += " · 连签 " + (snap.streak_days != null ? snap.streak_days : "?") + " 天"
          + (snap.checked_in ? " · 今日已签" : " · 今日未签");
      }
      line.appendChild(el("span", null, text));
    } else if (c) {
      line.appendChild(el("span", null, "签到：" + (c.report || c.result || "未知")));
    }
  }

  function refreshCheckin() {
    return Promise.all([
      request("/api/checkin").then(function (result) {
        state.checkin = { snapshot: result.snapshot || null, result: result.result, report: result.report };
      }).catch(function () {}),
      request("/api/quota").then(function (result) { state.quota = result; }).catch(function () {}),
    ]).then(renderStatus);
  }

  // ---- instances ----

  function renderInstances() {
    var list = $("instances-list");
    list.textContent = "";
    if (!state.instances.length) {
      list.appendChild(el("p", "muted", "还没有实例，在下方新建一个。"));
    }
    state.instances.forEach(function (worker) {
      var item = el("div", "instance-item");
      var info = el("div", "instance-info");
      info.appendChild(el("div", "instance-name", worker.name || worker.id));
      info.appendChild(el("div", "instance-meta", worker.id + " · " + worker.workspace));
      item.appendChild(info);
      var del = el("button", null, "删除");
      del.type = "button";
      del.addEventListener("click", function () {
        if (!window.confirm("删除实例 " + worker.id + "？")) return;
        request("/instances/" + worker.workspace_id + "/" + worker.instance, { method: "DELETE" })
          .then(refreshAll)
          .catch(function (err) { $("instance-error").textContent = err.message; });
      });
      item.appendChild(del);
      list.appendChild(item);
    });
    renderInstanceSelects();
  }

  function renderInstanceSelects() {
    ["chat-instance", "dispatch-instance"].forEach(function (id) {
      var select = $(id);
      var previous = select.value;
      select.textContent = "";
      state.instances.forEach(function (worker) {
        var option = document.createElement("option");
        option.value = worker.workspace_id + ":" + worker.instance;
        option.textContent = (worker.name || worker.id) + " · " + worker.workspace;
        select.appendChild(option);
      });
      if (previous && Array.prototype.some.call(select.options, function (o) { return o.value === previous; })) {
        select.value = previous;
      }
    });
  }

  function selectedInstance(selectId) {
    var raw = $(selectId).value;
    if (!raw) return null;
    var parts = raw.split(":");
    return { workspace_id: Number(parts[0]), instance: Number(parts[1]) };
  }

  // ---- chat ----

  function appendChatMessage(cls, text) {
    var node = el("div", "msg " + cls, text);
    $("chat-log").appendChild(node);
    $("chat-log").scrollTop = $("chat-log").scrollHeight;
    return node;
  }

  function appendTurn(turn) {
    var node = el("div", "msg assistant");
    var reasoning = el("div", "reasoning hidden");
    var tools = el("div", "tools");
    var text = el("div", "text");
    node.appendChild(reasoning);
    node.appendChild(tools);
    node.appendChild(text);
    $("chat-log").appendChild(node);
    $("chat-log").scrollTop = $("chat-log").scrollHeight;
    turn.node = node;
    turn.reasoningNode = reasoning;
    turn.toolsNode = tools;
    turn.textNode = text;
    turn.text = "";
    turn.reasoning = "";
    return turn;
  }

  function applyChatFrame(frame, turn) {
    if (!turn) return;
    var update = frame.update || {};
    if (frame.type === "chat") {
      if (update.kind === "text") {
        turn.text += update.text || "";
        turn.textNode.textContent = turn.text;
      } else if (update.kind === "reasoning") {
        turn.reasoning += update.text || "";
        turn.reasoningNode.textContent = turn.reasoning;
        turn.reasoningNode.classList.remove("hidden");
      } else if (update.kind === "tool_call") {
        var line = el("div", "tool", "工具 " + (update.name || "") + " · " + (update.status || ""));
        turn.toolsNode.appendChild(line);
      }
      $("chat-log").scrollTop = $("chat-log").scrollHeight;
    } else if (frame.type === "chat_end") {
      var end = el("div", "muted", "本轮结束：" + (frame.stopReason || ""));
      turn.node.appendChild(end);
      turn.done = true;
    }
  }

  function openChat() {
    var target = selectedInstance("chat-instance");
    if (!target) { $("chat-error").textContent = "先选择或新建一个实例"; return; }
    $("chat-error").textContent = "";
    request("/sessions", { body: target }).then(function (opened) {
      state.chatSessionId = opened.sessionId;
      state.chatTurn = null;
      $("chat-log").textContent = "";
      appendChatMessage("system", "已打开对话 · " + opened.sessionId + " · cwd " + opened.cwd);
    }).catch(function (err) { $("chat-error").textContent = err.message; });
  }

  function closeChat() {
    if (!state.chatSessionId) return;
    var id = state.chatSessionId;
    state.chatSessionId = null;
    request("/sessions/" + encodeURIComponent(id), { method: "DELETE" }).then(function () {
      appendChatMessage("system", "对话已关闭");
    }).catch(function (err) { $("chat-error").textContent = err.message; });
  }

  function sendChat(event) {
    event.preventDefault();
    if (!state.chatSessionId) { $("chat-error").textContent = "先打开对话"; return; }
    if (state.chatBusy) return;
    var input = $("chat-input");
    var text = input.value.trim();
    if (!text) return;
    $("chat-error").textContent = "";
    input.value = "";
    appendChatMessage("user", text);
    var turn = appendTurn({});
    state.chatTurn = turn;
    state.chatBusy = true;
    $("chat-send-btn").disabled = true;
    request("/sessions/" + encodeURIComponent(state.chatSessionId) + "/prompt", { body: { text: text } })
      .then(function (answer) {
        if (!turn.done) turn.node.appendChild(el("div", "muted", "本轮结束：" + (answer.stopReason || "")));
      })
      .catch(function (err) { $("chat-error").textContent = err.message; })
      .then(function () { state.chatBusy = false; $("chat-send-btn").disabled = false; });
  }

  // ---- dispatch ----

  function dispatchAssignment() {
    var target = selectedInstance("dispatch-instance");
    if (!target) { $("dispatch-error").textContent = "先选择或新建一个实例"; return; }
    var prompt = $("dispatch-prompt").value.trim();
    if (!prompt) { $("dispatch-error").textContent = "填写任务内容"; return; }
    var cwd = $("dispatch-cwd").value.trim();
    $("dispatch-error").textContent = "";
    var assignmentId = "web-" + Date.now();
    state.dispatchAssignmentId = assignmentId;
    state.dispatchTurn = null;
    $("dispatch-result").classList.remove("hidden");
    $("dispatch-meta").textContent = "Assignment " + assignmentId;
    $("dispatch-progress").textContent = "";
    $("dispatch-report").textContent = "";
    $("dispatch-report").className = "report";
    $("dispatch-btn").disabled = true;
    var payload = { assignmentId: assignmentId, prompt: prompt, workspace_id: target.workspace_id, instance: target.instance };
    if (cwd) payload.cwd = cwd;
    request("/assignments", { body: payload }).then(function () {
      $("dispatch-progress").textContent = "已受理，等待结果…";
    }).catch(function (err) {
      $("dispatch-error").textContent = err.message;
      $("dispatch-btn").disabled = false;
    });
  }

  function showDispatchReport(report) {
    var box = $("dispatch-report");
    box.className = "report " + (report.status || "");
    box.textContent = "[" + report.status + "] " + (report.summary || "");
  }

  // ---- reports ----

  function renderReports(rows) {
    var list = $("reports-list");
    list.textContent = "";
    if (!rows.length) list.appendChild(el("p", "muted", "暂无报告"));
    rows.forEach(function (row) {
      var item = el("div", "report-row");
      var head = el("div", "head");
      head.appendChild(el("span", "status " + row.status, row.status));
      head.appendChild(el("span", null, "#" + row.seq + " · " + row.assignmentId));
      head.appendChild(el("span", null, row.createdAt));
      if (row.sessionKey) head.appendChild(el("span", null, row.sessionKey));
      item.appendChild(head);
      item.appendChild(el("div", "summary", row.summary || ""));
      list.appendChild(item);
    });
  }

  function loadReports() {
    return request("/api/reports?limit=100").then(renderReports);
  }

  // ---- SSE ----

  function connectEvents() {
    if (es) es.close();
    var since = state.lastSeq || 0;
    es = new EventSource("/assignments/subscribe?since=" + encodeURIComponent(since));
    es.onmessage = function (event) {
      var frame;
      try { frame = JSON.parse(event.data); } catch (_) { return; }
      if (!frame) return;
      if (frame.type === "report") {
        if (Number.isFinite(frame.seq)) state.lastSeq = Math.max(state.lastSeq, frame.seq);
        onReport(frame);
      } else if (frame.type === "progress") {
        onProgress(frame);
      } else if (frame.type === "chat" || frame.type === "chat_end") {
        if (frame.sessionId && frame.sessionId === state.chatSessionId) applyChatFrame(frame, state.chatTurn);
      }
    };
    es.onerror = function () {
      // EventSource reconnects automatically; nothing else to do here.
    };
  }

  function onProgress(frame) {
    if (frame.assignmentId !== state.dispatchAssignmentId) return;
    var update = frame.update || {};
    var box = $("dispatch-progress");
    if (update.kind === "text" && update.text) box.textContent += update.text;
    else if (update.kind === "tool_call") box.textContent += "\n[工具] " + (update.name || "") + " " + (update.status || "");
  }

  function onReport(frame) {
    var report = frame.report || {};
    if (state.seenReports[frame.assignmentId]) return;
    state.seenReports[frame.assignmentId] = true;
    if (frame.assignmentId === state.dispatchAssignmentId) {
      showDispatchReport(report);
      $("dispatch-btn").disabled = false;
    }
    if (state.chatSessionId && report.sessionKey === state.chatSessionId) return;
    if ($("tab-reports").classList.contains("hidden")) return;
    loadReports().catch(function () {});
  }

  // ---- lifecycle ----

  function refreshAll() {
    return Promise.all([
      request("/api/status").then(function (s) { state.status = s; renderStatus(); }),
      request("/instances").then(function (list) { state.instances = Array.isArray(list) ? list : []; renderInstances(); }),
    ]).then(refreshCheckin).catch(function (err) { $("instance-error").textContent = err.message; });
  }

  function init() {
    showApp();
    refreshAll();
    loadReports().catch(function () {});
    connectEvents();
  }

  document.getElementById("login-form").addEventListener("submit", function (event) {
    event.preventDefault();
    $("login-error").textContent = "";
    request("/api/login", { body: { token: $("login-token").value } }).then(function () {
      $("login-token").value = "";
      init();
    }).catch(function (err) {
      $("login-error").textContent = err.message === "unauthorized" ? "令牌不正确" : err.message;
    });
  });

  $("checkin-btn").addEventListener("click", function () {
    var button = $("checkin-btn");
    button.disabled = true;
    request("/api/checkin", { method: "POST" }).then(function (result) {
      state.checkin = { snapshot: result.snapshot || null, result: result.result, report: result.report };
      return refreshCheckin().then(function () { return result; });
    }).then(function (result) {
      window.alert(result.report || result.result || "已完成");
    }).catch(function (err) { window.alert("签到失败：" + err.message); })
      .then(function () { button.disabled = false; });
  });

  $("logout-btn").addEventListener("click", function () {
    request("/api/logout", { method: "POST" }).then(function () {
      if (es) es.close();
      showLogin();
    });
  });

  $("instance-form").addEventListener("submit", function (event) {
    event.preventDefault();
    $("instance-error").textContent = "";
    request("/instances", {
      body: {
        workspace_id: Number($("instance-ws-id").value),
        workspace: $("instance-workspace").value.trim(),
        name: $("instance-name").value.trim(),
      },
    }).then(function () {
      $("instance-workspace").value = "";
      $("instance-name").value = "";
      return refreshAll();
    }).catch(function (err) { $("instance-error").textContent = err.message; });
  });

  $("chat-open-btn").addEventListener("click", openChat);
  $("chat-close-btn").addEventListener("click", closeChat);
  $("chat-form").addEventListener("submit", sendChat);
  $("dispatch-btn").addEventListener("click", dispatchAssignment);
  $("reports-refresh").addEventListener("click", function () { loadReports().catch(function () {}); });

  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (tab) {
    tab.addEventListener("click", function () {
      Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (t) { t.classList.remove("active"); });
      tab.classList.add("active");
      ["chat", "dispatch", "reports"].forEach(function (name) {
        $("tab-" + name).classList.toggle("hidden", name !== tab.dataset.tab);
      });
      if (tab.dataset.tab === "reports") loadReports().catch(function () {});
    });
  });

  request("/api/auth").then(function (result) {
    if (result.authenticated) init();
    else showLogin();
  }).catch(showLogin);
})();
