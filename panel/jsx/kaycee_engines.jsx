/**
 * Kaycee Flow — Extra Motion Engines & AE Playhead Bridge (ES3 ExtendScript)
 * Loaded alongside Flow's native main.jsx via $.evalFile(...)
 * Supports: Elastic, Physical Bounce, Steps (Hold / Expr), Custom Multi-Anchor (Bake / Expr),
 *           Playhead Sync Info, and Expression Removal.
 */

function kc_parseJSON(str) {
    if (typeof JSON !== "undefined" && JSON && typeof JSON.parse === "function") {
        return JSON.parse(str);
    }
    return eval("(" + str + ")");
}

function kc_stringify(obj) {
    if (typeof JSON !== "undefined" && JSON && typeof JSON.stringify === "function") {
        return JSON.stringify(obj);
    }
    if (obj === null || obj === undefined) return "null";
    if (typeof obj === "number" || typeof obj === "boolean") return String(obj);
    if (typeof obj === "string") {
        return '"' + obj.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r") + '"';
    }
    if (obj instanceof Array) {
        var arrParts = [];
        for (var i = 0; i < obj.length; i++) arrParts.push(kc_stringify(obj[i]));
        return "[" + arrParts.join(",") + "]";
    }
    var parts = [];
    for (var k in obj) {
        if (obj.hasOwnProperty(k)) {
            parts.push(kc_stringify(String(k)) + ":" + kc_stringify(obj[k]));
        }
    }
    return "{" + parts.join(",") + "}";
}

function kc_ping() {
    var comp = app.project.activeItem;
    return kc_stringify({
        ok: true,
        aeVersion: app.version,
        activeComp: (comp && (comp instanceof CompItem)) ? comp.name : null
    });
}

// ── Collect Properties With Selected Keyframes ─────────────────

function kc_collectPropsWithSelectedKeys(propGroup, outProps) {
    if (!propGroup) return;
    for (var i = 1; i <= propGroup.numProperties; i++) {
        var prop = propGroup.property(i);
        if (!prop) continue;
        if (prop.propertyType === PropertyType.PROPERTY) {
            if (prop.numKeys > 0) {
                var sel = [];
                for (var k = 1; k <= prop.numKeys; k++) {
                    try {
                        if (prop.keySelected(k)) sel.push(k);
                    } catch (e) {}
                }
                if (sel.length > 0) {
                    outProps.push({ prop: prop, selectedKeys: sel });
                }
            }
        } else if (prop.propertyType === PropertyType.INDEXED_GROUP ||
                   prop.propertyType === PropertyType.NAMED_GROUP) {
            kc_collectPropsWithSelectedKeys(prop, outProps);
        }
    }
}

function kc_getTargetProps(comp) {
    var out = [];
    var selLayers = comp.selectedLayers;
    if (selLayers && selLayers.length > 0) {
        for (var i = 0; i < selLayers.length; i++) {
            kc_collectPropsWithSelectedKeys(selLayers[i], out);
        }
    }
    if (out.length === 0) {
        for (var j = 1; j <= comp.numLayers; j++) {
            kc_collectPropsWithSelectedKeys(comp.layer(j), out);
        }
    }
    return out;
}

// ── Playhead Sync Info ─────────────────────────────────────────

function kc_findAnyAnimatedRange(propGroup) {
    if (!propGroup) return null;
    for (var i = 1; i <= propGroup.numProperties; i++) {
        var prop = propGroup.property(i);
        if (!prop) continue;
        if (prop.propertyType === PropertyType.PROPERTY) {
            try {
                if (prop.numKeys >= 2) {
                    var sel = [];
                    for (var k = 1; k <= prop.numKeys; k++) {
                        if (prop.keySelected(k)) sel.push(prop.keyTime(k));
                    }
                    if (sel.length >= 2) {
                        return [sel[0], sel[sel.length - 1]];
                    }
                    return [prop.keyTime(1), prop.keyTime(prop.numKeys)];
                }
            } catch (e) {}
        } else if (prop.propertyType === PropertyType.INDEXED_GROUP ||
                   prop.propertyType === PropertyType.NAMED_GROUP) {
            var nested = kc_findAnyAnimatedRange(prop);
            if (nested) return nested;
        }
    }
    return null;
}

