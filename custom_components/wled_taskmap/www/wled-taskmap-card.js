/* WLED Task Map card - visual LED rule builder.
   Add via dashboard: type "custom:wled-taskmap-card" (appears in the card picker). */

const SUGGESTED_STATES = ["unavailable", "unknown", "error", "problem", "on", "off", "open", "failed", "idle"];

// Known possible states per domain (besides unavailable/unknown, which always apply)
const DOMAIN_STATES = {
  light: ["on", "off"],
  switch: ["on", "off"],
  binary_sensor: ["on", "off"],
  input_boolean: ["on", "off"],
  automation: ["on", "off"],
  script: ["on", "off"],
  fan: ["on", "off"],
  cover: ["open", "closed", "opening", "closing"],
  lock: ["locked", "unlocked", "locking", "unlocking", "jammed"],
  person: ["home", "not_home"],
  device_tracker: ["home", "not_home"],
  sun: ["above_horizon", "below_horizon"],
  media_player: ["playing", "paused", "idle", "off", "on", "standby", "buffering"],
  vacuum: ["cleaning", "docked", "paused", "idle", "returning", "error"],
  climate: ["off", "heat", "cool", "heat_cool", "auto", "dry", "fan_only"],
  timer: ["idle", "active", "paused"],
  update: ["on", "off"],
  alarm_control_panel: ["disarmed", "armed_home", "armed_away", "armed_night", "pending", "triggered"],
  water_heater: ["off", "eco", "electric", "performance", "high_demand", "heat_pump", "gas"],
  calendar: ["on", "off"],
  weather: ["clear-night", "cloudy", "fog", "hail", "lightning", "partlycloudy", "pouring", "rainy", "snowy", "sunny", "windy"],
  printer: ["idle", "printing", "error"],
};

