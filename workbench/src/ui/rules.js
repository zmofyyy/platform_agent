/**
 * Event-source rule editor (dsh-style admission table).
 *
 * A rule says: when <condition> then <accept | infer | ignore>.
 * The first matching rule decides the tier and the strength of a request.
 * Drafts survive the 1.5s state refresh so you can edit without losing input.
 */
(function () {
  var drafts = {};

  function cloneRules(rules) {
    return (rules || []).map(function (r) {
      return { when: r.when || "", effect: r.effect || "infer", name: r.name || "" };
    });
  }

  function draftOf(source) {
    if (!drafts[source.id]) {
      drafts[source.id] = {
        rules: cloneRules(source.rules),
        agentMention: source.agentMention || "",
        allowedSenders: (source.allowedSenders || []).join(", "),
        bots: (source.bots || []).join(", ")
      };
    }
    return drafts[source.id];
  }

  function esc(value) {
    return String(value === null || value === undefined ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function effectOptions(current) {
    return ["accept", "infer", "ignore"].map(function (option) {
      return '<option value="' + option + '"' + (current === option ? " selected" : "") + ">" + option + "</option>";
    }).join("");
  }

  function renderRules(source) {
    var draft = draftOf(source);
    var rows = draft.rules.map(function (rule, index) {
      return '<div class="rule-row" data-i="' + index + '">' +
        '<input data-f="when" value="' + esc(rule.when) + '" placeholder="Condition, e.g. sender in allowlist and mentions_agent">' +
        '<select data-f="effect">' + effectOptions(rule.effect) + "</select>" +
        '<input data-f="name" value="' + esc(rule.name) + '" placeholder="Rule name">' +
        '<button class="no" data-rm="' + esc(source.id) + ":" + index + '">Remove</button>' +
        "</div>";
    }).join("");
    return '<div class="rules" data-src="' + esc(source.id) + '">' +
      '<div class="lbl">Authorization rules (first match wins)</div>' +
      (rows || '<div class="hint">No rules yet; without rules the workflow allowlist applies</div>') +
      '<div class="row" style="margin-top:8px">' +
        '<button data-add="' + esc(source.id) + '">+ Rule</button>' +
        '<button class="primary" data-save="' + esc(source.id) + '">Save rules</button>' +
        '<span class="tag" id="rule-msg-' + esc(source.id) + '"></span>' +
      "</div>" +
      '<div class="meta-row"><label>Agent mention</label><input data-meta="agentMention" value="' + esc(draft.agentMention) + '" placeholder="@codex"></div>' +
      '<div class="meta-row"><label>Allowed senders</label><input data-meta="allowedSenders" value="' + esc(draft.allowedSenders) + '" placeholder="github:team:platform, github:user:alice"></div>' +
      '<div class="meta-row"><label>Bots</label><input data-meta="bots" value="' + esc(draft.bots) + '" placeholder="github:bot:ci"></div>' +
    "</div>";
  }

  function sourceById(id) {
    var sources = (window.__wbState && window.__wbState.sources) || [];
    for (var i = 0; i < sources.length; i += 1) if (sources[i].id === id) return sources[i];
    return null;
  }

  function save(id) {
    var draft = drafts[id];
    if (!draft) return;
    var payload = {
      rules: draft.rules.filter(function (r) { return r.when && r.when.trim(); }),
      agentMention: draft.agentMention.trim() || undefined,
      allowedSenders: draft.allowedSenders.split(",").map(function (s) { return s.trim(); }).filter(Boolean),
      bots: draft.bots.split(",").map(function (s) { return s.trim(); }).filter(Boolean)
    };
    var message = document.getElementById("rule-msg-" + id);
    fetch("/api/sources/" + encodeURIComponent(id), {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.json().then(function (data) {
        if (message) message.textContent = res.ok ? "Saved" : (data.error || "Save failed");
        if (res.ok && data && data.id) {
          drafts[data.id] = {
            rules: cloneRules(data.rules),
            agentMention: data.agentMention || "",
            allowedSenders: (data.allowedSenders || []).join(", "),
            bots: (data.bots || []).join(", ")
          };
        }
        return data;
      });
    }).catch(function () {
      if (message) message.textContent = "Save failed";
    }).then(function () {
      if (window.WBRefresh) window.WBRefresh();
    });
  }

  function bind() {
    document.addEventListener("input", function (ev) {
      var el = ev.target;
      if (!el || !el.dataset) return;
      var block = el.closest(".rules");
      if (!block) return;
      var draft = drafts[block.getAttribute("data-src")];
      if (!draft) return;
      if (el.dataset.meta) {
        draft[el.dataset.meta] = el.value;
        return;
      }
      var row = el.closest(".rule-row");
      if (row && el.dataset.f) {
        var index = Number(row.getAttribute("data-i"));
        if (draft.rules[index]) draft.rules[index][el.dataset.f] = el.value;
      }
    });

    document.addEventListener("change", function (ev) {
      var el = ev.target;
      if (!el || !el.dataset || !el.dataset.f || el.tagName !== "SELECT") return;
      var row = el.closest(".rule-row");
      var block = row && row.closest(".rules");
      if (!block) return;
      var draft = drafts[block.getAttribute("data-src")];
      var index = Number(row.getAttribute("data-i"));
      if (draft && draft.rules[index]) draft.rules[index][el.dataset.f] = el.value;
    });

    document.addEventListener("click", function (ev) {
      var add = ev.target.getAttribute && ev.target.getAttribute("data-add");
      if (add) {
        var draft = drafts[add];
        if (draft) {
          draft.rules.push({ when: "", effect: "infer", name: "" });
          if (window.WBRefresh) window.WBRefresh();
        }
        return;
      }
      var remove = ev.target.getAttribute && ev.target.getAttribute("data-rm");
      if (remove) {
        var parts = remove.split(":");
        var target = drafts[parts[0]];
        if (target) {
          target.rules.splice(Number(parts[1]), 1);
          if (window.WBRefresh) window.WBRefresh();
        }
        return;
      }
      var saveId = ev.target.getAttribute && ev.target.getAttribute("data-save");
      if (saveId) save(saveId);
    });
  }

  window.WBRules = {
    draftOf: draftOf,
    renderRules: renderRules,
    bind: bind,
    resetDrafts: function () {
      for (var key in drafts) { if (Object.prototype.hasOwnProperty.call(drafts, key)) delete drafts[key]; }
    }
  };
})();