function kc_getPlayheadInfo() {
    var comp = app.project.activeItem;
    if (!comp || !(comp instanceof CompItem)) {
        return kc_stringify({ ok: false, error: "No active composition." });
    }
    var info = {
        ok: true,
        time: comp.time,
        frameRate: comp.frameRate,
        range: null
    };
    try {
        var props = kc_getTargetProps(comp);
        if (props.length > 0) {
            for (var pi = 0; pi < props.length; pi++) {
                var item = props[pi];
                var p = item.prop;
                if (item.selectedKeys.length >= 2) {
                    info.range = [
                        p.keyTime(item.selectedKeys[0]),
                        p.keyTime(item.selectedKeys[item.selectedKeys.length - 1])
                    ];
                    break;
                } else if (p.numKeys >= 2) {
                    info.range = [p.keyTime(1), p.keyTime(p.numKeys)];
                    break;
                }
            }
        }
        if (!info.range && comp.selectedLayers && comp.selectedLayers.length > 0) {
            for (var li = 0; li < comp.selectedLayers.length; li++) {
                var r1 = kc_findAnyAnimatedRange(comp.selectedLayers[li]);
                if (r1) { info.range = r1; break; }
            }
        }
    } catch (e) {
        info.error = e.toString();
    }
    return kc_stringify(info);
}

// ── Expression Helper ──────────────────────────────────────────

function kc_applyExprToSelectedProps(comp, expr) {
    var targets = kc_getTargetProps(comp);
    var count = 0;
    for (var i = 0; i < targets.length; i++) {
        var p = targets[i].prop;
        if (p.canSetExpression) {
            p.expression = expr;
            count++;
        }
    }
    return count;
}

function kc_removeExpressions() {
    app.beginUndoGroup("Kaycee Flow: Remove Expressions");
    try {
        var comp = app.project.activeItem;
        if (!comp || !(comp instanceof CompItem)) {
            app.endUndoGroup();
            return kc_stringify({ ok: false, error: "No active composition." });
        }
        var count = kc_applyExprToSelectedProps(comp, "");
        app.endUndoGroup();
        return kc_stringify({ ok: true, modified: count });
    } catch (e) {
        app.endUndoGroup();
        return kc_stringify({ ok: false, error: e.toString() });
    }
}

// ── Model 1: Elastic / Overshoot Expression ────────────────────

function kc_applyElastic(jsonParams) {
    var p = kc_parseJSON(jsonParams);
    app.beginUndoGroup("Kaycee Flow: Apply Elastic");
    try {
        var comp = app.project.activeItem;
        if (!comp || !(comp instanceof CompItem)) {
            app.endUndoGroup();
            return kc_stringify({ ok: false, error: "No active composition." });
        }
        var isMirrored = !!p.isMirrored;
        var amp = Number(p.amplitude).toFixed(4);
        var freq = Number(p.frequency).toFixed(4);
        var decay = Number(p.decay).toFixed(4);
        var expr = [
            "// Kaycee Flow — Elastic Wave" + (isMirrored ? " (Mirrored)" : ""),
            "var amp = " + amp + ";",
            "var freq = " + freq + ";",
            "var decay = " + decay + ";",
            "var isMirrored = " + isMirrored + ";",
            "var n = numKeys;",
            "if (n < 2) value;",
            "else {",
            "  var t1 = key(1).time, t2 = key(n).time;",
            "  var v1 = key(1).value, v2 = key(n).value;",
            "  var d = Math.max(0.0001, t2 - t1);",
            "  var u = Math.max(0, Math.min(1, (time - t1) / d));",
            "  var t = isMirrored ? (1 - u) : u;",
            "  var ease;",
            "  if (t <= 0) ease = 0;",
            "  else if (t >= 1) ease = 1;",
            "  else ease = 1 - amp * Math.exp(-decay * t) * Math.cos(freq * Math.PI * 2 * t);",
            "  var fe = isMirrored ? (1 - ease) : ease;",
            "  if (v1.length !== undefined) {",
            "    var out = [];",
            "    for (var i = 0; i < v1.length; i++) out[i] = v1[i] + (v2[i] - v1[i]) * fe;",
            "    out;",
            "  } else {",
            "    v1 + (v2 - v1) * fe;",
            "  }",
            "}"
        ].join("\n");
        var count = kc_applyExprToSelectedProps(comp, expr);
        app.endUndoGroup();
        return kc_stringify({ ok: true, modified: count, expression: expr });
    } catch (e) {
        app.endUndoGroup();
        return kc_stringify({ ok: false, error: e.toString() });
    }
}

// ── Model 2: Physical Gravity Bounce Expression ────────────────