// Escapes user-controlled text (entity friendly_name, rule names) before it's
// interpolated into innerHTML template strings, so a crafted name can't inject
// markup/script into the dashboard.
function esc(value) {
  return String(value).replace(/[&<>"']/g, (c) => (
    { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
  ));
}

class WledTaskmapCard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._selected = new Set();
    this._rules = [];
    this._editing = null; // index being edited, or null
    this._formOpen = false;
    this._form = { entity: "", states: new Set(), color: "#FF0000", effect: "solid" };
    this._quiet = { start: "", end: "", mode: "off" };
    this._segment = 0;
    this._pet = { enabled: false, start: 0, size: 3, sources: [] };
    this._week = { enabled: false, start: 0, per_day: 5, week_start: "mon", day_start: "07:00", day_end: "23:00", color: "00A6FF", color2: "FFB300" };
    this._showSettings = false;
    this._dragging = false;
    this._dragMode = true;
    this._loaded = false;
  }

  setConfig(config) {
    const changed = this._config?.entry_id !== config?.entry_id;
    this._config = config || {};
    if (changed && this._hass) {
      this._entry = null;
      this._formOpen = false;
      this._selected.clear();
      this._liveKey = null;
      this._lastPoll = 0;
      this._load();
    }
  }
  static getConfigElement() { return document.createElement("wled-taskmap-card-editor"); }
  static getStubConfig() { return {}; }
  getCardSize() { return 5; }

  set hass(hass) {
    this._hass = hass;
    if (!this._loaded) { this._loaded = true; this._load(); return; }
    // light live refresh: every ~5s pull alert/connection state
    const now = Date.now();
    if (this._entry && (!this._lastPoll || now - this._lastPoll > 5000)) {
      this._lastPoll = now;
      this._poll();
    }
  }

  async _poll() {
    try {
      const data = await this._hass.callWS({ type: "wled_taskmap/get_config" });
      const fresh = (data.entries || []).find((e) => e.entry_id === this._entry?.entry_id);
      if (!fresh) return;
      const key = JSON.stringify([fresh.active, fresh.alerting, fresh.acked, fresh.offline, fresh.pet?.mood, fresh.paused]);
      if (key !== this._liveKey) {
        this._liveKey = key;
        Object.assign(this._entry, {
          active: fresh.active, alerting: fresh.alerting, acked: fresh.acked,
          offline: fresh.offline, offline_since: fresh.offline_since,
          paused: fresh.paused, webhook_id: fresh.webhook_id,
        });
        if (this._pet) this._pet.mood = fresh.pet?.mood;
        if (!this._formOpen) this._render();
      }
    } catch (e) { /* transient */ }
  }

  async _ack(i) {
    const res = await this._hass.callWS({
      type: "wled_taskmap/ack_rule", entry_id: this._entry.entry_id, index: i,
    });
    this._entry.acked = res.acked;
    this._render();
  }

  async _togglePause(i) {
    this._rules[i].enabled = this._rules[i].enabled === false;
    await this._save();
    this._render();
  }

  async _duplicate(i) {
    const copy = JSON.parse(JSON.stringify(this._rules[i]));
    copy.name = copy.name ? copy.name + " (copy)" : "";
    this._rules.splice(i + 1, 0, copy);
    await this._save();
    this._render();
  }

  async _move(from, to) {
    if (to < 0 || to >= this._rules.length || from === to) return;
    const [r] = this._rules.splice(from, 1);
    this._rules.splice(to, 0, r);
    await this._save();
    this._render();
  }

  async _load() {
    const request = this._loadRequest = (this._loadRequest || 0) + 1;
    try {
      const data = await this._hass.callWS({ type: "wled_taskmap/get_config" });
      if (request !== this._loadRequest) return;
      const entries = data.entries || [];
      this._entry = this._config.entry_id
        ? entries.find((e) => e.entry_id === this._config.entry_id)
        : entries[0];
      if (this._entry) {
        this._rules = JSON.parse(JSON.stringify(this._entry.rules || []));
        this._quiet = Object.assign({ start: "", end: "", mode: "off", dim: 25 }, this._entry.quiet || {});
        this._intensity = this._entry.intensity ?? 100;
        this._segment = this._entry.segment ?? 0;
        this._pet = Object.assign({ enabled: false, start: 0, size: 3, sources: [] }, this._entry.pet || {});
        this._week = Object.assign(this._week, this._entry.week || {});
      }
      this._render();
    } catch (e) {
      if (request !== this._loadRequest) return;
      this.shadowRoot.innerHTML = `<ha-card><div style="padding:16px">WLED Task Map: ${esc(e.message || e)}</div></ha-card>`;
    }
  }

  async _save() {
    await this._hass.callWS({
      type: "wled_taskmap/save_rules",
      entry_id: this._entry.entry_id,
      rules: this._rules.map((r) => ({
        entity_id: r.entity_id,
        leds: r.leds,
        color: r.color.replace("#", "").toUpperCase(),
        alert_states: r.alert_states,
        effect: r.effect || "solid",
        for_minutes: r.for_minutes || 0,
        fill_min: r.fill_min ?? 0,
        fill_max: r.fill_max ?? 100,
        fill_min_entity: r.fill_min_entity || "",
        fill_max_entity: r.fill_max_entity || "",
        color2: r.color2 || "",
        enabled: r.enabled !== false,
        name: r.name || "",
        cond_entity: r.cond_entity || "",
        cond_state: r.cond_state || "",
        notify: r.notify || "",
      })),
    });
  }

  async _saveQuiet() {
    await this._hass.callWS({
      type: "wled_taskmap/save_settings",
      entry_id: this._entry.entry_id,
      quiet_start: this._quiet.start || "",
      quiet_end: this._quiet.end || "",
      quiet_mode: this._quiet.mode || "off",
      segment: parseInt(this._segment, 10) || 0,
      quiet_dim: Math.min(50, Math.max(5, parseInt(this._quiet.dim, 10) || 25)),
      intensity: Math.min(100, Math.max(10, parseInt(this._intensity, 10) || 100)),
    });
  }

  async _testRule(i) {
    const r = this._rules[i];
    await this._hass.callWS({
      type: "wled_taskmap/test_rule",
      entry_id: this._entry.entry_id,
      leds: r.leds,
      color: r.effect === "value_gradient" ? WledTaskmapCard._ruleColorAt(r, r.leds[0], this._hass.states[r.entity_id]?.state, this._hass.states).slice(1).toUpperCase() : r.color,
    });
  }

  async _savePet() {
    await this._hass.callWS({
      type: "wled_taskmap/save_pet",
      entry_id: this._entry.entry_id,
      enabled: !!this._pet.enabled,
      start: parseInt(this._pet.start, 10) || 0,
      size: Math.max(2, parseInt(this._pet.size, 10) || 3),
      sources: this._pet.sources || [],
    });
  }

  async _saveWeek() {
    await this._hass.callWS({
      type: "wled_taskmap/save_week",
      entry_id: this._entry.entry_id,
      enabled: !!this._week.enabled,
      start: parseInt(this._week.start, 10) || 0,
      per_day: Math.max(1, parseInt(this._week.per_day, 10) || 5),
      week_start: this._week.week_start === "sun" ? "sun" : "mon",
      day_start: this._week.day_start || "07:00",
      day_end: this._week.day_end || "23:00",
      color: (this._week.color || "00A6FF").replace("#", "").toUpperCase(),
      color2: (this._week.color2 || "").replace("#", "").toUpperCase(),
    });
  }

  _exportConfig() {
    const data = {
      wled_taskmap_export: 1,
      rules: this._rules,
      quiet: this._quiet,
      intensity: this._intensity,
      segment: this._segment,
      week: this._week,
      pet: this._pet,
    };
    const blob = new Blob([JSON.stringify(data, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = "wled-taskmap-backup.json";
    a.click();
    URL.revokeObjectURL(a.href);
  }

  async _importConfig(file) {
    try {
      const data = JSON.parse(await file.text());
      if (!data.wled_taskmap_export || !Array.isArray(data.rules)) {
        return this._flash("Not a WLED Task Map backup file");
      }
      this._rules = data.rules;
      await this._save();
      if (data.quiet) { this._quiet = data.quiet; }
      if (data.intensity != null) this._intensity = data.intensity;
      if (data.segment != null) this._segment = data.segment;
      await this._saveQuiet();
      if (data.week) { this._week = data.week; await this._saveWeek(); }
      if (data.pet) { this._pet = data.pet; await this._savePet(); }
      this._render();
      this._flash(`Imported ${data.rules.length} rule(s) and settings`);
    } catch (e) {
      this._flash("Import failed: " + (e.message || e));
    }
  }

  _moreInfo(entityId) {
    const ev = new CustomEvent("hass-more-info", {
      bubbles: true, composed: true, detail: { entityId },
    });
    this.dispatchEvent(ev);
  }

  // ---------- interactions ----------

  _toggleLed(i) {
    if (this._selected.has(i)) this._selected.delete(i); else this._selected.add(i);
    this._render();
  }

  _openForm(editIndex = null) {
    this._formOpen = true;
    this._editing = editIndex;
    if (editIndex !== null) {
      const r = this._rules[editIndex];
      this._selected = new Set(r.leds);
      this._form = {
        entity: r.entity_id,
        states: new Set(r.alert_states.split(",").map((s) => s.trim()).filter(Boolean)),
        color: "#" + r.color.replace("#", ""),
        effect: r.effect || "solid",
        forMin: r.for_minutes || 0,
        fillMin: r.fill_min ?? 0,
        fillMax: r.fill_max ?? 100,
        fillMinEntity: r.fill_min_entity || "",
        fillMaxEntity: r.fill_max_entity || "",
        colorStyle: r.color2 === "RAINBOW" ? "rainbow" : r.color2 ? "gradient" : "single",
        color2: r.color2 && r.color2 !== "RAINBOW" ? "#" + r.color2 : "#00C853",
        name: r.name || "",
        enabled: r.enabled !== false,
        static: !r.entity_id,
        condEntity: r.cond_entity || "",
        condState: r.cond_state || "",
        notify: r.notify || "",
      };
    } else {
      this._form = { entity: "", states: new Set(["unavailable", "error"]), color: "#FF0000", effect: "solid", forMin: 0, fillMin: 0, fillMax: 100, fillMinEntity: "", fillMaxEntity: "", colorStyle: "single", color2: "#00C853", name: "", enabled: true, static: false, condEntity: "", condState: "", notify: "" };
    }
    this._render();
  }

  _openStarter(preset) {
    this._openForm(null);
    Object.assign(this._form, preset);
    this._render();
  }

  _closeForm() {
    this._formOpen = false;
    this._editing = null;
    this._selected.clear();
    this._render();
  }

  async _submitForm() {
    const leds = [...this._selected].sort((a, b) => a - b);
    const isStatic = !!this._form.static;
    const entity = isStatic ? "" : this._form.entity.trim();
    if (!isStatic && (!entity || !this._hass.states[entity])) return this._flash("Pick a valid entity");
    if (!leds.length) return this._flash("Tap some LEDs on the strip first");
    const isTodo = entity.startsWith("todo.");
    const isGradient = this._form.effect === "value_gradient";
    const isFill = this._form.effect === "fill" || isGradient;
    if (isStatic && isFill) return this._flash("Numeric effects need a sensor");
    if (isGradient && this._form.colorStyle === "single") return this._flash("Choose gradient or rainbow colors");
    if (isFill && (!Number.isFinite(Number(this._form.fillMin)) || !Number.isFinite(Number(this._form.fillMax)) || Number(this._form.fillMax) <= Number(this._form.fillMin))) return this._flash("Maximum must be greater than minimum");
    for (const id of [this._form.fillMinEntity, this._form.fillMaxEntity]) {
      if (isFill && id?.trim() && !this._hass.states[id.trim()]) return this._flash("Pick valid range entities");
    }
    const cond = (this._form.condEntity || "").trim();
    if (cond && !this._hass.states[cond]) return this._flash("The 'only while' entity doesn't exist");
    if (!isStatic && !isTodo && !isFill && !this._form.states.size) return this._flash("Pick at least one state");
    const rule = {
      entity_id: entity,
      leds,
      color: this._form.color.replace("#", "").toUpperCase(),
      alert_states: [...this._form.states].join(","),
      effect: this._form.effect || "solid",
      for_minutes: Math.max(0, parseFloat(this._form.forMin) || 0),
      fill_min: parseFloat(this._form.fillMin) || 0,
      fill_max: Number.isFinite(parseFloat(this._form.fillMax)) ? parseFloat(this._form.fillMax) : 100,
      fill_min_entity: (this._form.fillMinEntity || "").trim(),
      fill_max_entity: (this._form.fillMaxEntity || "").trim(),
      color2: this._form.colorStyle === "rainbow" ? "RAINBOW"
        : this._form.colorStyle === "gradient" ? this._form.color2.replace("#", "").toUpperCase() : "",
      name: (this._form.name || "").trim(),
      enabled: this._form.enabled !== false,
      cond_entity: (this._form.condEntity || "").trim(),
      cond_state: (this._form.condState || "").trim(),
      notify: (this._form.notify || "").trim().replace(/^notify\./, ""),
    };
    if (this._editing !== null) this._rules[this._editing] = rule;
    else this._rules.push(rule);
    await this._save();
    this._closeForm();
  }

  async _deleteRule(i) {
    clearTimeout(this._undoTimer);
    this._undo = { rule: this._rules[i], index: i };
    this._rules.splice(i, 1);
    await this._save();
    this._render();
    this._undoTimer = setTimeout(() => { this._undo = null; this._render(); }, 6000);
  }

  async _undoDelete() {
    if (!this._undo) return;
    clearTimeout(this._undoTimer);
    this._rules.splice(Math.min(this._undo.index, this._rules.length), 0, this._undo.rule);
    this._undo = null;
    await this._save();
    this._render();
  }

  _flash(msg) {
    const el = this.shadowRoot.querySelector(".flash");
    if (el) { el.textContent = msg; el.style.opacity = 1; setTimeout(() => (el.style.opacity = 0), 2500); }
  }

  _entityStateSuggestions() {
    const entity = this._form.entity.trim();
    const st = this._hass.states[entity];
    const set = new Set();
    if (st) {
      // Entity-specific possible states, most relevant first
      const domain = entity.split(".")[0];
      const attrs = st.attributes || {};
      // Enum sensors / select / input_select expose their full option list
      (attrs.options || []).forEach((o) => set.add(String(o)));
      if (domain === "climate") (attrs.hvac_modes || []).forEach((m) => set.add(String(m)));
      (DOMAIN_STATES[domain] || []).forEach((s) => set.add(s));
      set.add(st.state); // whatever it reports right now
      set.add("unavailable");
      set.add("unknown");
    } else {
      SUGGESTED_STATES.forEach((s) => set.add(s));
    }
    this._form.states.forEach((s) => set.add(s));
    return [...set];
  }

  // ---------- rendering ----------

  _starterHtml() {
    const states = this._hass.states;
    const ids = Object.keys(states);
    const battery = ids.find((e) => states[e].attributes?.device_class === "battery"
      && /phone|pixel|iphone|galaxy/i.test(states[e].attributes?.friendly_name || e))
      || ids.find((e) => states[e].attributes?.device_class === "battery");
    const todo = ids.find((e) => e.startsWith("todo."));
    const opts = [];
    if (battery) opts.push(`<button class="chip starter" data-starter="battery" data-ent="${esc(battery)}"><ha-icon icon="mdi:battery-70"></ha-icon> Battery gauge for ${esc(states[battery].attributes?.friendly_name || battery)}</button>`);
    if (todo) opts.push(`<button class="chip starter" data-starter="todo" data-ent="${esc(todo)}"><ha-icon icon="mdi:format-list-checks"></ha-icon> Light up when ${esc(states[todo].attributes?.friendly_name || todo)} has items</button>`);
    opts.push(`<button class="chip starter" data-starter="unavailable"><ha-icon icon="mdi:alert-outline"></ha-icon> Alert when a device goes unavailable</button>`);
    return `<div class="empty">No alerts yet — try one of these, or tap “Add alert”:</div>
      <div class="chips" style="margin:4px 0 8px">${opts.join("")}</div>`;
  }

  static _hsv2hex(h, s, v) {
    const f = (n) => { const k = (n + h * 6) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
    return "#" + [f(5), f(3), f(1)].map((x) => Math.round(x * 255).toString(16).padStart(2, "0")).join("");
  }

  static _hex2hsv(hex) {
    const r = parseInt(hex.slice(1, 3), 16) / 255, g = parseInt(hex.slice(3, 5), 16) / 255, b = parseInt(hex.slice(5, 7), 16) / 255;
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
    let h = 0;
    if (d) h = mx === r ? ((g - b) / d % 6) / 6 : mx === g ? ((b - r) / d + 2) / 6 : ((r - g) / d + 4) / 6;
    if (h < 0) h += 1;
    return [h, mx ? d / mx : 0, mx];
  }

  _previewColor(i) {
    // Gradient/rainbow-aware color for selected LED i (matches backend hue blending)
    const sel = [...this._selected].sort((a, b) => a - b);
    const pos = sel.indexOf(i), n = sel.length;
    const t = this._form.effect === "value_gradient" ? WledTaskmapCard._valueFraction(this._hass.states[this._form.entity.trim()]?.state, ...WledTaskmapCard._fillBounds(this._hass.states, this._form.fillMin, this._form.fillMax, this._form.fillMinEntity, this._form.fillMaxEntity)) : n > 1 ? pos / (n - 1) : 0;
    if (t === null) return "#000000";
    if (this._form.colorStyle === "rainbow") return WledTaskmapCard._hsv2hex(0.75 * t, 1, 1);
    if (this._form.colorStyle === "gradient") {
      const [h1, s1, v1] = WledTaskmapCard._hex2hsv(this._form.color);
      const [h2, s2, v2] = WledTaskmapCard._hex2hsv(this._form.color2);
      let dh = h2 - h1;
      if (dh > 0.5) dh -= 1; else if (dh < -0.5) dh += 1;
      return WledTaskmapCard._hsv2hex(((h1 + dh * t) % 1 + 1) % 1, s1 + (s2 - s1) * t, v1 + (v2 - v1) * t);
    }
    return this._form.color;
  }

  static _fillBounds(states, min, max, minEntity, maxEntity) {
    const fixed = [Number(min), Number(max)];
    const bounds = [minEntity, maxEntity].map((id, i) => {
      const raw = states?.[id]?.state;
      return raw != null && String(raw).trim() !== "" && Number.isFinite(Number(raw)) ? Number(raw) : fixed[i];
    });
    return bounds[1] > bounds[0] ? bounds : fixed;
  }

  static _valueFraction(value, min, max) {
    const v = Number(value), lo = Number(min), hi = Number(max);
    if (value == null || String(value).trim() === "" || ![v, lo, hi].every(Number.isFinite) || hi <= lo) return null;
    return Math.max(0, Math.min(1, (v - lo) / (hi - lo)));
  }

  static _ruleColorAt(rule, i, value, states) {
    const block = [...rule.leds].sort((a, b) => a - b);
    const pos = block.indexOf(i), n = block.length;
    const t = rule.effect === "value_gradient" ? WledTaskmapCard._valueFraction(value, ...WledTaskmapCard._fillBounds(states, rule.fill_min ?? 0, rule.fill_max ?? 100, rule.fill_min_entity, rule.fill_max_entity)) : n > 1 ? pos / (n - 1) : 0;
    if (t === null) return "#000000";
    if (rule.color2 === "RAINBOW") return WledTaskmapCard._hsv2hex(0.75 * t, 1, 1);
    if (rule.color2) {
      const [h1, s1, v1] = WledTaskmapCard._hex2hsv("#" + rule.color);
      const [h2, s2, v2] = WledTaskmapCard._hex2hsv("#" + rule.color2);
      let dh = h2 - h1;
      if (dh > 0.5) dh -= 1; else if (dh < -0.5) dh += 1;
      return WledTaskmapCard._hsv2hex(((h1 + dh * t) % 1 + 1) % 1, s1 + (s2 - s1) * t, v1 + (v2 - v1) * t);
    }
    return "#" + rule.color;
  }

  _ledColor(i) {
    if (this._selected.has(i)) return null; // selection style wins
    for (let r = this._rules.length - 1; r >= 0; r--) {
      if (this._rules[r].leds.includes(i)) return WledTaskmapCard._ruleColorAt(this._rules[r], i, this._hass.states[this._rules[r].entity_id]?.state, this._hass.states);
    }
    return null;
  }

  _render() {
    if (!this._entry) {
      this.shadowRoot.innerHTML =
        `<ha-card><div style="padding:16px">No WLED Task Map device found. Add the integration first (Settings → Devices &amp; Services).</div></ha-card>`;
      return;
    }
    const n = this._entry.led_count || 30;
    const isGradient = this._form.effect === "value_gradient";
    const isFill = this._form.effect === "fill" || isGradient;
    const entId = this._form.entity.trim();
    const editingTodo = !isFill && entId.startsWith("todo.");
    const entState = this._hass.states[entId];
    // Numeric sensor (battery %, temperature...) without a fixed option list
    const isNumeric = !isFill && !editingTodo && !!entState
      && !(entState.attributes || {}).options
      && entState.state !== "" && !isNaN(parseFloat(entState.state)) && isFinite(entState.state);

    const live = this._entry.active || {};
    // day markers under the first LED of each week-board block
    const dayLbl = {};
    if (this._week?.enabled) {
      const letters = this._week.week_start === "sun"
        ? ["S", "M", "T", "W", "T", "F", "S"] : ["M", "T", "W", "T", "F", "S", "S"];
      const per = Math.max(1, parseInt(this._week.per_day, 10) || 5);
      const wstart = parseInt(this._week.start, 10) || 0;
      for (let d = 0; d < 7; d++) dayLbl[wstart + d * per] = letters[d];
    }
    const leds = Array.from({ length: n }, (_, i) => {
      const ruleColor = this._ledColor(i);
      const sel = this._selected.has(i);
      const pc = sel ? this._previewColor(i) : null;
      const liveColor = !this._formOpen && live[i] ? "#" + live[i] : null;
      const style = sel
        ? `background:${pc};box-shadow:0 0 6px ${pc};border-color:var(--primary-text-color)`
        : liveColor
        ? `background:${liveColor};box-shadow:0 0 8px ${liveColor}`
        : ruleColor
        ? `background:${ruleColor};opacity:.45`
        : "";
      return `<div class="led ${sel ? "sel" : ""}" data-i="${i}" ${dayLbl[i] ? `data-lbl="${dayLbl[i]}"` : ""} style="${style}" title="LED ${i}${liveColor ? " (lit now)" : ""}"></div>`;
    }).join("");

    const alerting = new Set(this._entry.alerting || []);
    const acked = new Set(this._entry.acked || []);
    const rules = this._rules.map((r, i) => {
      const paused = r.enabled === false;
      const isStatic = !r.entity_id;
      const name = r.name || (isStatic ? "Static light" : this._hass.states[r.entity_id]?.attributes?.friendly_name || r.entity_id);
      const when = isStatic
        ? "always lit"
        : r.effect === "value_gradient"
        ? `color follows ${esc(r.fill_min_entity || String(r.fill_min ?? 0))}–${esc(r.fill_max_entity || String(r.fill_max ?? 100))}`
        : r.effect === "fill"
        ? `fills ${esc(r.fill_min_entity || String(r.fill_min ?? 0))}–${esc(r.fill_max_entity || String(r.fill_max ?? 100))}`
        : r.entity_id.startsWith("todo.")
        ? "has pending items"
        : `is ${esc(r.alert_states.split(",").join(" / "))}`;
      const ledsTxt = r.leds.length > 6 ? `${r.leds.length} LEDs` : `LED ${r.leds.join(", ")}`;
      const fx = (r.effect === "blink" ? " · blinks" : r.effect === "pulse" ? " · pulses" : r.effect === "fill" ? " · fill bar" : "")
        + (r.color2 === "RAINBOW" ? " · rainbow" : r.color2 ? " · gradient" : "")
        + (r.for_minutes > 0 ? ` · after ${r.for_minutes}m` : "")
        + (r.cond_entity ? ` · while ${r.cond_entity.split(".").pop()} is ${r.cond_state || "on"}` : "")
        + (r.notify ? " · notifies" : "")
        + (paused ? " · paused" : acked.has(i) ? " · silenced" : "");
      const ackBtn = !paused && !isStatic && (alerting.has(i) || acked.has(i))
        ? `<button class="icon" data-ack="${i}" title="${acked.has(i) ? "Un-silence" : "Silence until the state changes"}">${acked.has(i) ? '<ha-icon icon="mdi:bell-off-outline"></ha-icon>' : '<ha-icon icon="mdi:bell-ring-outline"></ha-icon>'}</button>`
        : "";
      return `<div class="rule ${paused ? "paused" : ""}" draggable="true" data-idx="${i}">
        <div class="rmain">
          <span class="drag" title="Drag to reorder (later rules win on shared LEDs)"><ha-icon icon="mdi:drag-vertical"></ha-icon></span>
          <span class="dot" style="background:#${r.color}${alerting.has(i) && !paused ? ";box-shadow:0 0 6px #" + r.color : ""}"></span>
          <span class="rtext" ${isStatic ? "" : `data-info="${esc(r.entity_id)}"`} title="${isStatic ? "" : "Show entity details"}"><b>${esc(name)}</b> ${when} → ${ledsTxt}${fx}</span>
        </div>
        <div class="ractions">
          ${ackBtn}
          <button class="icon" data-pause="${i}" title="${paused ? "Resume this alert" : "Pause this alert"}">${paused ? '<ha-icon icon="mdi:play"></ha-icon>' : '<ha-icon icon="mdi:pause"></ha-icon>'}</button>
          <button class="icon" data-dup="${i}" title="Duplicate"><ha-icon icon="mdi:content-copy"></ha-icon></button>
          <button class="icon" data-test="${i}" title="Flash these LEDs on the strip"><ha-icon icon="mdi:flashlight"></ha-icon></button>
          <button class="icon" data-edit="${i}" title="Edit"><ha-icon icon="mdi:pencil-outline"></ha-icon></button>
          <button class="icon" data-del="${i}" title="Delete"><ha-icon icon="mdi:delete-outline"></ha-icon></button>
        </div>
      </div>`;
    }).join("") || (this._formOpen ? "" : this._starterHtml());

    const stateChips = this._formOpen && !editingTodo
      ? this._entityStateSuggestions().map((s) =>
          `<button class="chip ${this._form.states.has(s) ? "on" : ""}" data-state="${s}">${s}</button>`
        ).join("")
      : "";

    const entityOptions = this._formOpen
      ? Object.keys(this._hass.states).sort().map((e) => `<option value="${e}">`).join("")
      : "";

    const form = this._formOpen ? `
      <div class="form">
        <div class="step"><span class="num">1</span> Tap the LEDs on the strip above that should light up <span class="count">(${this._selected.size} selected)</span></div>
        <div class="step"><span class="num">2</span> When this entity…
          <button class="chip ${this._form.static ? "on" : ""}" style="margin-left:8px" data-static title="No entity: these LEDs are simply always lit in the chosen color">no entity — always lit</button></div>
        ${this._form.static ? `<div class="hint">Static light: these LEDs are always lit in the chosen color. Pause ⏸ the rule to turn them off.</div>`
          : `<input class="entity" list="entities" placeholder="Start typing… e.g. sensor.printer" value="${esc(this._form.entity)}">
        <datalist id="entities">${entityOptions}</datalist>`}
        ${this._form.static ? "" : isFill
          ? `<div class="step"><span class="num">3</span> ${isGradient ? "Change LED color as its value goes from" : "Fill the LEDs as its value goes from"}
             <input type="number" class="fillmin" value="${this._form.fillMin}" style="width:64px"> to
             <input type="number" class="fillmax" value="${this._form.fillMax}" style="width:64px"></div>
              <div class="step">Min entity (optional) <input class="fillminentity" list="entities" placeholder="sensor.daily_low" value="${esc(this._form.fillMinEntity || "")}"></div>
              <div class="step">Max entity (optional) <input class="fillmaxentity" list="entities" placeholder="sensor.daily_high" value="${esc(this._form.fillMaxEntity || "")}"></div>
              <div class="hint">Leave entity fields empty for fixed bounds. Numeric fields are fallback values; if the resolved maximum is not greater than the minimum, both fixed bounds are used. Template sensors are supported.</div>
             <div class="hint">${isGradient ? "All selected LEDs show the same color based on the sensor value. Unknown or unavailable values deactivate the rule." : "Progress bar: at the first value no LEDs are lit, at the second all selected LEDs are. E.g. 0 to 100 for a print-progress sensor."}</div>`
          : editingTodo
          ? `<div class="hint">To-do list: lights up whenever it has pending items.</div>`
          : isNumeric
          ? `<div class="step"><span class="num">3</span> What should the LEDs show?</div>
             <div class="chips"><button class="chip tobar">Show its level as a ${this._form.colorStyle !== "single" ? this._form.colorStyle + " " : ""}bar (no conditions needed)</button></div>
             <div class="hint" style="margin:8px 0 4px">…or alert only when its value is:</div>
             <div class="chips">
               <select class="cmpop">
                 <option value="<">below</option><option value=">">above</option>
                 <option value="<=">at most</option><option value=">=">at least</option>
                 <option value="=">exactly</option><option value="!=">not</option>
               </select>
               <input type="number" class="cmpval" placeholder="${entState.state}" style="width:80px">
               <button class="chip addcmp">add</button>
               ${["unavailable","unknown"].map((s) =>
                 `<button class="chip ${this._form.states.has(s) ? "on" : ""}" data-state="${s}">${s}</button>`).join("")}
             </div>
             <div class="chips" style="margin-top:6px">${[...this._form.states].filter((s)=>!["unavailable","unknown"].includes(s)).map((s) =>
               `<button class="chip on" data-state="${s}">${s} ×</button>`).join("")}</div>
             <div class="hint">Current value: <b>${entState.state}</b>${entState.attributes.unit_of_measurement ? " " + entState.attributes.unit_of_measurement : ""}. E.g. battery: “below 20” to alert when low.</div>`
          : `<div class="step"><span class="num">3</span> …is in one of these states</div><div class="chips">${stateChips}
             <input class="newstate" placeholder="other…" size="8"></div>
             <div class="hint">Number sensor? Type a comparison instead, e.g. <b>&gt;80</b> or <b>&lt;20</b></div>`}
        <div class="step"><span class="num">${this._form.static || editingTodo ? 3 : 4}</span> Light them in this color
          <select class="colorstyle">
            <option value="single" ${this._form.colorStyle === "single" ? "selected" : ""}>single</option>
            <option value="gradient" ${this._form.colorStyle === "gradient" ? "selected" : ""}>gradient</option>
            <option value="rainbow" ${this._form.colorStyle === "rainbow" ? "selected" : ""}>rainbow</option>
          </select>
          ${this._form.colorStyle !== "rainbow" ? `<input type="color" class="color" value="${this._form.color}">` : ""}
          ${this._form.colorStyle === "gradient" ? `→ <input type="color" class="color2" value="${this._form.color2}">` : ""}
          <span class="chips" style="display:inline-flex;margin-left:10px">
            ${["solid","blink","pulse","fill","value_gradient"].map((e) =>
              `<button class="chip ${this._form.effect === e ? "on" : ""}" data-effect="${e}">${e === "value_gradient" ? "Value Gradient" : e}</button>`).join("")}
          </span></div>
        <div class="step"><ha-icon icon="mdi:tag-outline"></ha-icon> Name (optional)
          <input class="rulename" placeholder="e.g. Printer health" value="${esc(this._form.name || "")}" style="width:200px;background:var(--card-background-color);color:var(--primary-text-color);border:1px solid var(--divider-color);border-radius:6px;padding:5px 6px"></div>
        <div class="step"><ha-icon icon="mdi:filter-outline"></ha-icon> Only while (optional)
          <input class="condent" list="entities" placeholder="e.g. person.nishith or schedule.work" value="${esc(this._form.condEntity || "")}" style="width:210px;background:var(--card-background-color);color:var(--primary-text-color);border:1px solid var(--divider-color);border-radius:6px;padding:5px 6px">
          is <input class="condst" placeholder="on" value="${esc(this._form.condState || "")}" size="8" style="background:var(--card-background-color);color:var(--primary-text-color);border:1px solid var(--divider-color);border-radius:6px;padding:5px 6px"></div>
        <div class="step"><ha-icon icon="mdi:cellphone"></ha-icon> Also notify (optional)
          <input class="notifysvc" list="notifysvcs" placeholder="e.g. mobile_app_phone" value="${esc(this._form.notify || "")}" style="width:210px;background:var(--card-background-color);color:var(--primary-text-color);border:1px solid var(--divider-color);border-radius:6px;padding:5px 6px">
          <datalist id="notifysvcs">${Object.keys(this._hass.services?.notify || {}).map((s) => `<option value="${s}">`).join("")}</datalist></div>
        <div class="step"><ha-icon icon="mdi:timer-outline"></ha-icon> Only alert after
          <input type="number" class="formin" min="0" step="0.5" value="${this._form.forMin}" style="width:60px"> minutes in that state
          <span class="hint" style="display:inline">(0 = immediately; avoids flickering from devices that briefly drop off)</span></div>
        <div class="actions">
          <button class="primary save">${this._editing !== null ? "Save changes" : "Add alert"}</button>
          <button class="cancel">Cancel</button>
        </div>
      </div>` : `<button class="primary add"><ha-icon icon="mdi:plus"></ha-icon> Add alert</button>`;

    this.shadowRoot.innerHTML = `
      <style>
        ha-card{padding:20px 20px 16px;border-radius:16px}
        h2{margin:0 0 2px;font-size:1.05em;font-weight:600;letter-spacing:-.01em}
        ha-icon{--mdc-icon-size:17px}
        .sub{color:var(--secondary-text-color);font-size:.8em;margin-bottom:14px;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
        .strip{display:flex;flex-wrap:wrap;gap:5px;padding:12px;border-radius:12px;background:var(--secondary-background-color);user-select:none}
        .led{width:16px;height:16px;border-radius:50%;background:color-mix(in srgb,var(--divider-color) 75%,transparent);border:2px solid transparent;cursor:pointer;box-sizing:border-box;transition:transform .12s ease}
        .led:hover{transform:scale(1.2)}
        .strip.haslbl{padding-bottom:20px}
        .strip.haslbl .led{position:relative;margin-bottom:13px}
        .led[data-lbl]::after{content:attr(data-lbl);position:absolute;top:120%;left:50%;transform:translateX(-50%);font-size:9px;font-weight:600;letter-spacing:.02em;color:var(--secondary-text-color)}
        .rule{display:flex;flex-wrap:wrap;align-items:center;gap:2px 8px;padding:10px 2px;border-bottom:1px solid color-mix(in srgb,var(--divider-color) 55%,transparent)}
        .rmain{display:flex;align-items:center;gap:10px;flex:1 1 240px;min-width:0}
        .ractions{display:flex;align-items:center;gap:0;margin-left:auto;flex:0 0 auto}
        .rule.paused{opacity:.4}
        .rule.dragover{border-top:2px solid var(--primary-color)}
        .drag{cursor:grab;color:color-mix(in srgb,var(--secondary-text-color) 55%,transparent);user-select:none;display:inline-flex}
        .dot{width:12px;height:12px;border-radius:50%;flex-shrink:0}
        .rtext{flex:1;font-size:.88em;color:var(--secondary-text-color);min-width:0;cursor:pointer;line-height:1.45}
        .rtext b{font-weight:600;color:var(--primary-text-color)}
        .rtext:hover b{text-decoration:underline}
        .icon{width:31px;height:31px;border-radius:9px;display:inline-flex;align-items:center;justify-content:center;background:none;border:none;color:var(--secondary-text-color);cursor:pointer;padding:0;transition:background .12s,color .12s}
        .icon:hover{background:color-mix(in srgb,var(--primary-text-color) 8%,transparent);color:var(--primary-text-color)}
        .icon ha-icon{--mdc-icon-size:17px}
        .empty{color:var(--secondary-text-color);padding:14px 2px 6px;font-size:.88em}
        .form{margin-top:14px;padding:16px;border-radius:14px;background:var(--secondary-background-color)}
        .step{margin:12px 0 7px;font-size:.9em;display:flex;align-items:center;gap:8px;flex-wrap:wrap}
        .step ha-icon{--mdc-icon-size:16px;color:var(--secondary-text-color)}
        .num{display:inline-flex;width:19px;height:19px;border-radius:50%;background:color-mix(in srgb,var(--primary-color) 18%,transparent);color:var(--primary-color);font-size:.72em;font-weight:700;align-items:center;justify-content:center;flex-shrink:0}
        .count{color:var(--secondary-text-color)}
        .form input:not([type=color]):not([type=range]):not([type=checkbox]),.form select,.quiet input:not([type=color]):not([type=range]):not([type=checkbox]),.quiet select{background:var(--card-background-color);color:var(--primary-text-color);border:1px solid color-mix(in srgb,var(--divider-color) 80%,transparent);border-radius:8px;padding:6px 8px;font-size:.88em;outline:none}
        .form input:focus,.quiet input:focus,.form select:focus{border-color:var(--primary-color)}
        .entity{width:100%;box-sizing:border-box}
        .chips{display:flex;flex-wrap:wrap;gap:6px;align-items:center}
        .chip{border:none;background:color-mix(in srgb,var(--primary-text-color) 7%,transparent);color:var(--primary-text-color);border-radius:15px;padding:6px 12px;cursor:pointer;font-size:.82em;transition:background .12s}
        .chip:hover{background:color-mix(in srgb,var(--primary-text-color) 12%,transparent)}
        .chip.on{background:color-mix(in srgb,var(--primary-color) 20%,transparent);color:var(--primary-color);font-weight:600}
        .newstate{background:none;border:1px dashed color-mix(in srgb,var(--divider-color) 90%,transparent);border-radius:15px;padding:6px 12px;color:var(--primary-text-color);font-size:.82em}
        .cmpop,.cmpval,.colorstyle{background:var(--card-background-color);color:var(--primary-text-color);border:1px solid color-mix(in srgb,var(--divider-color) 80%,transparent);border-radius:8px;padding:6px 8px;font-size:.88em}
        .addcmp{border:1px dashed color-mix(in srgb,var(--divider-color) 90%,transparent);background:none}
        input[type=color]{width:34px;height:26px;border:none;background:none;cursor:pointer;padding:0;vertical-align:middle;border-radius:6px}
        .color{margin-left:6px;width:44px;height:28px}
        .actions{margin-top:16px;display:flex;gap:10px}
        button.primary{background:var(--primary-color);color:#fff;border:none;border-radius:20px;padding:9px 18px;cursor:pointer;font-size:.9em;font-weight:600;display:inline-flex;align-items:center;gap:6px;transition:filter .12s,transform .06s}
        button.primary:hover{filter:brightness(1.08)}
        button.primary:active{transform:scale(.97)}
        button.cancel{background:none;border:1px solid color-mix(in srgb,var(--divider-color) 90%,transparent);border-radius:20px;padding:9px 18px;cursor:pointer;color:var(--primary-text-color);font-size:.9em}
        button.add{margin-top:14px}
        .hint{color:var(--secondary-text-color);font-size:.8em;margin:6px 0;line-height:1.5}
        .flash{color:var(--error-color);font-size:.82em;margin-top:6px;opacity:0;transition:opacity .3s}
        .quiet{margin-top:12px;padding-top:12px;border-top:1px solid color-mix(in srgb,var(--divider-color) 55%,transparent);font-size:.85em;color:var(--secondary-text-color);display:flex;align-items:center;gap:8px;flex-wrap:wrap}
        .quiet>ha-icon{--mdc-icon-size:16px}
        .banner{background:color-mix(in srgb,var(--error-color,#ff453a) 12%,transparent);color:var(--error-color,#ff453a);border-radius:12px;padding:10px 14px;margin:8px 0;font-size:.85em;display:flex;align-items:center;gap:10px}
        .banner ha-icon{--mdc-icon-size:17px;flex-shrink:0}
        .banner.undo{background:color-mix(in srgb,var(--primary-color) 10%,transparent);color:var(--primary-text-color)}
        .starter{border:1px dashed color-mix(in srgb,var(--divider-color) 90%,transparent);background:none;display:inline-flex;align-items:center;gap:6px}
        .starter ha-icon{--mdc-icon-size:15px}
        .resync{display:inline-flex;align-items:center;gap:4px;color:var(--secondary-text-color);font-size:1em;border:none;background:color-mix(in srgb,var(--primary-text-color) 6%,transparent);border-radius:12px;padding:3px 10px;cursor:pointer}
        .resync ha-icon{--mdc-icon-size:13px}
        .settingsbtn{display:inline-flex;align-items:center;gap:5px;margin-top:14px;background:none;border:none;color:var(--secondary-text-color);cursor:pointer;font-size:.85em;padding:4px 0;font-weight:500}
        .settingsbtn:hover{color:var(--primary-text-color)}
        .settingsbtn ha-icon{--mdc-icon-size:15px}
      </style>
      <ha-card>
        <h2>LED Alerts</h2>
        ${this._entry.offline ? `<div class="banner"><ha-icon icon="mdi:alert-circle-outline"></ha-icon> WLED unreachable${this._entry.offline_since ? " since " + new Date(this._entry.offline_since).toLocaleTimeString([], {hour: "2-digit", minute: "2-digit"}) : ""} — check power/network</div>` : ""}
        ${this._undo ? `<div class="banner undo">Rule deleted <button class="chip undobtn">Undo</button></div>` : ""}
        ${this._entry.paused ? `<div class="banner undo"><ha-icon icon="mdi:pause-circle-outline"></ha-icon> All alerts are paused (switch) <button class="chip resumebtn">Resume</button></div>` : ""}
        <div class="sub">${this._entry.host} · ${n} LEDs${this._formOpen ? " · tap or drag across the strip to choose LEDs" : ""}
          ${!this._formOpen ? `<button class="icon resync" title="Repaint all LEDs on the strip now (e.g. after the strip was power-cycled)"><ha-icon icon="mdi:sync"></ha-icon> Sync</button>` : ""}</div>
        <div class="strip ${this._week?.enabled ? "haslbl" : ""}">${leds}</div>
        <div class="rules">${rules}</div>
        ${form}
        <button class="settingsbtn" title="Quiet hours, brightness, week board, pet and more"><ha-icon icon="mdi:tune"></ha-icon> ${this._showSettings ? "Hide extras" : "Extras"}</button>
        ${!this._showSettings ? "" : `
        <div class="quiet">
          <ha-icon icon="mdi:calendar-week"></ha-icon> Week board
          <label style="display:inline-flex;align-items:center;gap:4px"><input type="checkbox" class="weekon" ${this._week?.enabled ? "checked" : ""}> enabled</label>
          <span style="${this._week?.enabled ? "" : "display:none"}">
            start LED <input type="number" class="wstart" min="0" max="1024" value="${this._week?.start ?? 0}" style="width:54px">
            per day <input type="number" class="wper" min="1" max="50" value="${this._week?.per_day ?? 5}" style="width:44px">
            begins <select class="wfirst">
              <option value="mon" ${(this._week?.week_start || "mon") === "mon" ? "selected" : ""}>Monday</option>
              <option value="sun" ${this._week?.week_start === "sun" ? "selected" : ""}>Sunday</option>
            </select>
            day <input type="time" class="wds" value="${this._week?.day_start || "07:00"}">–<input type="time" class="wde" value="${this._week?.day_end || "23:00"}">
            <input type="color" class="wc1" value="#${(this._week?.color || "00A6FF").replace("#", "")}" title="Morning color">→<input type="color" class="wc2" value="#${(this._week?.color2 || "FFB300").replace("#", "")}" title="Evening color">
          </span>
        </div>
        ${this._week?.enabled ? `<div class="hint" style="margin:2px 0 6px">Today's block fills through the day; past days stay dim; the rest of the week is off. Alerts on the same LEDs take priority.</div>` : ""}
        <div class="quiet">
          <ha-icon icon="mdi:weather-night"></ha-icon> Quiet hours
          <select class="qmode">
            <option value="off" ${this._quiet.mode === "off" ? "selected" : ""}>Off</option>
            <option value="dim" ${this._quiet.mode === "dim" ? "selected" : ""}>Dim alerts</option>
            <option value="hide" ${this._quiet.mode === "hide" ? "selected" : ""}>Hide alerts</option>
            <option value="strip_off" ${this._quiet.mode === "strip_off" ? "selected" : ""}>Turn strip off</option>
          </select>
          <span class="qtimes" style="${this._quiet.mode === "off" ? "display:none" : ""}">
            from <input type="time" class="qstart" value="${this._quiet.start}">
            to <input type="time" class="qend" value="${this._quiet.end}">
            ${this._quiet.mode === "dim" ? `<span title="How dim alerts get at night">night level
              <input type="range" class="qdim" min="5" max="50" value="${this._quiet.dim ?? 25}" style="width:70px;vertical-align:middle"> ${this._quiet.dim ?? 25}%</span>` : ""}
          </span>
          <span title="Overall brightness of all alert colors"><ha-icon icon="mdi:brightness-6"></ha-icon> Intensity
            <input type="range" class="intensity" min="10" max="100" value="${this._intensity ?? 100}" style="width:80px;vertical-align:middle"> ${this._intensity ?? 100}%</span>
          <span style="margin-left:auto" title="WLED segment ID (leave 0 unless you use segments)">segment
            <input type="number" class="segment" min="0" max="31" value="${this._segment ?? 0}" style="width:48px"></span>
        </div>
        <div class="quiet">
          <ha-icon icon="mdi:paw"></ha-icon> LED pet
          <label style="display:inline-flex;align-items:center;gap:4px"><input type="checkbox" class="peton" ${this._pet?.enabled ? "checked" : ""}> enabled</label>
          <span class="petcfg" style="${this._pet?.enabled ? "" : "display:none"}">
            home: LED <input type="number" class="petstart" min="0" max="1024" value="${this._pet?.start ?? 0}" style="width:54px">
            size <input type="number" class="petsize" min="2" max="20" value="${this._pet?.size ?? 3}" style="width:44px">
            ${this._pet?.mood ? `· mood: <b>${esc({happy:"happy",content:"content",grumpy:"grumpy",sad:"sulking"}[this._pet.mood] || this._pet.mood)}</b>` : ""}
          </span>
        </div>
        ${this._pet?.enabled ? `<div class="quiet" style="border-top:none;margin-top:2px;padding-top:0">
          it watches:
          ${(this._pet.sources || []).map((s) => `<button class="chip on" data-petsrc="${esc(s)}">${esc(s)} ×</button>`).join("")}
          <input class="petsrcadd" list="petentities" placeholder="add a to-do list or sensor…" style="min-width:180px">
          <datalist id="petentities">${Object.keys(this._hass.states).sort().map((e) => `<option value="${e}">`).join("")}</datalist>
        </div>` : ""}
        <div class="quiet">
          <ha-icon icon="mdi:content-save-outline"></ha-icon> Backup
          <button class="chip exportbtn" title="Download all rules and settings as a JSON file">Export</button>
          <button class="chip importbtn" title="Restore rules and settings from a backup file (replaces current rules)">Import</button>
          <input type="file" class="importfile" accept=".json,application/json" style="display:none">
        </div>
        ${this._entry.webhook_id ? `<div class="quiet" style="border-top:none;margin-top:2px;padding-top:0">
          <ha-icon icon="mdi:webhook"></ha-icon> Webhook: <code style="font-size:.85em;user-select:all">POST /api/webhook/${this._entry.webhook_id}</code>
          <span class="hint" style="display:inline">body: {"led": 5, "color": "FF6600"} or {"led": 5, "action": "clear"}</span>
        </div>` : ""}`}
        <div class="flash"></div>
      </ha-card>`;

    this._bind();
  }

  _bind() {
    const root = this.shadowRoot;
    const strip = root.querySelector(".strip");
    if (strip && this._formOpen) {
      strip.addEventListener("pointerdown", (e) => {
        const t = e.target.closest(".led"); if (!t) return;
        const i = +t.dataset.i;
        this._dragging = true;
        this._dragMode = !this._selected.has(i);
        this._dragMode ? this._selected.add(i) : this._selected.delete(i);
        this._render();
      });
      strip.addEventListener("pointerover", (e) => {
        if (!this._dragging) return;
        const t = e.target.closest(".led"); if (!t) return;
        const i = +t.dataset.i;
        this._dragMode ? this._selected.add(i) : this._selected.delete(i);
        t.style.background = this._dragMode ? this._form.color : "";
        t.classList.toggle("sel", this._dragMode);
      });
      const end = () => { if (this._dragging) { this._dragging = false; this._render(); } };
      strip.addEventListener("pointerup", end);
      strip.addEventListener("pointerleave", end);
    }
    root.querySelector(".add")?.addEventListener("click", () => this._openForm());
    root.querySelector(".resync")?.addEventListener("click", async () => {
      await this._hass.callWS({ type: "wled_taskmap/resync", entry_id: this._entry.entry_id });
      this._flash("Strip repainted");
    });
    root.querySelector("[data-static]")?.addEventListener("click", () => {
      this._form.static = !this._form.static;
      if (this._form.static && ["fill", "value_gradient"].includes(this._form.effect)) this._form.effect = "solid";
      this._render();
    });
    root.querySelector(".cancel")?.addEventListener("click", () => this._closeForm());
    root.querySelector(".save")?.addEventListener("click", () => this._submitForm());
    root.querySelectorAll("[data-edit]").forEach((b) =>
      b.addEventListener("click", () => this._openForm(+b.dataset.edit)));
    root.querySelectorAll("[data-del]").forEach((b) =>
      b.addEventListener("click", () => this._deleteRule(+b.dataset.del)));
    root.querySelectorAll("[data-test]").forEach((b) =>
      b.addEventListener("click", () => this._testRule(+b.dataset.test)));
    root.querySelectorAll("[data-ack]").forEach((b) =>
      b.addEventListener("click", () => this._ack(+b.dataset.ack)));
    root.querySelectorAll("[data-pause]").forEach((b) =>
      b.addEventListener("click", () => this._togglePause(+b.dataset.pause)));
    root.querySelectorAll("[data-dup]").forEach((b) =>
      b.addEventListener("click", () => this._duplicate(+b.dataset.dup)));
    root.querySelector(".undobtn")?.addEventListener("click", () => this._undoDelete());
    root.querySelectorAll("[data-starter]").forEach((b) =>
      b.addEventListener("click", () => {
        const ent = b.dataset.ent || "";
        if (b.dataset.starter === "battery") this._openStarter({ entity: ent, effect: "fill", colorStyle: "gradient", color: "#FF0000", color2: "#00C853", fillMin: 0, fillMax: 100, name: "Battery gauge" });
        else if (b.dataset.starter === "todo") this._openStarter({ entity: ent, color: "#FF9F0A", name: "" });
        else this._openStarter({ states: new Set(["unavailable"]), color: "#FF0000", name: "" });
      }));
    // drag to reorder
    let dragFrom = null;
    root.querySelectorAll(".rule[draggable]").forEach((row) => {
      row.addEventListener("dragstart", () => { dragFrom = +row.dataset.idx; });
      row.addEventListener("dragover", (e) => { e.preventDefault(); row.classList.add("dragover"); });
      row.addEventListener("dragleave", () => row.classList.remove("dragover"));
      row.addEventListener("drop", (e) => {
        e.preventDefault(); row.classList.remove("dragover");
        if (dragFrom !== null) this._move(dragFrom, +row.dataset.idx);
        dragFrom = null;
      });
    });
    const rname = root.querySelector(".rulename");
    rname?.addEventListener("input", () => { this._form.name = rname.value; });
    const condent = root.querySelector(".condent");
    condent?.addEventListener("input", () => { this._form.condEntity = condent.value; });
    const condst = root.querySelector(".condst");
    condst?.addEventListener("input", () => { this._form.condState = condst.value; });
    const nsvc = root.querySelector(".notifysvc");
    nsvc?.addEventListener("input", () => { this._form.notify = nsvc.value; });
    root.querySelector(".resumebtn")?.addEventListener("click", async () => {
      const res = await this._hass.callWS({ type: "wled_taskmap/set_paused", entry_id: this._entry.entry_id, paused: false });
      this._entry.paused = res.paused;
      this._render();
    });
    root.querySelectorAll("[data-info]").forEach((el) =>
      el.addEventListener("click", () => this._moreInfo(el.dataset.info)));
    root.querySelectorAll("[data-effect]").forEach((b) =>
      b.addEventListener("click", () => {
        if (this._form.static && ["fill", "value_gradient"].includes(b.dataset.effect)) return this._flash("Numeric effects need a sensor");
        this._form.effect = b.dataset.effect;
        if (this._form.effect === "value_gradient" && this._form.colorStyle === "single") this._form.colorStyle = "gradient";
        this._render();
      }));
    root.querySelector(".settingsbtn")?.addEventListener("click", () => {
      this._showSettings = !this._showSettings; this._render();
    });
    root.querySelector(".exportbtn")?.addEventListener("click", () => this._exportConfig());
    const importFile = root.querySelector(".importfile");
    root.querySelector(".importbtn")?.addEventListener("click", () => importFile?.click());
    importFile?.addEventListener("change", () => {
      if (importFile.files?.[0]) this._importConfig(importFile.files[0]);
    });
    const weekon = root.querySelector(".weekon");
    weekon?.addEventListener("change", async () => { this._week.enabled = weekon.checked; await this._saveWeek(); this._render(); });
    [["wstart","start"],["wper","per_day"],["wfirst","week_start"],["wds","day_start"],["wde","day_end"],["wc1","color"],["wc2","color2"]].forEach(([cls, key]) => {
      const inp = root.querySelector("." + cls);
      inp?.addEventListener("change", async () => { this._week[key] = inp.value; await this._saveWeek(); });
    });
    const qmode = root.querySelector(".qmode");
    qmode?.addEventListener("change", async () => {
      this._quiet.mode = qmode.value;
      await this._saveQuiet(); this._render();
    });
    const qdim = root.querySelector(".qdim");
    qdim?.addEventListener("change", async () => { this._quiet.dim = qdim.value; await this._saveQuiet(); this._render(); });
    const inten = root.querySelector(".intensity");
    inten?.addEventListener("change", async () => { this._intensity = inten.value; await this._saveQuiet(); this._render(); });
    const seg = root.querySelector(".segment");
    seg?.addEventListener("change", async () => {
      this._segment = seg.value;
      await this._saveQuiet();
    });
    const peton = root.querySelector(".peton");
    peton?.addEventListener("change", async () => { this._pet.enabled = peton.checked; await this._savePet(); this._render(); });
    ["petstart", "petsize"].forEach((cls) => {
      const inp = root.querySelector("." + cls);
      inp?.addEventListener("change", async () => {
        this._pet[cls === "petstart" ? "start" : "size"] = inp.value;
        await this._savePet();
      });
    });
    root.querySelectorAll("[data-petsrc]").forEach((b) =>
      b.addEventListener("click", async () => {
        this._pet.sources = (this._pet.sources || []).filter((s) => s !== b.dataset.petsrc);
        await this._savePet(); this._render();
      }));
    const psrc = root.querySelector(".petsrcadd");
    psrc?.addEventListener("change", async () => {
      const v = psrc.value.trim();
      if (v && this._hass.states[v] && !(this._pet.sources || []).includes(v)) {
        this._pet.sources = [...(this._pet.sources || []), v];
        await this._savePet(); this._render();
      }
    });
    ["qstart", "qend"].forEach((cls) => {
      const inp = root.querySelector("." + cls);
      inp?.addEventListener("change", async () => {
        this._quiet[cls === "qstart" ? "start" : "end"] = inp.value;
        await this._saveQuiet();
      });
    });
    const entity = root.querySelector(".entity");
    entity?.addEventListener("change", () => { this._form.entity = entity.value; this._render(); });
    entity?.addEventListener("input", () => { this._form.entity = entity.value; });
    root.querySelectorAll(".chip[data-state]").forEach((c) =>
      c.addEventListener("click", () => {
        const s = c.dataset.state;
        this._form.states.has(s) ? this._form.states.delete(s) : this._form.states.add(s);
        this._render();
      }));
    const tobar = root.querySelector(".tobar");
    tobar?.addEventListener("click", () => {
      this._form.effect = "fill";
      const st = this._hass.states[this._form.entity.trim()];
      const unit = st?.attributes?.unit_of_measurement;
      const val = parseFloat(st?.state);
      if (unit === "%" || (!isNaN(val) && val >= 0 && val <= 100)) {
        this._form.fillMin = 0; this._form.fillMax = 100;
      }
      this._render();
    });
    const addcmp = root.querySelector(".addcmp");
    addcmp?.addEventListener("click", () => {
      const op = root.querySelector(".cmpop").value;
      const val = root.querySelector(".cmpval").value.trim();
      if (val === "" || isNaN(parseFloat(val))) return this._flash("Enter a number first");
      this._form.states.add(op + val);
      this._render();
    });
    const ns = root.querySelector(".newstate");
    ns?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && ns.value.trim()) { this._form.states.add(ns.value.trim()); this._render(); }
    });
    const color = root.querySelector(".color");
    color?.addEventListener("input", () => { this._form.color = color.value; this._render(); });
    const color2 = root.querySelector(".color2");
    color2?.addEventListener("input", () => { this._form.color2 = color2.value; this._render(); });
    const cstyle = root.querySelector(".colorstyle");
    cstyle?.addEventListener("change", () => { this._form.colorStyle = cstyle.value; this._render(); });
    const formin = root.querySelector(".formin");
    formin?.addEventListener("change", () => { this._form.forMin = formin.value; });
    for (const [cls, key] of [["fillminentity", "fillMinEntity"], ["fillmaxentity", "fillMaxEntity"]]) {
      const inp = root.querySelector("." + cls);
      inp?.addEventListener("input", () => { this._form[key] = inp.value; });
      inp?.addEventListener("change", () => { this._form[key] = inp.value.trim(); this._render(); });
    }
    const fmin = root.querySelector(".fillmin");
    fmin?.addEventListener("change", () => { this._form.fillMin = fmin.value; this._render(); });
    const fmax = root.querySelector(".fillmax");
    fmax?.addEventListener("change", () => { this._form.fillMax = fmax.value; this._render(); });
  }
}

