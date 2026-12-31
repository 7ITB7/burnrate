/* Burn Rate AI layer. Runs only on Ken's own OpenRouter key, kept in this browser (localStorage).
   Monthly spending cap, live spend meter from OpenRouter's reported cost, answers cached on this device.
   The AI only reads numbers the page already computed. It can't trade, and it can't change the live sim. */
(function (root) {
  "use strict";
  const K = { key: "br.ai.key", model: "br.ai.model", cap: "br.ai.cap", spend: "br.ai.spend", cache: "br.ai.cache" };
  const DEFAULT_MODEL = "deepseek/deepseek-v4.1-flash-1214";
  const ls = {
    get(k, d) { try { const v = localStorage.getItem(k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } },
    set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full: cache is optional */ } },
    del(k) { try { localStorage.removeItem(k); } catch (e) {} },
  };
  const month = () => new Date().toISOString().slice(0, 7);

  const AI = {
    hasKey: () => !!ls.get(K.key, ""),
    key: () => ls.get(K.key, ""),
    setKey: (v) => (v ? ls.set(K.key, v.trim()) : ls.del(K.key)),
    model: () => ls.get(K.model, DEFAULT_MODEL),
    setModel: (m) => ls.set(K.model, m || DEFAULT_MODEL),
    cap: () => +ls.get(K.cap, 2),
    setCap: (v) => ls.set(K.cap, Math.max(0.1, +v || 2)),
    spent() { const s = ls.get(K.spend, {}); return s.month === month() ? +s.usd || 0 : 0; },
    addSpend(usd) { const s = ls.get(K.spend, {}); const m = month(); ls.set(K.spend, { month: m, usd: (s.month === m ? +s.usd || 0 : 0) + (+usd || 0) }); },
    clearCache() { ls.del(K.cache); },
    DEFAULT_MODEL,
  };

  function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0).toString(36); }
  function cacheGet(id) { const c = ls.get(K.cache, {}); return c[id] ? c[id].v : null; }
  function cachePut(id, v) {
    const c = ls.get(K.cache, {}); c[id] = { t: Date.now(), v };
    const ids = Object.keys(c); if (ids.length > 120) ids.sort((a, b) => c[a].t - c[b].t).slice(0, ids.length - 120).forEach((x) => delete c[x]);
    ls.set(K.cache, c);
  }

  // Pull the first JSON object or array out of a model reply.
  function parseJSON(text) {
    const t = String(text || "").replace(/^```(?:json)?/m, "").replace(/```\s*$/m, "");
    const i = Math.min(...["{", "["].map((ch) => { const k = t.indexOf(ch); return k < 0 ? Infinity : k; }));
    if (!isFinite(i)) throw new Error("The model didn't send back data I could read.");
    const close = t[i] === "{" ? "}" : "]", j = t.lastIndexOf(close);
    return JSON.parse(t.slice(i, j + 1));
  }

  /* ask({system, user, json, maxTokens, cacheId, temperature}) -> {text|data, cost, cached} */
  AI.ask = async function (o) {
    const model = o.model || AI.model();
    const id = "a" + hash(model + "|" + (o.cacheId || "") + "|" + o.system + "|" + o.user);
    const hit = cacheGet(id);
    if (hit && !o.fresh) return Object.assign({ cached: true, cost: 0 }, hit);
    if (o.peek) throw Object.assign(new Error("not cached"), { code: "miss" });
    if (!AI.hasKey()) throw Object.assign(new Error("Add your OpenRouter key in Settings to use this."), { code: "nokey" });
    if (AI.spent() >= AI.cap()) throw Object.assign(new Error(`This month's AI cap of $${AI.cap().toFixed(2)} is reached. You can raise it in Settings.`), { code: "cap" });
    let r;
    try {
      r = await fetch("https://openrouter.ai/api/v1/chat/completions", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: "Bearer " + AI.key(), "HTTP-Referer": location.origin, "X-Title": "Burn Rate" },
        body: JSON.stringify({
          model, max_tokens: o.maxTokens || 1400, temperature: o.temperature ?? 0.4, usage: { include: true },
          reasoning: { effort: "low" },
          messages: [{ role: "system", content: o.system }, { role: "user", content: o.user }],
          ...(o.json ? { response_format: { type: "json_object" } } : {}),
        }),
      });
    } catch (e) { throw new Error("Couldn't reach OpenRouter. Check your connection and your key."); }
    const body = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = body?.error?.message || r.statusText;
      if (r.status === 401) throw new Error("OpenRouter didn't accept the key. Check it in Settings.");
      if (r.status === 402) throw new Error("Your OpenRouter account is out of credit.");
      if ((r.status === 400 || r.status === 404) && /model/i.test(msg)) throw new Error("OpenRouter doesn't offer the model " + model + " right now. Pick another in Settings.");
      throw new Error("OpenRouter said: " + msg);
    }
    const cost = +body?.usage?.cost || 0;
    AI.addSpend(cost);
    const text = body?.choices?.[0]?.message?.content || "";
    const out = { text, model: body.model || model };
    if (o.json) out.data = parseJSON(text);
    cachePut(id, out);
    return Object.assign({ cached: false, cost }, out);
  };

  // Live model list (text models only), cheapest-first within a short curated set of families.
  AI.models = async function () {
    const r = await fetch("https://openrouter.ai/api/v1/models");
    if (!r.ok) throw new Error("Couldn't load the model list.");
    const j = await r.json();
    const fam = /^(google\/gemini|anthropic\/claude|openai\/gpt|deepseek\/|x-ai\/grok|qwen\/qwen3|mistralai\/|meta-llama\/llama-4|moonshotai\/kimi)/;
    return (j.data || [])
      .filter((m) => fam.test(m.id) && !/image|audio|tts|embed|vision-preview/i.test(m.id) && (m.architecture?.output_modalities || ["text"]).includes("text"))
      .map((m) => ({ id: m.id, name: m.name, inPerM: +m.pricing?.prompt * 1e6, outPerM: +m.pricing?.completion * 1e6, created: m.created }))
      .filter((m) => isFinite(m.inPerM) && m.inPerM >= 0 && m.inPerM < 20)
      .sort((a, b) => b.created - a.created).slice(0, 60)
      .sort((a, b) => a.inPerM - b.inPerM);
  };

  root.BRAI = AI;
})(typeof window !== "undefined" ? window : globalThis);