function kc_applyBounce(jsonParams) {
    var p = kc_parseJSON(jsonParams);
    app.beginUndoGroup("Kaycee Flow: Apply Bounce");
    try {
        var comp = app.project.activeItem;
        if (!comp || !(comp instanceof CompItem)) {
            app.endUndoGroup();
            return kc_stringify({ ok: false, error: "No active composition." });
        }
        var isMirrored = !!p.isMirrored;
        var bounces = Math.max(1, Math.min(10, Math.round(Number(p.bounces) || 3)));
        var stiffness = Math.max(0.1, Math.min(0.95, Number(p.stiffness) || 0.55));
        var expr = [
            "// Kaycee Flow — Physical Bounce" + (isMirrored ? " (Mirrored)" : ""),
            "var bounces = " + bounces + ";",
            "var k = " + stiffness.toFixed(4) + ";",
            "var isMirrored = " + isMirrored + ";",
            "var n = numKeys;",
            "if (n < 2) value;",
            "else {",
            "  var t1 = key(1).time, t2 = key(n).time;",
            "  var v1 = key(1).value, v2 = key(n).value;",
            "  var u = Math.max(0, Math.min(1, (time - t1) / Math.max(0.0001, t2 - t1)));",
            "  var t = isMirrored ? (1 - u) : u;",
            "  var totalW = 1;",
            "  for (var b = 1; b <= bounces; b++) totalW += 2 * Math.sqrt(Math.pow(k, b));",
            "  var x = t * totalW;",
            "  var ease = 1;",
            "  if (t <= 0) {",
            "    ease = 0;",
            "  } else if (t >= 1) {",
            "    ease = 1;",
            "  } else if (x <= 1) {",
            "    ease = x * x;",
            "  } else {",
            "    var acc = 1;",
            "    for (var b = 1; b <= bounces; b++) {",
            "      var h = Math.pow(k, b);",
            "      var bw = 2 * Math.sqrt(h);",
            "      if (x <= acc + bw || b === bounces) {",
            "        var du = x - (acc + bw * 0.5);",
            "        ease = 1 - Math.max(0, h - du * du);",
            "        break;",
            "      }",
            "      acc += bw;",
            "    }",
            "  }",
            "  var fe = isMirrored ? (1 - ease) : ease;",
            "  if (v1.length !== undefined) {",
            "    var out = [];",
            "    for (var i = 0; i < v1.length; i++) out[i] = v1[i] + (v2[i] - v1[i]) * fe;",
            "    out;",
            "  } else {",
            "    v1 + (v2 - v1) * fe;",
            "  }",
            "}"
        ].join("\n");
        var count = kc_applyExprToSelectedProps(comp, expr);
        app.endUndoGroup();
        return kc_stringify({ ok: true, modified: count, expression: expr });
    } catch (e) {
        app.endUndoGroup();
        return kc_stringify({ ok: false, error: e.toString() });
    }
}

// ── Model 3: Steps (Hold Keyframes or Expression) ──────────────