class WledTaskmapCardEditor extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this._config = {};
    this._entries = [];
    this._status = "Loading WLED devices…";
  }

  setConfig(config) {
    this._config = { ...config };
    this._render();
  }

  set hass(hass) {
    const first = !this._hass;
    this._hass = hass;
    if (first) this._load();
  }

  async _load() {
    this._status = "Loading WLED devices…";
    this._render();
    try {
      const data = await this._hass.callWS({ type: "wled_taskmap/get_config" });
      this._entries = (data.entries || []).map(({ entry_id, title, host, offline }) => ({ entry_id, title, host, offline }));
      this._status = this._entries.length ? "" : "No WLED Task Map devices found. Add the integration first.";
    } catch (error) {
      this._status = "Could not load WLED devices: " + (error.message || error);
    }
    this._render();
  }

  _render() {
    const selected = this._config.entry_id || "";
    const missing = selected && !this._entries.some(e => e.entry_id === selected);
    const options = this._entries.map(e => {
      const title = e.title || e.host || e.entry_id;
      const label = title + (e.host && e.host !== title ? " (" + e.host + ")" : "") + (e.offline ? " — offline" : "");
      return `<option value="${esc(e.entry_id)}" ${selected === e.entry_id ? "selected" : ""}>${esc(label)}</option>`;
    }).join("");
    this.shadowRoot.innerHTML = `<style>
      :host { display:block; padding: 8px 0; color: var(--primary-text-color); }
      label { display:block; margin-bottom:8px; font-weight:500; }
      select { box-sizing:border-box; width:100%; padding:12px; border:1px solid var(--divider-color);
        border-radius:6px; background:var(--card-background-color); color:var(--primary-text-color); font:inherit; }
      .hint { margin-top:8px; color:var(--secondary-text-color); font-size: .9em; }
      button { margin-top:12px; cursor:pointer; padding:8px; color:var(--primary-text-color); background:var(--card-background-color); border:1px solid var(--divider-color); border-radius:6px; }
    </style>
    <label for="device">WLED device</label>
    <select id="device">
      <option value="" ${!selected ? "selected" : ""}>Automatic (first configured device)</option>
      ${missing ? `<option value="${esc(selected)}" selected>Configured device (${esc(selected)})</option>` : ""}
      ${options}
    </select>
    <div class="hint">Select the WLED Task Map instance for this dashboard card. Each card can control a different device.</div>
    ${this._status ? `<div class="hint" role="status">${esc(this._status)}</div>` : ""}
    <button type="button" class="refresh">Refresh devices</button>`;
    this.shadowRoot.querySelector("#device").addEventListener("change", event => {
      const config = { ...this._config };
      if (event.target.value) config.entry_id = event.target.value;
      else delete config.entry_id;
      this._config = config;
      this.dispatchEvent(new CustomEvent("config-changed", {
        detail: { config }, bubbles: true, composed: true,
      }));
    });
    this.shadowRoot.querySelector(".refresh").addEventListener("click", () => {
      if (this._hass) this._load();
    });
  }
}

customElements.define("wled-taskmap-card-editor", WledTaskmapCardEditor);
customElements.define("wled-taskmap-card", WledTaskmapCard);
window.customCards = window.customCards || [];
window.customCards.push({
  type: "wled-taskmap-card",
  name: "WLED Task Map",
  description: "Visually map entities and tasks to LEDs: tap pixels, pick an entity, state and color.",
});