function kc_applySteps(jsonParams) {
    var p = kc_parseJSON(jsonParams);
    var steps = Math.max(2, Math.min(30, Math.round(Number(p.count) || 8)));
    var position = p.position || "end";
    var isMirrored = !!p.isMirrored;
    var mode = p.mode || "bake";

    app.beginUndoGroup("Kaycee Flow: Apply Steps");
    try {
        var comp = app.project.activeItem;
        if (!comp || !(comp instanceof CompItem)) {
            app.endUndoGroup();
            return kc_stringify({ ok: false, error: "No active composition." });
        }

        if (mode === "expr") {
            var fnName = (position === "start") ? "Math.ceil" : ((position === "both") ? "Math.round" : "Math.floor");
            var expr = [
                "// Kaycee Flow — Steps (" + steps + ", " + position + ")" + (isMirrored ? " Mirrored" : ""),
                "var steps = " + steps + ";",
                "var isMirrored = " + isMirrored + ";",
                "var n = numKeys;",
                "if (n < 2) value;",
                "else {",
                "  var t1 = key(1).time, t2 = key(n).time;",
                "  var v1 = key(1).value, v2 = key(n).value;",
                "  var u = Math.max(0, Math.min(1, (time - t1) / Math.max(0.0001, t2 - t1)));",
                "  var t = isMirrored ? (1 - u) : u;",
                "  var ease = " + fnName + "(t * steps) / steps;",
                "  var fe = isMirrored ? (1 - ease) : ease;",
                "  if (v1.length !== undefined) {",
                "    var out = [];",
                "    for (var i = 0; i < v1.length; i++) out[i] = v1[i] + (v2[i] - v1[i]) * fe;",
                "    out;",
                "  } else {",
                "    v1 + (v2 - v1) * fe;",
                "  }",
                "}"
            ].join("\n");
            var exprCount = kc_applyExprToSelectedProps(comp, expr);
            app.endUndoGroup();
            return kc_stringify({ ok: true, modified: exprCount, mode: "expr" });
        }

        var targets = kc_getTargetProps(comp);
        var created = 0;
        for (var i = 0; i < targets.length; i++) {
            var item = targets[i];
            var prop = item.prop;
            if (item.selectedKeys.length < 2) continue;

            var firstKey = item.selectedKeys[0];
            var lastKey = item.selectedKeys[item.selectedKeys.length - 1];
            var t1 = prop.keyTime(firstKey);
            var t2 = prop.keyTime(lastKey);
            var v1 = prop.keyValue(firstKey);
            var v2 = prop.keyValue(lastKey);
            var duration = t2 - t1;
            if (duration <= 0) continue;

            for (var rm = lastKey - 1; rm > firstKey; rm--) {
                prop.removeKey(rm);
            }
            prop.setInterpolationTypeAtKey(firstKey, KeyframeInterpolationType.HOLD, KeyframeInterpolationType.HOLD);

            for (var s = 1; s < steps; s++) {
                var frac = s / steps;
                var valFrac = frac;
                if (position === "both") frac = Math.max(0.001, Math.min(0.999, (s - 0.5) / steps));
                if (isMirrored) valFrac = 1 - valFrac;

                var tTime = t1 + frac * duration;
                var val;
                if (v1.length !== undefined) {
                    val = [];
                    for (var d = 0; d < v1.length; d++) val[d] = v1[d] + (v2[d] - v1[d]) * valFrac;
                } else {
                    val = v1 + (v2 - v1) * valFrac;
                }
                var nIdx = prop.addKey(tTime);
                prop.setValueAtKey(nIdx, val);
                prop.setInterpolationTypeAtKey(nIdx, KeyframeInterpolationType.HOLD, KeyframeInterpolationType.HOLD);
                created++;
            }
        }
        app.endUndoGroup();
        return kc_stringify({ ok: true, modified: created, mode: "bake" });
    } catch (e) {
        app.endUndoGroup();
        return kc_stringify({ ok: false, error: e.toString() });
    }
}

// ── Model 4: Custom Multi-Anchor Path (Bake or Expression) ─────

function kc_mirrorAnchors(pts) {
    var n = pts.length;
    var out = [];
    for (var i = 0; i < n; i++) {
        var src = pts[n - 1 - i];
        out.push({
            x: 1 - src.x,
            y: 1 - src.y,
            cx1: (src.cx2 !== undefined) ? (1 - src.cx2) : (1 - src.x),
            cy1: (src.cy2 !== undefined) ? (1 - src.cy2) : (1 - src.y),
            cx2: (src.cx1 !== undefined) ? (1 - src.cx1) : (1 - src.x),
            cy2: (src.cy1 !== undefined) ? (1 - src.cy1) : (1 - src.y)
        });
    }
    return out;
}

function kc_applyCustomPath(jsonParams) {
    var p = kc_parseJSON(jsonParams);
    var mode = p.mode || "bake";
    var rawPts = p.points || [];
    if (rawPts.length < 2) {
        return kc_stringify({ ok: false, error: "Custom path needs at least 2 anchor points." });
    }
    var pts = p.isMirrored ? kc_mirrorAnchors(rawPts) : rawPts;

    app.beginUndoGroup("Kaycee Flow: Apply Custom Path");
    try {
        var comp = app.project.activeItem;
        if (!comp || !(comp instanceof CompItem)) {
            app.endUndoGroup();
            return kc_stringify({ ok: false, error: "No active composition." });
        }

        if (mode === "expr") {
            var arrLit = "[";
            for (var pi = 0; pi < pts.length; pi++) {
                var a = pts[pi];
                var cx1 = (a.cx1 !== undefined) ? a.cx1 : a.x;
                var cy1 = (a.cy1 !== undefined) ? a.cy1 : a.y;
                var cx2 = (a.cx2 !== undefined) ? a.cx2 : a.x;
                var cy2 = (a.cy2 !== undefined) ? a.cy2 : a.y;
                arrLit += "[" + Number(a.x).toFixed(4) + "," + Number(a.y).toFixed(4) + "," +
                          Number(cx1).toFixed(4) + "," + Number(cy1).toFixed(4) + "," +
                          Number(cx2).toFixed(4) + "," + Number(cy2).toFixed(4) + "]";
                if (pi < pts.length - 1) arrLit += ",";
            }
            arrLit += "]";
            var expr = [
                "// Kaycee Flow — Custom Multi-Anchor Path",
                "var pts = " + arrLit + ";",
                "var n = numKeys;",
                "if (n < 2) value;",
                "else {",
                "  var t1 = key(1).time, t2 = key(n).time;",
                "  var v1 = key(1).value, v2 = key(n).value;",
                "  var u = Math.max(0, Math.min(1, (time - t1) / Math.max(0.0001, t2 - t1)));",
                "  var seg = 0;",
                "  for (var s = 0; s < pts.length - 1; s++) {",
                "    if (u >= pts[s][0] && u <= pts[s+1][0]) { seg = s; break; }",
                "    if (s === pts.length - 2) seg = s;",
                "  }",
                "  var p0 = pts[seg], p3 = pts[seg+1];",
                "  var lo = 0, hi = 1, lt = 0.5;",
                "  for (var it = 0; it < 16; it++) {",
                "    lt = (lo + hi) * 0.5;",
                "    var mt = 1 - lt;",
                "    var bx = mt*mt*mt*p0[0] + 3*mt*mt*lt*p0[4] + 3*mt*lt*lt*p3[2] + lt*lt*lt*p3[0];",
                "    if (Math.abs(bx - u) < 0.0002) break;",
                "    if (bx < u) lo = lt; else hi = lt;",
                "  }",
                "  var mt2 = 1 - lt;",
                "  var ease = mt2*mt2*mt2*p0[1] + 3*mt2*mt2*lt*p0[5] + 3*mt2*lt*lt*p3[3] + lt*lt*lt*p3[1];",
                "  if (v1.length !== undefined) {",
                "    var out = [];",
                "    for (var i = 0; i < v1.length; i++) out[i] = v1[i] + (v2[i] - v1[i]) * ease;",
                "    out;",
                "  } else {",
                "    v1 + (v2 - v1) * ease;",
                "  }",
                "}"
            ].join("\n");
            var ec = kc_applyExprToSelectedProps(comp, expr);
            app.endUndoGroup();
            return kc_stringify({ ok: true, modified: ec, mode: "expr" });
        }

        var targets = kc_getTargetProps(comp);
        var count = 0;
        var nPts = pts.length;
        for (var i = 0; i < targets.length; i++) {
            var item = targets[i];
            var prop = item.prop;
            if (item.selectedKeys.length < 2) continue;

            var firstKey = item.selectedKeys[0];
            var lastKey = item.selectedKeys[item.selectedKeys.length - 1];
            var t1 = prop.keyTime(firstKey);
            var t2 = prop.keyTime(lastKey);
            var v1 = prop.keyValue(firstKey);
            var v2 = prop.keyValue(lastKey);
            var duration = t2 - t1;
            if (duration <= 0) continue;

            for (var rm = lastKey - 1; rm > firstKey; rm--) {
                prop.removeKey(rm);
            }

            for (var pi = 1; pi < nPts - 1; pi++) {
                var pt = pts[pi];
                var tTime = t1 + pt.x * duration;
                var val;
                if (v1.length !== undefined) {
                    val = [];
                    for (var d = 0; d < v1.length; d++) val[d] = v1[d] + (v2[d] - v1[d]) * pt.y;
                } else {
                    val = v1 + (v2 - v1) * pt.y;
                }
                var kIdx = prop.addKey(tTime);
                prop.setValueAtKey(kIdx, val);
                count++;
            }

            var fIdx = -1, lIdx = -1;
            for (var kk = 1; kk <= prop.numKeys; kk++) {
                if (Math.abs(prop.keyTime(kk) - t1) < 0.0005) fIdx = kk;
                if (Math.abs(prop.keyTime(kk) - t2) < 0.0005) lIdx = kk;
            }
            if (fIdx === -1 || lIdx === -1) continue;

            for (var kk2 = fIdx; kk2 <= lIdx; kk2++) {
                var pIdx = kk2 - fIdx;
                if (pIdx < 0 || pIdx >= nPts) continue;
                var pt2 = pts[pIdx];
                prop.setInterpolationTypeAtKey(kk2, KeyframeInterpolationType.BEZIER, KeyframeInterpolationType.BEZIER);

                var outInf = 33.33, outSlope = 0;
                if (pIdx < nPts - 1) {
                    var segOut = Math.max(0.0001, pts[pIdx + 1].x - pt2.x);
                    var dxOut = (pt2.cx2 !== undefined ? pt2.cx2 : pt2.x) - pt2.x;
                    outInf = Math.max(0.5, Math.min(99.5, (Math.abs(dxOut) / segOut) * 100));
                    if (Math.abs(dxOut) > 0.0001) outSlope = ((pt2.cy2 !== undefined ? pt2.cy2 : pt2.y) - pt2.y) / dxOut;
                }

                var inInf = 33.33, inSlope = 0;
                if (pIdx > 0) {
                    var segIn = Math.max(0.0001, pt2.x - pts[pIdx - 1].x);
                    var dxIn = pt2.x - (pt2.cx1 !== undefined ? pt2.cx1 : pt2.x);
                    inInf = Math.max(0.5, Math.min(99.5, (Math.abs(dxIn) / segIn) * 100));
                    if (Math.abs(dxIn) > 0.0001) inSlope = (pt2.y - (pt2.cy1 !== undefined ? pt2.cy1 : pt2.y)) / dxIn;
                }

                var valType = prop.propertyValueType;
                var dim = 1;
                if (valType === PropertyValueType.TwoD || valType === PropertyValueType.TwoD_SPATIAL) dim = 2;
                else if (valType === PropertyValueType.ThreeD || valType === PropertyValueType.ThreeD_SPATIAL || valType === PropertyValueType.COLOR) dim = 3;
                var isSpatial = (valType === PropertyValueType.TwoD_SPATIAL || valType === PropertyValueType.ThreeD_SPATIAL);

                var easeInArr = [], easeOutArr = [];
                if (isSpatial) {
                    var sIn = 0, sOut = 0;
                    if (pIdx > 0) {
                        var dtIn = prop.keyTime(kk2) - prop.keyTime(kk2 - 1);
                        var va = prop.keyValue(kk2 - 1), vb = prop.keyValue(kk2);
                        var distIn = Math.sqrt(Math.pow(vb[0] - va[0], 2) + Math.pow(vb[1] - va[1], 2) + (dim === 3 ? Math.pow(vb[2] - va[2], 2) : 0));
                        if (dtIn > 0) sIn = inSlope * (distIn / dtIn);
                    }
                    if (pIdx < nPts - 1) {
                        var dtOut = prop.keyTime(kk2 + 1) - prop.keyTime(kk2);
                        var vc = prop.keyValue(kk2), vd = prop.keyValue(kk2 + 1);
                        var distOut = Math.sqrt(Math.pow(vd[0] - vc[0], 2) + Math.pow(vd[1] - vc[1], 2) + (dim === 3 ? Math.pow(vd[2] - vc[2], 2) : 0));
                        if (dtOut > 0) sOut = outSlope * (distOut / dtOut);
                    }
                    easeInArr.push(new KeyframeEase(sIn, inInf));
                    easeOutArr.push(new KeyframeEase(sOut, outInf));
                } else {
                    for (var ax = 0; ax < dim; ax++) {
                        var aIn = 0, aOut = 0;
                        if (pIdx > 0) {
                            var dtA = prop.keyTime(kk2) - prop.keyTime(kk2 - 1);
                            var q1 = prop.keyValue(kk2 - 1), q2 = prop.keyValue(kk2);
                            var dvA = (dim > 1) ? (q2[ax] - q1[ax]) : (q2 - q1);
                            if (dtA > 0) aIn = inSlope * (dvA / dtA);
                        }
                        if (pIdx < nPts - 1) {
                            var dtB = prop.keyTime(kk2 + 1) - prop.keyTime(kk2);
                            var q3 = prop.keyValue(kk2), q4 = prop.keyValue(kk2 + 1);
                            var dvB = (dim > 1) ? (q4[ax] - q3[ax]) : (q4 - q3);
                            if (dtB > 0) aOut = outSlope * (dvB / dtB);
                        }
                        easeInArr.push(new KeyframeEase(aIn, inInf));
                        easeOutArr.push(new KeyframeEase(aOut, outInf));
                    }
                }
                prop.setTemporalEaseAtKey(kk2, easeInArr, easeOutArr);
                count++;
            }
        }
        app.endUndoGroup();
        return kc_stringify({ ok: true, modified: count, mode: "bake" });
    } catch (e) {
        app.endUndoGroup();
        return kc_stringify({ ok: false, error: e.toString() });
    }
}
